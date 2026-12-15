import { randomUUID } from "node:crypto";
import { Sandbox } from "@vercel/sandbox";
import { downloadArchive } from "@thirdeye/source-fetcher/archive";
import type { ScanJob } from "@thirdeye/types";
import fs from "node:fs/promises";
import path from "node:path";
import type { CloudConfig } from "./config";
import type { EphemeralWorkspace } from "./job-manager";
import { collectResult, scanRevisions, type SandboxRunnerClient, type Revision } from "./runner-client";
import { activeSnapshot, validateFreshness, type Manifest } from "./snapshots";

export function providerError(error: unknown): Error {
    const e = error as { response?: { status: number }, name?: string, message?: string, json?: { error?: { code?: string } } };
    const status = e?.response?.status;
    if (status === 402 || status === 429 || (status === 403 && /quota|limit_exceeded/i.test(e.json?.error?.code || ""))) return new Error("Vercel Sandbox quota or rate limit reached", { cause: error });
    if (status === 401 || status === 403) return new Error("Vercel Sandbox authentication or authorization failed", { cause: error });
    if (status === 404) return new Error("Vercel Sandbox or active snapshot was not found", { cause: error });
    if (e?.name === "AbortError" || e?.name === "TimeoutError") return new Error("Vercel Sandbox timed out", { cause: error });
    return error instanceof Error ? error : new Error("Vercel Sandbox operation failed");
}

export async function dispose(vm: Sandbox) {
    try {
        if (vm.status === "running" || vm.status === "pending") await vm.stop({ signal: AbortSignal.timeout(15000) });
    } finally {
        try {
            console.info("[SandboxUsage]", JSON.stringify({ name: vm.name, creations: 1, memoryMb: vm.memory,
                wallMs: vm.totalDurationMs ?? (Date.now() - vm.createdAt.getTime()),
                cpuMs: vm.activeCpuUsageMs ?? vm.totalActiveCpuDurationMs, networkTransfer: vm.networkTransfer }));
        } finally {
            await vm.delete({ deleteOrphanSnapshots: false, signal: AbortSignal.timeout(15000) });
        }
    }
}

export async function runRevision(vm: Sandbox, revision: Revision, archive: string, jobId: string, signal: AbortSignal) {
    const root = vm.asUser("root");
    // Upload only opaque bytes to a fixed path. A separate unprivileged UID owns the extracted tree.
    await vm.writeFiles([{ path: "/tmp/revision.tgz", localPath: archive, mode: 0o644 }], { signal });
    const target = "/input/" + revision;
    const prepare = await root.runCommand({ cmd: "install", args: ["-d", "-m", "0755", "-o", "source", target], signal });
    if (prepare.exitCode !== 0) throw new Error("Could not prepare scanner input");
    const extract = await vm.asUser("source").runCommand({ cmd: "/usr/bin/python3",
        args: ["-I", "/opt/thirdeye/extract.py", "/tmp/revision.tgz", target], signal });
    if (extract.exitCode !== 0) throw new Error("Invalid or oversized repository archive");

    const scan = await vm.asUser("thirdeye").runCommand({ cmd: "/usr/bin/setpriv",
        args: ["--no-new-privs", "/usr/bin/prlimit", "--nproc=512:512", "--", "/usr/bin/env", "-i", "HOME=/home/thirdeye", "PATH=/usr/local/bin:/usr/bin:/bin",
            "TRIVY_CACHE_DIR=/opt/thirdeye/cache", "SEMGREP_SEND_METRICS=off", "OPENGREP_ENABLE_VERSION_CHECK=0",
            "JOB_ID=" + jobId, "SCAN_REVISION=" + revision, "/usr/local/bin/node", "/app/dist/apps/scanner-runner/src/index.js"],
        cwd: "/app", signal });
    if (scan.exitCode === 137 || signal.aborted) throw new Error("Scanner timed out or exceeded its memory limit");
    if (scan.exitCode !== 0) throw new Error("Scanner process failed");
    // Move the directory entry before inspecting it. The scanner cannot swap
    // a checked path for a symlink inside the root-owned destination.
    const seal = await root.runCommand({ cmd: "/usr/bin/python3", args: ["-I", "-c", [
        "import os, stat",
        "p = '/opt/thirdeye/scan-result.json'",
        "os.rename('/out/results.json', p)",
        "s = os.lstat(p)",
        "if not stat.S_ISREG(s.st_mode) or s.st_nlink != 1 or s.st_uid != 10001: raise ValueError('invalid output file')",
        "os.chown(p, 0, 0)",
        "os.chmod(p, 0o444)",
    ].join("\n")], signal });
    if (seal.exitCode !== 0) throw new Error("Invalid scanner output file");
    return collectResult(await vm.readFile({ path: "/opt/thirdeye/scan-result.json" }, { signal }), jobId);
}

export class VercelSandboxRunner implements SandboxRunnerClient {
    constructor(private config: CloudConfig, private resolve = activeSnapshot, private create = Sandbox.create) {}

    async fetchSources(job: ScanJob, workspace: EphemeralWorkspace) {
        const signal = AbortSignal.timeout(Math.min(job.timeoutMs, this.config.timeoutMs));
        for (const [name, sha] of [["base", job.revisions.baseSha], ["head", job.revisions.headSha]]) {
            const archive = await downloadArchive(job.repository.cloneUrl, sha, signal, process.env.GITHUB_TOKEN);
            await fs.writeFile(path.join(workspace.workspacePath, name + ".tgz"), archive, { mode: 0o600 });
        }
    }

    async runScanners(job: ScanJob, workspace: EphemeralWorkspace) {
        const deadline = Date.now() + Math.min(job.timeoutMs, this.config.timeoutMs);
        const manifest = await this.resolve(this.config);
        const bounded = { ...job, timeoutMs: deadline - Date.now() };
        if (bounded.timeoutMs <= 0) throw new Error("Scan timed out resolving snapshot");
        return scanRevisions(bounded, workspace, (revision, remaining) =>
            this.scan(manifest, revision, path.join(workspace.workspacePath, revision + ".tgz"), job.jobId, remaining));
    }

    async scan(manifest: Manifest, revision: Revision, archive: string, jobId: string, timeout: number) {
        const signal = AbortSignal.timeout(timeout);
        validateFreshness(manifest.updatedAt);
        let vm: Sandbox | undefined;
        let failed = false;
        try {
            vm = await this.create({ ...this.config.auth, name: "thirdeye-" + randomUUID(), source: { type: "snapshot", snapshotId: manifest.snapshotId },
                persistent: false, networkPolicy: "deny-all", resources: { vcpus: this.config.vcpus },
                tags: { role: "thirdeye-scan" }, timeout, signal });
            const data = await vm.readFileToBuffer({ path: "/opt/thirdeye/cache/db/metadata.json" }, { signal });
            const metadata = JSON.parse(data?.toString() || "null");
            if (metadata?.Version !== 2 || metadata.UpdatedAt !== manifest.updatedAt) throw new Error("Snapshot database metadata mismatch");
            validateFreshness(metadata.UpdatedAt);
            return await runRevision(vm, revision, archive, jobId, signal);
        } catch (error) {
            failed = true;
            throw providerError(signal.aborted ? signal.reason : error);
        } finally {
            if (vm) {
                try { await dispose(vm); }
                catch (error) {
                    if (!failed) throw providerError(error);
                    console.warn("[Vercel] Could not confirm cleanup", vm.name);
                }
            }
        }
    }
}
