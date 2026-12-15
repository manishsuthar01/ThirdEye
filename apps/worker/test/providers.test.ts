import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { sandboxConfig } from "../src/sandbox/config";
import { DockerSandboxRunner } from "../src/sandbox/docker-runner";
import { VercelSandboxRunner, providerError } from "../src/sandbox/vercel-runner";
import { createJobWorkspace } from "../src/sandbox/job-manager";
import { collectResult, MAX_OUTPUT_BYTES } from "../src/sandbox/runner-client";
import { validateFreshness, MAX_DB_AGE } from "../src/sandbox/snapshots";
import type { Manifest } from "../src/sandbox/snapshots";
import { Sandbox } from "@vercel/sandbox";
import { downloadArchive } from "@thirdeye/source-fetcher/archive";

const job = { jobId: "fixture", repository: { id: "1", slug: "owner/repo", cloneUrl: "https://github.com/owner/repo" },
    revisions: { baseSha: "base", headSha: "head" }, timeoutMs: 30000 };
const config = sandboxConfig({ SANDBOX_PROVIDER: "vercel", VERCEL_TEAM_ID: "test", VERCEL_PROJECT_ID: "test", VERCEL_TOKEN: "test" });
if (config.provider !== "vercel") throw Error("Invalid test configuration");
const cloud = config;
const updatedAt = new Date().toISOString();
const manifest: Manifest = { snapshotId: "fixture", updatedAt, nextUpdate: updatedAt, dbSha256: "0".repeat(64),
    rulesSha256: "0".repeat(64), sizeBytes: 1, opengrepVersion: "fixture", trivyVersion: "fixture", expiresAt: new Date(Date.now() + 86400000).toISOString() };

function result(revision: string) {
    const finding = { fingerprint: revision, source: "opengrep", category: "sast", severity: "high", ruleId: "fixture",
        title: revision, description: "description", location: { file: "routes.ts" }, evidence: [] };
    return { jobId: job.jobId, status: "SUCCESS", scannerMetadata: { scannedAt: updatedAt },
        baseFindings: revision === "base" ? [finding] : [], headFindings: revision === "head" ? [finding] : [] };
}

for (const provider of ["docker", "vercel"]) {
    for (const scenario of ["success", "timeout", "invalid", "failed"]) {
        test(`${provider} adapter contract, ${scenario} (mock transport)`, async t => {
            const ws = await createJobWorkspace(job);
            t.after(ws.cleanup);
            const names = new Set<string>();
            let stops = 0, deletions = 0, resolutions = 0;
            function report(revision: string) {
                const data = result(revision);
                if (scenario === "failed") data.status = "FAILED";
                if (scenario === "invalid") data.jobId = "wrong job";
                return JSON.stringify(data);
            }
            const docker = new DockerSandboxRunner(undefined, undefined, async args => {
                if (args[0] === "rm") { deletions++; return { stdout: "", stderr: "" }; }
                names.add(args[args.indexOf("--name") + 1]);
                assert.ok(args.includes("--rm") && args.includes("none") && args.includes("10001:10001"));
                assert.ok(args.some(x => x.endsWith(":ro")));
                const revision = args.find(x => x.startsWith("SCAN_REVISION="))!.split("=")[1];
                assert.ok(args.some(x => x.endsWith("/input/" + revision + ":ro")));
                if (scenario === "timeout") throw Object.assign(Error("timeout"), { killed: true });
                await fs.writeFile(path.join(ws.outDir, revision, "results.json"), report(revision));
                return { stdout: "", stderr: "" };
            });
            const create: typeof Sandbox.create = async options => {
                assert.equal(options?.persistent, false);
                assert.equal(options?.networkPolicy, "deny-all");
                assert.deepEqual(options?.source, { type: "snapshot", snapshotId: "fixture" });
                assert.equal(options?.env, undefined);
                const name = "vm-" + names.size;
                names.add(name);
                let revision = "";
                return {
                    name, status: "running", createdAt: new Date(),
                    readFileToBuffer: async () => Buffer.from(JSON.stringify({ Version: 2, UpdatedAt: updatedAt })),
                    writeFiles: async (files: { path: string }[]) => assert.equal(files[0].path, "/tmp/revision.tgz"),
                    asUser: (user: string) => ({
                        runCommand: async ({ cmd, args }: { cmd: string, args: string[] }) => {
                            if (user === "thirdeye") {
                                assert.equal(cmd, "/usr/bin/setpriv");
                                assert.ok(args.includes("--no-new-privs") && args.includes("-i"));
                                revision = args.find(x => x.startsWith("SCAN_REVISION="))!.split("=")[1];
                                if (scenario === "timeout") throw new DOMException("deadline", "TimeoutError");
                            }
                            return { exitCode: 0 };
                        },
                    }),
                    readFile: async ({ path }: { path: string }) => {
                        assert.equal(path, "/opt/thirdeye/scan-result.json");
                        return Readable.from([report(revision)]);
                    },
                    stop: async () => { stops++; },
                    delete: async () => { deletions++; },
                } as unknown as Awaited<ReturnType<typeof Sandbox.create>>;
            };
            const runner = provider === "docker" ? docker : new VercelSandboxRunner(cloud, async () => { resolutions++; return manifest; }, create);
            if (scenario === "success") {
                const output = await runner.runScanners(job, ws);
                assert.deepEqual(output, { ...result("head"), baseFindings: result("base").baseFindings });
                assert.deepEqual(JSON.parse(await fs.readFile(path.join(ws.outDir, "results.json"), "utf8")), output);
            } else {
                const expected = scenario === "timeout" ? /timed out/ : scenario === "failed" ? /Incomplete/ : /contract/;
                await assert.rejects(runner.runScanners(job, ws), expected);
                await assert.rejects(fs.access(path.join(ws.outDir, "results.json")));
            }
            assert.equal(names.size, scenario === "success" ? 2 : 1);
            if (provider === "vercel") {
                assert.equal(resolutions, 1);
                assert.equal(stops, names.size);
                assert.equal(deletions, names.size);
            } else if (scenario === "timeout") assert.equal(deletions, 1);
        });
    }
}

test("configuration, authentication, freshness and provider errors fail explicitly", () => {
    assert.deepEqual(sandboxConfig({}), { provider: "docker", concurrency: 5 });
    assert.throws(() => sandboxConfig({ NODE_ENV: "production" }), /PROVIDER/);
    assert.throws(() => sandboxConfig({ SANDBOX_PROVIDER: "typo" }), /PROVIDER/);
    assert.throws(() => sandboxConfig({ SANDBOX_MOCK_MODE: "true" }), /mock/);
    assert.throws(() => sandboxConfig({ SANDBOX_PROVIDER: "vercel" }), /TEAM_ID/);
    assert.throws(() => sandboxConfig({ SANDBOX_PROVIDER: "vercel", VERCEL_PROJECT_ID: "p", VERCEL_TEAM_ID: "t" }), /authentication/);
    assert.throws(() => validateFreshness(updatedAt, Date.parse(updatedAt) + MAX_DB_AGE + 1), /stale/);
    assert.throws(() => validateFreshness("unknown"), /Invalid/);
    for (const [status, reason] of [[401, "authentication"], [403, "authorization"], [404, "not found"], [402, "quota"], [429, "quota"]] as const)
        assert.match(providerError({ response: { status } }).message, new RegExp(reason));
});

test("result reader rejects malformed findings and bounds streamed bytes", async () => {
    const output = result("base");
    output.baseFindings[0].severity = "unknown";
    await assert.rejects(collectResult(Readable.from([JSON.stringify(output)]), job.jobId), /contract/);
    const block = Buffer.alloc(1024 * 1024);
    await assert.rejects(collectResult(Readable.from(Array(MAX_OUTPUT_BYTES / block.length + 1).fill(block)), job.jobId), /limit/);
});

test("source fetcher uses the trusted GitHub endpoint and transfers opaque bytes", async t => {
    const bytes = Buffer.from("opaque archive fixture");
    t.mock.method(globalThis, "fetch", async (url: string, opts: RequestInit) => {
        assert.equal(url, "https://api.github.com/repos/owner/repo/tarball/head");
        assert.equal(new Headers(opts.headers).get("Authorization"), "Bearer fixture");
        return new Response(bytes);
    });
    assert.deepEqual(await downloadArchive(job.repository.cloneUrl, "head", AbortSignal.timeout(5000), "fixture"), bytes);
});

test("pinned SDK serializes the firewall and surfaces quota on the first HTTP request", async t => {
    let requests = 0;
    t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
        requests++;
        const body = JSON.parse(String(init.body));
        assert.deepEqual(body.networkPolicy, { mode: "deny-all" });
        assert.equal(body.persistent, false);
        assert.equal(body.projectId, "test");
        assert.equal(body.env, undefined);
        assert.equal(body.token, undefined);
        return new Response(JSON.stringify({ error: { message: "quota exceeded" } }), { status: 429 });
    });
    await assert.rejects(Sandbox.create({ ...cloud.auth, networkPolicy: "deny-all", persistent: false,
        source: { type: "snapshot", snapshotId: manifest.snapshotId } }),
        error => /quota/.test(providerError(error).message));
    assert.equal(requests, 1);
});
