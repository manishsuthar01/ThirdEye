import type { ScanJob, ScanResult } from "@thirdeye/types";
import type { EphemeralWorkspace } from "./job-manager";
import { MAX_OUTPUT_BYTES } from "@thirdeye/types";
import fs from "node:fs/promises";
import path from "node:path";

export interface SandboxRunnerClient {
    fetchSources(job: ScanJob, workspace: EphemeralWorkspace): Promise<void>;
    runScanners(job: ScanJob, workspace: EphemeralWorkspace): Promise<ScanResult>;
}

export type Revision = "base" | "head";
export { MAX_OUTPUT_BYTES } from "@thirdeye/types";

function validFinding(f: ScanResult["baseFindings"][number]) {
    return f && [f.ruleId, f.title, f.fingerprint, f.description].every(x => typeof x === "string")
        && f.ruleId && f.fingerprint && ["sast", "dependency", "secret"].includes(f.category)
        && ["critical", "high", "medium", "low", "info"].includes(f.severity)
        && ["opengrep", "trivy", "thirdeye_auth", "thirdeye_files", "thirdeye_config"].includes(f.source)
        && typeof f.location?.file === "string" && [f.location.startLine, f.location.endLine].every(n => n === undefined || Number.isSafeInteger(n))
        && Array.isArray(f.evidence) && f.evidence.every(x => typeof x === "string")
        && (f.remediation === undefined || typeof f.remediation === "string");
}

export async function collectResult(stream: NodeJS.ReadableStream | null, jobId: string): Promise<ScanResult> {
    if (!stream) throw new Error("Missing scanner output");
    let bytes = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
        const buf = Buffer.from(chunk);
        bytes += buf.length;
        if (bytes > MAX_OUTPUT_BYTES) throw new Error("Scanner output exceeds size limit");
        chunks.push(buf);
    }
    let value;
    try { value = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { throw new Error("Invalid scanner output JSON"); }
    if (value?.jobId !== jobId || !["SUCCESS", "FAILED"].includes(value.status)
        || typeof value.scannerMetadata?.scannedAt !== "string" || !Number.isFinite(Date.parse(value.scannerMetadata.scannedAt))
        || ![value.scannerMetadata.opengrepVersion, value.scannerMetadata.trivyDbVersion].every(v => v === undefined || typeof v === "string")
        || ![value.baseFindings, value.headFindings].every(items => Array.isArray(items) && items.every(validFinding))
        || (value.errors !== undefined && !(Array.isArray(value.errors) && value.errors.every((x: unknown) => typeof x === "string")))) {
        throw new Error("Invalid scanner output contract");
    }
    if (value.status === "FAILED" || value.errors?.length) throw new Error("Incomplete scanner results");
    return value;
}

export async function scanRevisions(job: ScanJob, workspace: EphemeralWorkspace,
    run: (revision: Revision, remainingMs: number) => Promise<ScanResult>): Promise<ScanResult> {
    if (!Number.isSafeInteger(job.timeoutMs) || job.timeoutMs <= 0) throw new Error("Invalid scan timeout");
    const deadline = Date.now() + job.timeoutMs;
    const base = await run("base", job.timeoutMs);
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("Scan timed out");
    const head = await run("head", remaining);
    if (base.headFindings.length || head.baseFindings.length) throw new Error("Unexpected cross-revision output");
    const result = { ...head, baseFindings: base.baseFindings };
    const json = JSON.stringify(result);
    if (Buffer.byteLength(json) > MAX_OUTPUT_BYTES) throw new Error("Combined scanner output exceeds size limit");
    await fs.writeFile(path.join(workspace.outDir, "results.json"), json);
    return result;
}

