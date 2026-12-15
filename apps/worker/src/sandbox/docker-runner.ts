import type { ScanJob, ScanResult } from "@thirdeye/types";
import type { EphemeralWorkspace } from "./job-manager";
import { execFile } from "node:child_process"
import { promisify } from "node:util";
import path from "node:path";
import fs from 'node:fs/promises';

import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { collectResult, scanRevisions, type SandboxRunnerClient } from "./runner-client";
/**
 * Orchestrator client responsible for spawning disposable Docker containers
 * for Compartment 1 (Source Fetcher) and Compartment 2 (Scanner Runner).
 */
const execFileAsync = promisify(execFile);

export class DockerSandboxRunner implements SandboxRunnerClient {
    constructor(
        private fetcherImage: string = process.env.SOURCE_FETCHER_IMAGE || "thirdeye-source-fetcher:latest",
        private scannerImage: string = process.env.SCANNER_RUNNER_IMAGE || "thirdeye-scanner-runner:latest",
        private execute = async (args: string[], timeout: number) => execFileAsync("docker", args, { timeout })
    ) { }

    private async runDocker(args: string[], timeoutMs: number = 120_000): Promise<{ stdout: string, stderr: string }> {
        try {
            return await this.execute(args, timeoutMs);
        } catch (err: any) {
            if (err.killed) {
                throw new Error(`[Docker] Process timed out after ${timeoutMs / 1000}s`);
            }
            const rawReason = (err.stderr || err.code?.toString() || "Unknown error").trim();
            if (rawReason) {
                console.error(`[Docker] Container stderr:\n${rawReason}`);
            }
            const lines = rawReason.split(/\r?\n/).filter(Boolean);
            const firstMeaningful = lines.find((l: string) => /tar:|fatal error:|http \d+/i.test(l)) || lines[0] || "Unknown error";
            throw new Error(`[Docker] Failed (exit ${err.code ?? "?"}): ${firstMeaningful}`);
        }
    }

    async fetchSources(job: ScanJob, workspace: EphemeralWorkspace): Promise<void> {
        await Promise.all([fs.chmod(workspace.baseDir, 0o777), fs.chmod(workspace.headDir, 0o777)]);
        const args: string[] = [
            "run",
            "--rm",
            "--dns", "8.8.8.8",
            "--dns", "1.1.1.1",
            "-v", `${workspace.baseDir}:/workspace/base`,
            "-v", `${workspace.headDir}:/workspace/head`,
            "-e", `CLONE_URL=${job.repository.cloneUrl}`,
            "-e", `BASE_SHA=${job.revisions.baseSha || 'main'}`,
            "-e", `HEAD_SHA=${job.revisions.headSha}`,
            ...(process.env.GITHUB_TOKEN ? [
                '-e', 'GITHUB_TOKEN'] : []),
            this.fetcherImage,
        ];

        console.log(`[DockerRunner] Spawning Source Fetcher for ${job.repository.slug}...`);
        await this.disposable(args, 120_000);
        console.log(`[DockerRunner] Source snapshots successfully prepared.`);
    }

    private async disposable(args: string[], timeout: number) {
        const name = "thirdeye-" + randomUUID();
        try {
            await this.runDocker([args[0], "--name", name, ...args.slice(1)], timeout);
        } catch (error) {
            await this.execute(["rm", "-f", name], 10000).catch(() => console.warn("[Docker] Check cleanup for", name));
            throw error;
        }
    }

    async runScanners(job: ScanJob, workspace: EphemeralWorkspace): Promise<ScanResult> {
        return scanRevisions(job, workspace, async (revision, remaining) => {
            const input = revision === "base" ? workspace.baseDir : workspace.headDir;
            const out = path.join(workspace.outDir, revision);
            await fs.mkdir(out);
            await fs.chmod(out, 0o777); // Parent workspace is private, container runs as UID 10001.
            await this.disposable([
                "run", "--rm", "--network", "none", "--memory", "2g", "--cpus", "2.0",
                "--pids-limit", "512", "--user", "10001:10001", "--cap-drop", "ALL",
                "--security-opt", "no-new-privileges:true", "-v", `${input}:/input/${revision}:ro`,
                "-v", `${out}:/out`, "-e", `JOB_ID=${job.jobId}`, "-e", `SCAN_REVISION=${revision}`,
                this.scannerImage,
            ], remaining);
            const filename = path.join(out, "results.json");
            if (!(await fs.lstat(filename)).isFile()) throw new Error("Missing regular scanner output");
            const handle = await fs.open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
            try { return await collectResult(handle.createReadStream(), job.jobId); }
            finally { await handle.close(); }
        });
    }
}
