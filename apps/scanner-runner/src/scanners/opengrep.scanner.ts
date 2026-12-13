import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { SecurityFinding } from "@thirdeye/types";
import { normalizeOpenGrepFindings } from "../normalizer/opengrep.normalizer";

const execFileAsync = promisify(execFile);

export async function runOpenGrep(
    targetDir: string,
    rulesPath: string = "/rules"
): Promise<{ findings: SecurityFinding[]; error?: string }> {
    const args = [
        "scan",
        "--json",
        "--quiet",
        "--no-git-ignore",
        "--config", rulesPath,
        targetDir,
    ];

    let stdout: string;
    let findingsExit = false;
    try {
        console.log(`[OpenGrep] Scanning target: ${targetDir}...`);
        ({ stdout } = await execFileAsync("opengrep", args, {
            maxBuffer: 50 * 1024 * 1024, // 50MB output buffer limit
            timeout: 120_000,
        }));
    } catch (err: any) {
        if (err.code !== 1 || err.killed || err.signal || typeof err.stdout !== "string") {
            return { findings: [], error: "OpenGrep execution failed." };
        }
        stdout = err.stdout;
        findingsExit = true;
    }
    try {
        const report = JSON.parse(stdout);
        if (!Array.isArray(report?.results) || (findingsExit && !report.results.length)) {
            return { findings: [], error: "OpenGrep returned an incomplete report." };
        }
        const findings = normalizeOpenGrepFindings(report, targetDir);
        if (report.errors?.some((item: { level?: string }) => item.level?.toLowerCase() === "error")) {
            return { findings, error: "OpenGrep reported a scan error." };
        }
        return { findings };
    } catch {
        return { findings: [], error: "OpenGrep returned an unreadable report." };
    }
}

