/**
 * @thirdeye/database
 *
 * PostgreSQL client, migrations, and typed query functions
 * shared across the API, worker, and web apps.
 */

// --- Client & Transactions ---
export {
    getPool,
    createDirectPool,
    withPoolTransaction,
    withTransaction,
    pingDatabase,
    closeDatabase,
} from "./client";

// --- Migrations ---
export { runMigration } from "./migrate";

// --- Repositories ---
export { upsertRepository } from "./queries/repositories";
export type {
    RepositoryRow,
    UpsertRepositoryInput,
} from "./queries/repositories";

// --- Scan Jobs ---
export {
    createScanJob,
    completeScanJob,
    failScanJob,
    listRecentScanJobs,
} from "./queries/scan-jobs";
export type {
    ScanJobRow,
    RecentScanJobRow,
    ScanJobStatus,
    ScanVerdict,
    CreateScanJobInput,
    CompleteScanJobInput,
    FailScanJobInput,
} from "./queries/scan-jobs";

// --- Findings ---
export { saveScanFindings } from "./queries/findings";
export type {
    DeltaClassification,
    FindingSeverity,
    TriageStatus,
    FindingInput,
    SecurityDeltaInput,
    SaveScanFindingsInput,
} from "./queries/findings";
