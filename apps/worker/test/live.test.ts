import assert from "node:assert/strict";
import { test, after } from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { Sandbox } from "@vercel/sandbox";
import { calculateSecurityDelta } from "@thirdeye/analysis";
import type { SecurityFinding } from "@thirdeye/types";
import { activeSnapshot } from "../src/sandbox/snapshots";
import { sandboxConfig } from "../src/sandbox/config";
import { DockerSandboxRunner } from "../src/sandbox/docker-runner";
import { VercelSandboxRunner, dispose, runRevision } from "../src/sandbox/vercel-runner";
import { createJobWorkspace } from "../src/sandbox/job-manager";
import { redis } from "../src/lib/redis";

const mode = process.env.THIRDEYE_LIVE_TESTS;
const fixtures = path.join(__dirname, "fixtures");
const run = promisify(execFile);
const job = { jobId: "fixture-" + randomUUID(), repository: { id: "fixture", slug: "fixture/repo", cloneUrl: "" },
    revisions: { baseSha: "base", headSha: "head" }, timeoutMs: 300000 };
function cloudConfig() {
    const cfg = sandboxConfig();
    if (cfg.provider !== "vercel") throw new Error("Set dedicated Vercel project and SANDBOX_PROVIDER=vercel");
    return cfg;
}
async function fixtureArchive(root: string, revision: string) {
    const archive = path.join(root, revision + ".tgz");
    await run("tar", ["-czf", archive, "-C", fixtures, revision]);
    return archive;
}
function sort(findings: SecurityFinding[]) {
    return findings.slice().sort((a, b) => a.fingerprint.localeCompare(b.fingerprint) || a.ruleId.localeCompare(b.ruleId));
}
after(() => redis.disconnect());

test("real Docker and Vercel findings, fingerprints and deltas agree", { skip: mode !== "parity" }, async t => {
    const cfg = cloudConfig();
    const manifest = await activeSnapshot(cfg);
    const image = process.env.SCANNER_RUNNER_IMAGE || "thirdeye-scanner-runner:latest";
    const probe = await run("docker", ["run", "--rm", "--network", "none", "--entrypoint", "bash", image,
        "-ec", "set -o pipefail; opengrep --version; trivy --version; sha256sum /home/thirdeye/.cache/trivy/db/trivy.db; cd /rules; find . -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum"], { timeout: 90000 });
    const lines = probe.stdout.split(/\r?\n/).map(s => s.trim());
    assert.ok(lines.includes(manifest.opengrepVersion) && lines.includes("Version: " + manifest.trivyVersion), "scanner versions differ");
    assert.ok(lines.some(s => s.startsWith(manifest.dbSha256 + " ")), "Trivy DB bytes differ. Rebuild both assets in the same DB window");
    assert.ok(lines.some(s => s.startsWith(manifest.rulesSha256 + " ")), "rules differ");
    const local = await createJobWorkspace(job);
    const remote = await createJobWorkspace(job);
    t.after(local.cleanup);
    t.after(remote.cleanup);
    for (const revision of ["base", "head"]) {
        await fs.cp(path.join(fixtures, revision), path.join(local.workspacePath, revision), { recursive: true });
        await fixtureArchive(remote.workspacePath, revision);
    }
    const docker = await new DockerSandboxRunner().runScanners(job, local);
    const vercel = await new VercelSandboxRunner(cfg, async () => manifest).runScanners(job, remote);
    // Array order can follow filesystem enumeration. Compare every finding field.
    const normalize = (r: typeof docker) => ({ ...r, scannerMetadata: { ...r.scannerMetadata, scannedAt: undefined },
        baseFindings: sort(r.baseFindings), headFindings: sort(r.headFindings) });
    assert.deepEqual(normalize(vercel), normalize(docker));
    for (const source of ["opengrep", "trivy", "thirdeye_auth", "thirdeye_files"]) {
        assert.ok(docker.headFindings.some(f => f.source === source), "fixture missed " + source);
    }
    const delta = (r: typeof docker) => calculateSecurityDelta(sort(r.baseFindings), sort(r.headFindings));
    assert.deepEqual(delta(vercel), delta(docker));
    for (const group of ["new", "resolved", "persistent"] as const) assert.ok(delta(docker)[group].length);
});

test("live Vercel isolation, read-only input, privileges and egress", { skip: mode !== "security" }, async t => {
    const cfg = cloudConfig();
    const snapshot = await activeSnapshot(cfg);
    const signal = AbortSignal.timeout(300000);
    const create = () => Sandbox.create({ ...cfg.auth, name: "thirdeye-test-" + randomUUID(), persistent: false, networkPolicy: "deny-all",
        source: { type: "snapshot", snapshotId: snapshot.snapshotId }, timeout: 300000, resources: { vcpus: cfg.vcpus }, signal,
        tags: { role: "thirdeye-verify" } });
    const ws = await createJobWorkspace(job);
    t.after(ws.cleanup);
    const archive = await fixtureArchive(ws.workspacePath, "head");
    const first = await create();
    try {
        await runRevision(first, "head", archive, job.jobId, signal);
        await first.writeFiles([{ path: "/tmp/verify.py", localPath: path.join(__dirname, "../sandbox-assets/verify.py") }], { signal });
        const checks = await first.asUser("thirdeye").runCommand("/usr/bin/python3", ["-I", "/tmp/verify.py"], { signal });
        assert.equal(checks.exitCode, 0, await checks.stderr());
        const second = await create();
        try {
            const empty = await second.runCommand("sh", ["-ec",
                "test ! -e /input/head; test ! -e /tmp/revision.tgz; test ! -e /out/results.json; test ! -e /opt/thirdeye/scan-result.json"], { signal });
            assert.equal(empty.exitCode, 0);
        } finally { await dispose(second); }
    } finally { await dispose(first); }
});

test("live malformed input and command timeout delete the scan VM", { skip: mode !== "security" }, async t => {
    const cfg = cloudConfig();
    const manifest = await activeSnapshot(cfg);
    const ws = await createJobWorkspace(job);
    t.after(ws.cleanup);
    for (const scenario of ["archive", "timeout"]) {
        const archive = await fixtureArchive(ws.workspacePath, "head");
        if (scenario === "archive") await fs.writeFile(archive, "invalid tarball");
        let name: string | undefined;
        const create: typeof Sandbox.create = async params => {
            const vm = await Sandbox.create(params);
            name = vm.name;
            if (scenario === "timeout") {
                // Substitute only the test workload. The SDK timeout, VM, upload,
                // privilege switch, failure propagation and disposal are real.
                const asUser = vm.asUser.bind(vm);
                vm.asUser = user => {
                    const context = asUser(user);
                    if (user === "thirdeye") context.runCommand = (() => asUser(user).runCommand({
                        cmd: "sleep", args: ["30"], timeoutMs: 1000,
                    })) as typeof context.runCommand;
                    return context;
                };
            }
            return vm;
        };
        await assert.rejects(new VercelSandboxRunner(cfg, async () => manifest, create)
            .scan(manifest, "head", archive, job.jobId, cfg.timeoutMs), scenario === "timeout" ? /timed out/ : /archive/);
        assert.ok(name);
        await assert.rejects(Sandbox.get({ ...cfg.auth, name, resume: false, signal: AbortSignal.timeout(15000) }),
            (e: { response?: Response }) => e.response?.status === 404);
    }
});

test("live Docker runs both revisions and all scanners in the standard image", { skip: mode !== "docker" }, async t => {
    const ws = await createJobWorkspace(job);
    t.after(ws.cleanup);
    for (const revision of ["base", "head"]) {
        await fs.cp(path.join(fixtures, revision), path.join(ws.workspacePath, revision), { recursive: true });
    }
    const r = await new DockerSandboxRunner().runScanners(job, ws);
    for (const source of ["trivy", "opengrep", "thirdeye_auth", "thirdeye_files"])
        assert.ok(r.headFindings.some(f => f.source === source), "missing findings from " + source);
    const delta = calculateSecurityDelta(r.baseFindings, r.headFindings);
    assert.ok(delta.new.length && delta.resolved.length && delta.persistent.length);
});
