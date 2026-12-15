import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { downloadArchive } from "./archive.js";

async function main() {
    const { CLONE_URL, BASE_SHA, HEAD_SHA, GITHUB_TOKEN, WORKSPACE_DIR = "/workspace" } = process.env;
    if (!CLONE_URL || !BASE_SHA || !HEAD_SHA) throw new Error("Missing source-fetcher configuration");
    const staging = await fs.mkdtemp(path.join(tmpdir(), "archives-"));
    try {
        for (const [revision, sha] of [["base", BASE_SHA], ["head", HEAD_SHA]]) {
            const archive = path.join(staging, revision + ".tgz");
            await fs.writeFile(archive, await downloadArchive(CLONE_URL, sha, AbortSignal.timeout(120000), GITHUB_TOKEN));
            await promisify(execFile)("python3", ["/app/extract.py", archive, path.join(WORKSPACE_DIR, revision), "--bind-mount"], {
                timeout: 120000, env: { PATH: "/usr/bin:/bin" },
            });
        }
    } finally {
        await fs.rm(staging, { recursive: true, force: true });
    }
}

main().catch(error => { console.error("[SourceFetcher]", error.message); process.exitCode = 1; });
