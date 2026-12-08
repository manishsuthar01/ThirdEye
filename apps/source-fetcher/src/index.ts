/**
 * Source Fetcher Entry Point
 *
 * Responsibilities:
 * 1. Read configuration (target repo, clone URL, base SHA, head SHA, auth token).
 * 2. Download the base revision snapshot into /workspace/base.
 * 3. Download the head revision snapshot into /workspace/head.
 * 4. Exit cleanly with code 0 on success, or non-zero on error.
 */

import { spawn } from "node:child_process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import fs from "node:fs/promises";
import path from "node:path";

export function parseRepoSlug(cloneUrl: string): { owner: string; repo: string } {
    const match = cloneUrl.match(/[:/]([^/]+)\/([^/]+?)(?:\.git)?$/);
    if (!match || !match[1] || !match[2]) {
        throw new Error(`[SourceFetcher] Could not parse owner/repo from URL: ${cloneUrl}`);
    }
    return { owner: match[1], repo: match[2] };
}

export async function downloadAndExtractSnapshot(
    owner: string,
    repo: string,
    sha: string,
    targetDir: string,
    token?: string
): Promise<void> {
    const url = `https://api.github.com/repos/${owner}/${repo}/tarball/${sha}`;
    console.log(`[SourceFetcher] Downloading ${owner}/${repo}@${sha} into ${targetDir}...`);

    let lastError: Error | null = null;
    const maxRetries = 3;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            // Ensure a clean target directory before each attempt
            await fs.rm(targetDir, { recursive: true, force: true });
            await fs.mkdir(targetDir, { recursive: true });

            const response = await fetch(url, {
                headers: {
                    "User-Agent": "ThirdEye-SourceFetcher",
                    "Accept": "application/vnd.github.v3+json",
                    ...(token ? { Authorization: `Bearer ${token}` } : {}),
                },
            });

            if (!response.ok || !response.body) {
                throw new Error(`[SourceFetcher] HTTP ${response.status} ${response.statusText}`);
            }

            // Spawn GNU tar with flags safe for non-root extraction on Windows Docker bind mounts
            const tarProcess = spawn("tar", [
                "-xz",
                "--no-same-owner",
                "--no-same-permissions",
                "-m",
                "-C", targetDir,
                "--strip-components=1",
            ]);

            let tarStderr = "";
            tarProcess.stderr.on("data", (chunk) => {
                tarStderr += chunk.toString();
            });

            const exitPromise = new Promise<number>((resolve, reject) => {
                tarProcess.on("error", reject);
                tarProcess.on("close", (code) => resolve(code ?? 1));
            });

            // @ts-ignore
            const nodeStream = Readable.fromWeb(response.body as any);

            try {
                await pipeline(nodeStream, tarProcess.stdin);
            } catch (streamErr: any) {
                const code = await exitPromise.catch(() => 1);
                const details = tarStderr.trim().replace(/\r?\n+/g, "; ") || streamErr.message;
                throw new Error(`[SourceFetcher] tar stream failed (exit ${code}): ${details}`);
            }

            const exitCode = await exitPromise;
            if (exitCode !== 0) {
                const details = tarStderr.trim().replace(/\r?\n+/g, "; ") || "no stderr output";
                throw new Error(`[SourceFetcher] tar process failed (exit ${exitCode}): ${details}`);
            }

            console.log(`[SourceFetcher] Extracted snapshot into ${targetDir}`);
            return; // Success!
        } catch (err: any) {
            lastError = err;
            console.warn(`[SourceFetcher] Attempt ${attempt}/${maxRetries} failed: ${err.message}`);
            if (attempt < maxRetries) {
                const backoffMs = attempt * 1500;
                await new Promise((resolve) => setTimeout(resolve, backoffMs));
            }
        }
    }

    throw new Error(`[SourceFetcher] Failed to fetch and extract snapshot after ${maxRetries} attempts: ${lastError?.message}`);
}

async function main(): Promise<void> {
    console.log("[SourceFetcher] Starting source acquisition...");

    const cloneUrl = process.env.CLONE_URL;
    const baseSha = process.env.BASE_SHA;
    const headSha = process.env.HEAD_SHA;
    const token = process.env.GITHUB_TOKEN;
    const workspaceRoot = process.env.WORKSPACE_DIR || "/workspace";

    if (!cloneUrl || !baseSha || !headSha) {
        throw new Error("[SourceFetcher] Missing required environment variables (CLONE_URL, BASE_SHA, HEAD_SHA)");
    }

    const { owner, repo } = parseRepoSlug(cloneUrl);
    const baseDir = path.join(workspaceRoot, "base");
    const headDir = path.join(workspaceRoot, "head");

    // Ensure output directories exist on disk
    await Promise.all([
        fs.mkdir(baseDir, { recursive: true }),
        fs.mkdir(headDir, { recursive: true }),
    ]);

    // Download both revisions concurrently
    await Promise.all([
        downloadAndExtractSnapshot(owner, repo, baseSha, baseDir, token),
        downloadAndExtractSnapshot(owner, repo, headSha, headDir, token),
    ]);

    console.log("[SourceFetcher] All snapshots successfully acquired.");
}

main().catch((err) => {
    console.error("[SourceFetcher] Fatal error:", err);
    process.exit(1);
});
