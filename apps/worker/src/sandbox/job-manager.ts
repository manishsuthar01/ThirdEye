import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import type { ScanJob } from "@thirdeye/types";

export interface EphemeralWorkspace {
    workspacePath: string;
    baseDir: string;
    headDir: string;
    outDir: string;
    cleanup: () => Promise<void>;
}

export async function createJobWorkspace(_job: ScanJob): Promise<EphemeralWorkspace> {
    const workspacePath = await fs.mkdtemp(path.join(os.tmpdir(), "thirdeye-job-"));
    const baseDir = path.join(workspacePath, "base");
    const headDir = path.join(workspacePath, "head");
    const outDir = path.join(workspacePath, "out");

    try {
        for (const directory of [baseDir, headDir, outDir]) await fs.mkdir(directory);
    } catch (error) {
        await fs.rm(workspacePath, { recursive: true, force: true });
        throw error;
    }

    return {
        workspacePath,
        baseDir,
        headDir,
        outDir,
        cleanup: async () => {
            for (let attempt = 1; attempt <= 3; attempt++) {
                try {
                    await fs.rm(workspacePath, { recursive: true, force: true });
                    console.log(`[JobManager] Cleaned up workspace: ${workspacePath}`);
                    return;
                } catch (err) {
                    if (attempt === 3) {
                        console.error(`[JobManager] Failed to clean up workspace ${workspacePath}:`, err);
                    } else {
                        await new Promise((r) => setTimeout(r, 1000));
                    }
                }
            }
        }
    };
}
