import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { SecurityFinding } from "@thirdeye/types";
import { normalizeTrivyFindings } from "../normalizer/trivy.normalizer";

const execFileAsync = promisify(execFile);

export async function runTrivy(
    targetDir: string
): Promise<{ findings: SecurityFinding[]; error?: string }> {
    const args = [
        "fs",
        "--format", "json",
        "--skip-db-update",
        "--offline-scan",
        "--skip-java-db-update",
        "--skip-check-update",
        "--skip-version-check",
        "--cache-backend", "memory",
        "--scanners", "vuln,secret",
        targetDir,
    ];

    try {
        console.log(`[Trivy] Scanning target: ${targetDir}...`);
        const { stdout } = await execFileAsync("trivy", args, {
            maxBuffer: 50 * 1024 * 1024,
            timeout: 120_000,
        });

        const rawJson = JSON.parse(stdout);
        // A clean Trivy report can omit Results when no targets were found.
        const emptyReport = rawJson?.Results == null && typeof rawJson?.SchemaVersion === "number" &&
            typeof rawJson?.ArtifactName === "string";
        if (!Array.isArray(rawJson?.Results) && !emptyReport) {
            return { findings: [], error: "Trivy returned an incomplete report." };
        }
        const findings = normalizeTrivyFindings(rawJson, targetDir);
        console.log(`[Trivy] Completed for ${targetDir}: ${findings.length} findings.`);
        return { findings };
    } catch {
        return { findings: [], error: "Trivy failed to produce a readable report." };
    }
}

