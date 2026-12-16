import { getPool } from "../client";

export type ScanJobStatus = "QUEUED" | "RUNNING" | "COMPLETED" | "FAILED";
export type ScanVerdict = "PASS" | "WARN" | "BLOCK";

export interface ScanJobRow {
    id: string;
    repository_id: number;
    trigger_id: string | null;
    status: ScanJobStatus;
    verdict: ScanVerdict | null;
    pr_number: number | null;
    base_sha: string;
    head_sha: string;
    risk_score: number | null;
    duration_ms: number | null;
    error_message: string | null;
    created_at: Date;
    completed_at: Date | null;
}

export interface CreateScanJobInput {
    id: string;
    repositoryId: number;
    triggerId?: string | null;
    prNumber?: number | null;
    baseSha: string;
    headSha: string;
}

export interface CompleteScanJobInput {
    id: string;
    verdict: ScanVerdict;
    riskScore: number;
    durationMs: number;
}

export interface FailScanJobInput {
    id: string;
    errorMessage: string;
    durationMs?: number;
}

export async function createScanJob(
    input: CreateScanJobInput
): Promise<ScanJobRow | null> {
    const sql = `
        INSERT INTO scan_jobs (
            id, repository_id, trigger_id, status, pr_number, base_sha, head_sha
        )
        VALUES ($1, $2, $3, 'RUNNING', $4, $5, $6)
        ON CONFLICT (repository_id, trigger_id) DO NOTHING
        RETURNING *;
    `;

    const values = [
        input.id,
        input.repositoryId,
        input.triggerId ?? null,
        input.prNumber ?? null,
        input.baseSha,
        input.headSha,
    ];

    const { rows } = await getPool().query<ScanJobRow>(sql, values);
    return rows[0] ?? null;
}


export async function completeScanJob(
    input: CompleteScanJobInput
): Promise<ScanJobRow | null> {
    const sql = `
        UPDATE scan_jobs
        SET status = 'COMPLETED',
            verdict = $2,
            risk_score = $3,
            duration_ms = $4,
            completed_at = NOW()
        WHERE id = $1
        RETURNING *;
    `;

    const values = [
        input.id,
        input.verdict,
        Math.round(input.riskScore),
        Math.round(input.durationMs),
    ];

    const { rows } = await getPool().query<ScanJobRow>(sql, values);
    return rows[0] ?? null;
}

export async function failScanJob(
    input: FailScanJobInput
): Promise<ScanJobRow | null> {
    const sql = `
        UPDATE scan_jobs
        SET status = 'FAILED',
            error_message = $2,
            duration_ms = $3,
            completed_at = NOW()
        WHERE id = $1
        RETURNING *;
    `;

    const values = [
        input.id,
        input.errorMessage,
        input.durationMs !== undefined ? Math.round(input.durationMs) : null,
    ];

    const { rows } = await getPool().query<ScanJobRow>(sql, values);
    return rows[0] ?? null;
}

export interface RecentScanJobRow {
    id: string;
    repository_slug: string;
    pr_number: number | null;
    status: ScanJobStatus;
    verdict: ScanVerdict | null;
    risk_score: number | null;
    duration_ms: number | null;
    head_sha: string;
    findings_count: number;
    created_at: Date;
    completed_at: Date | null;
}

export async function listRecentScanJobs(limit = 20): Promise<RecentScanJobRow[]> {
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const sql = `
        SELECT
            sj.id,
            r.slug AS repository_slug,
            sj.pr_number,
            sj.status,
            sj.verdict,
            sj.risk_score,
            sj.duration_ms,
            sj.head_sha,
            COUNT(sf.finding_id)::int AS findings_count,
            sj.created_at,
            sj.completed_at
        FROM scan_jobs sj
        JOIN repositories r ON r.id = sj.repository_id
        LEFT JOIN scan_findings sf ON sf.scan_job_id = sj.id
        GROUP BY sj.id, r.slug
        ORDER BY sj.created_at DESC
        LIMIT $1;
    `;

    const { rows } = await getPool().query<RecentScanJobRow>(sql, [safeLimit]);
    return rows;
}
