import { withTransaction } from "../client";

export type DeltaClassification = "new" | "worsened" | "persistent" | "resolved";
export type FindingSeverity = "critical" | "high" | "medium" | "low" | "info";
export type TriageStatus = "OPEN" | "IGNORED" | "FALSE_POSITIVE" | "RESOLVED";

export interface FindingInput {
    fingerprint: string;
    ruleId: string;
    source: string;
    category: string;
    severity: FindingSeverity;
    title: string;
    location: {
        file: string;
        startLine?: number;
        endLine?: number;
    };
    evidence: string[];
}

export interface SecurityDeltaInput {
    new: FindingInput[];
    resolved: FindingInput[];
    persistent: FindingInput[];
    worsened: FindingInput[];
}

export interface SaveScanFindingsInput {
    repositoryId: number;
    scanJobId: string;
    delta: SecurityDeltaInput;
}

interface FlattenedFinding {
    finding: FindingInput;
    classification: DeltaClassification;
}

function flattenAndDeduplicate(delta: SecurityDeltaInput): FlattenedFinding[] {
    const byFingerprint = new Map<string, FlattenedFinding>();

    // Insert lowest -> highest priority so regressions overwrite duplicates cleanly
    const groups: Array<[DeltaClassification, FindingInput[]]> = [
        ["resolved", delta.resolved],
        ["persistent", delta.persistent],
        ["worsened", delta.worsened],
        ["new", delta.new],
    ];

    for (const [classification, list] of groups) {
        for (const finding of list) {
            const fp = finding.fingerprint.trim();
            byFingerprint.set(fp, { finding, classification });
        }
    }

    // Sort deterministically by fingerprint to prevent lock-order deadlocks across concurrent workers
    return Array.from(byFingerprint.values()).sort((a, b) =>
        a.finding.fingerprint.localeCompare(b.finding.fingerprint)
    );
}

export async function saveScanFindings(input: SaveScanFindingsInput): Promise<number> {
    const items = flattenAndDeduplicate(input.delta);
    if (items.length === 0) {
        return 0;
    }

    const fingerprints: string[] = [];
    const ruleIds: string[] = [];
    const sources: string[] = [];
    const categories: string[] = [];
    const titles: string[] = [];
    const filePaths: string[] = [];
    const severities: string[] = [];
    const evidences: string[] = [];

    for (const { finding } of items) {
        fingerprints.push(finding.fingerprint.trim());
        ruleIds.push(finding.ruleId);
        sources.push(finding.source);
        categories.push(finding.category);
        titles.push(finding.title);
        filePaths.push(finding.location.file);
        severities.push(finding.severity);
        evidences.push(JSON.stringify(finding.evidence ?? []));
    }

    const upsertFindingsSql = `
        INSERT INTO findings (
            repository_id, fingerprint, rule_id, source, category, title, file_path, severity, evidence
        )
        SELECT
            $1, u.fingerprint, u.rule_id, u.source, u.category, u.title, u.file_path, u.severity, u.evidence
        FROM UNNEST(
            $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::jsonb[]
        ) AS u(fingerprint, rule_id, source, category, title, file_path, severity, evidence)
        ON CONFLICT (repository_id, fingerprint)
        DO UPDATE SET
            severity = EXCLUDED.severity,
            title = EXCLUDED.title,
            file_path = EXCLUDED.file_path,
            evidence = EXCLUDED.evidence,
            last_seen_at = NOW()
        RETURNING id, fingerprint;
    `;

    const insertScanFindingsSql = `
        INSERT INTO scan_findings (
            scan_job_id, finding_id, classification, severity_at_scan, start_line
        )
        SELECT
            $1, u.finding_id, u.classification, u.severity_at_scan, u.start_line
        FROM UNNEST(
            $2::uuid[], $3::text[], $4::text[], $5::int4[]
        ) AS u(finding_id, classification, severity_at_scan, start_line)
        ON CONFLICT (scan_job_id, finding_id) DO NOTHING;
    `;

    await withTransaction(async (client) => {
        const { rows } = await client.query<{ id: string; fingerprint: string }>(
            upsertFindingsSql,
            [
                input.repositoryId,
                fingerprints,
                ruleIds,
                sources,
                categories,
                titles,
                filePaths,
                severities,
                evidences,
            ]
        );

        // Trim CHAR(64) padding (e.g. shorter mock fingerprints) before matching
        const findingIdByFingerprint = new Map<string, string>(
            rows.map((r) => [r.fingerprint.trim(), r.id])
        );

        const findingIds: string[] = [];
        const classifications: string[] = [];
        const severitiesAtScan: string[] = [];
        const startLines: Array<number | null> = [];

        for (const { finding, classification } of items) {
            const findingId = findingIdByFingerprint.get(finding.fingerprint.trim());
            if (!findingId) {
                throw new Error(`[@thirdeye/database]: Missing upserted finding ID for ${finding.fingerprint}`);
            }

            findingIds.push(findingId);
            classifications.push(classification);
            severitiesAtScan.push(finding.severity);
            startLines.push(finding.location.startLine ?? null);
        }

        await client.query(insertScanFindingsSql, [
            input.scanJobId,
            findingIds,
            classifications,
            severitiesAtScan,
            startLines,
        ]);
    });

    return items.length;
}
