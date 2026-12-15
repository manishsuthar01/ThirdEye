/**
 * Scanner Runner Entry Point
 *
 * Environment: Offline, read-only input, unprivileged scanner user.
 *
 * Responsibilities:
 * 1. Read input snapshots from /input/base and /input/head.
 * 2. Execute OpenGrep (SAST) on both snapshots using offline rules.
 * 3. Execute Trivy (SCA & Secrets) on both snapshots using preloaded DB.
 * 4. Normalize SARIF/JSON results into canonical SecurityFinding[].
 * 5. Write the final ScanResult JSON to /out/results.json.
 */

import fs from "node:fs/promises";
import path from "node:path";
import type { ScanResult } from "@thirdeye/types";
import { validateFreshness, MAX_OUTPUT_BYTES } from "../../../packages/types/src/scanner-policy";
import { runOpenGrep } from "./scanners/opengrep.scanner";
import { runTrivy } from "./scanners/trivy.scanner";
import { scanSnapshot } from "./scanners/snapshot.scanner";

async function main(): Promise<void> {
    console.log("[ScannerRunner] Starting offline security analysis...");

    const inputDir = process.env.INPUT_DIR || "/input";
    const outDir = process.env.OUT_DIR || "/out";
    const jobId = process.env.JOB_ID || "unknown-job";

    const baseDir = path.join(inputDir, "base");
    const headDir = path.join(inputDir, "head");

    let dbVersion = "preloaded";
    if (process.env.TRIVY_CACHE_DIR) {
        const metadata = JSON.parse(await fs.readFile(path.join(process.env.TRIVY_CACHE_DIR, "db/metadata.json"), "utf8"));
        if (metadata.Version !== 2) throw new Error("Unknown Trivy database schema");
        validateFreshness(metadata.UpdatedAt);
        dbVersion = metadata.UpdatedAt;
    }
    const revision = process.env.SCAN_REVISION;
    if (revision && revision !== "base" && revision !== "head") throw new Error("Invalid SCAN_REVISION");

    async function scan(dir: string, label: string) {
        if (revision && revision !== label) return { findings: [], errors: [] };
        await fs.access(dir);
        const [opengrep, trivy, local] = await Promise.all([runOpenGrep(dir), runTrivy(dir), scanSnapshot(dir)]);
        return {
            findings: [...opengrep.findings, ...trivy.findings, ...local],
            errors: [opengrep, trivy].flatMap(scan => scan.error ? [label + ": " + scan.error] : []),
        };
    }
    const [base, head] = await Promise.all([scan(baseDir, "base"), scan(headDir, "head")]);
    const baseFindings = base.findings;
    const headFindings = head.findings;
    const errors = [...base.errors, ...head.errors];

    const scanResult: ScanResult = {
        jobId,
        status: errors.length ? "FAILED" : "SUCCESS",
        scannerMetadata: {
            opengrepVersion: "offline",
            trivyDbVersion: dbVersion,
            scannedAt: new Date().toISOString(),
        },
        baseFindings,
        headFindings,
        ...(errors.length > 0 ? { errors } : {}),
    };

    // Ensure output directory exists and write results.json
    await fs.mkdir(outDir, { recursive: true });
    const resultsPath = path.join(outDir, "results.json");
    const json = JSON.stringify(scanResult);
    if (Buffer.byteLength(json) > MAX_OUTPUT_BYTES) throw new Error("Scanner output exceeds size limit");
    await fs.writeFile(resultsPath, json, "utf8");

    console.log(`[ScannerRunner] Analysis complete. Base findings: ${baseFindings.length}, Head findings: ${headFindings.length}`);
    console.log(`[ScannerRunner] Results successfully written to ${resultsPath}`);
}

main().catch((err) => {
    console.error("[ScannerRunner] Fatal error:", err);
    process.exit(1);
});
