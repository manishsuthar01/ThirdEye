import { randomUUID } from "node:crypto";
import {
    completeScanJob,
    createScanJob,
    failScanJob,
    saveScanFindings,
    upsertRepository,
    type ScanJobRow,
} from "@thirdeye/database";
import type { NormalizedWebhookEvent, ScanJob } from "@thirdeye/types";
import { acquireLock, redis, releaseLock } from "../lib/redis";
import { scanPullRequestRevisions, type PullRequestScanOutcome } from "../orchestrators/scan-pipeline";
import type { SandboxRunnerClient } from "../sandbox/runner-client";

const COMMIT_LOCK_TTL_SECONDS = 150;
const SCAN_TIMEOUT_MS = 20 * 60 * 1000;
const SCAN_RESULT_TTL_SECONDS = 7 * 24 * 60 * 60;

/**
 * Validates an incoming webhook event and turns supported PR events into a ScanJob.
 * Returns null for events that do not require a pull request comparison.
 */
function acceptPullRequestEvent(event: NormalizedWebhookEvent): ScanJob | null {
    if (!event.commitSha) {
        console.warn(`[Webhook] Skipping ${event.triggerId}: No commit SHA found.`);
        return null;
    }

    const shortSha = event.commitSha.slice(0, 7);

    if (event.eventType === "push") {
        console.log(`[Webhook] Push event on ${event.projectSlug} (${shortSha})`);
        return null;
    }

    if (event.eventType !== "pull_request") {
        return null;
    }

    console.log(`[Webhook] PR #${event.metadata.prNumber} [${event.metadata.action}] on ${event.projectSlug} (${shortSha})`);

    const { baseSha, headSha, cloneUrl, prNumber } = event.metadata;
    if (!baseSha || !headSha || !cloneUrl) {
        console.warn(`[Webhook] Skipping PR #${prNumber}: missing baseSha, headSha, or cloneUrl.`);
        return null;
    }

    return {
        jobId: randomUUID(),
        repository: {
            id: event.projectId,
            slug: event.projectSlug,
            cloneUrl,
        },
        revisions: {
            baseSha,
            headSha,
            prNumber,
        },
        timeoutMs: SCAN_TIMEOUT_MS,
    };
}

/**
 * Persists findings, marks the scan job completed, and caches the lightweight verdict summary.
 */
async function saveCompletedScanOutcome(
    repositoryId: number,
    scanJobId: string,
    outcome: PullRequestScanOutcome,
    startedAt: number,
    scanResultKey: string,
    shortSha: string
): Promise<void> {
    await saveScanFindings({
        repositoryId,
        scanJobId,
        delta: outcome.delta,
    });
    await completeScanJob({
        id: scanJobId,
        verdict: outcome.verdict,
        riskScore: outcome.score,
        durationMs: performance.now() - startedAt,
    });

    // A cache hit skips future scans, so publish it only after the database writes succeed.
    const scanSummary = {
        status: outcome.status,
        verdict: outcome.verdict,
        score: outcome.score,
    };
    await redis.set(scanResultKey, JSON.stringify(scanSummary), "EX", SCAN_RESULT_TTL_SECONDS);
    console.log(`[Cache] SAVED result for commit ${shortSha} (TTL: 7d).`);
}

async function recordFailedScanOutcome(
    recordedScanJob: ScanJobRow | null,
    error: unknown,
    startedAt: number,
    shortSha: string
): Promise<void> {
    const errorMessage = error instanceof Error ? error.message : "Unknown error";
    if (recordedScanJob) {
        try {
            await failScanJob({
                id: recordedScanJob.id,
                errorMessage,
                durationMs: performance.now() - startedAt,
            });
        } catch (databaseError) {
            console.error(`[DB] Failed to mark job ${recordedScanJob.id} as FAILED:`, databaseError);
        }
    }
    console.error(`[Pipeline] Failed for ${shortSha}: ${errorMessage}`);
}

async function releaseCommitLockSafely(commitLockKey: string, lockToken: string, shortSha: string): Promise<void> {
    try {
        const released = await releaseLock(commitLockKey, lockToken);
        if (!released) {
            console.warn(`[Lock] Expired or lost ownership for ${shortSha} before completion.`);
        }
    } catch (lockError) {
        console.warn(`[Lock] Release error for ${shortSha}:`, lockError);
    }
}

export async function handlePullRequestScan(
    event: NormalizedWebhookEvent,
    sandboxRunner: SandboxRunnerClient
): Promise<void> {
    // Stage 1: Accept and validate the incoming pull request event
    const scanJob = acceptPullRequestEvent(event);
    if (!scanJob) {
        return;
    }

    const shortSha = event.commitSha.slice(0, 7);
    const projectId = event.projectId || event.projectSlug;
    const scanResultKey = `scan:result:${projectId}:${event.commitSha}`;
    const commitLockKey = `lock:scan:${projectId}:${event.commitSha}`;

    const cachedScanSummary = await redis.get(scanResultKey);
    if (cachedScanSummary) {
        console.log(`[Cache] HIT for commit ${shortSha} — skipping duplicate scan.`);
        return;
    }

    const lockToken = await acquireLock(commitLockKey, COMMIT_LOCK_TTL_SECONDS);
    if (!lockToken) {
        console.log(`[Lock] BUSY for commit ${shortSha} — already being scanned by another worker.`);
        return;
    }

    let recordedScanJob: ScanJobRow | null = null;
    const startedAt = performance.now();

    try {
        const repository = await upsertRepository({
            githubRepoId: projectId,
            slug: event.projectSlug,
        });

        // A redelivered webhook can reach this point after its Redis lock has expired.
        // The database returns null if it already has this trigger for this repository.
        recordedScanJob = await createScanJob({
            id: scanJob.jobId,
            repositoryId: repository.id,
            triggerId: event.triggerId,
            prNumber: scanJob.revisions.prNumber,
            baseSha: scanJob.revisions.baseSha,
            headSha: scanJob.revisions.headSha,
        });
        if (!recordedScanJob) {
            console.log(`[DB] Duplicate trigger ${event.triggerId} — skipping scan.`);
            return;
        }

        // Stage 2: Compare base and head revisions inside the sandbox
        const outcome = await scanPullRequestRevisions(scanJob, sandboxRunner);

        // Stage 3: Save findings, job outcome, and Redis summary cache
        await saveCompletedScanOutcome(
            repository.id,
            recordedScanJob.id,
            outcome,
            startedAt,
            scanResultKey,
            shortSha
        );
    } catch (error) {
        await recordFailedScanOutcome(recordedScanJob, error, startedAt, shortSha);
    } finally {
        await releaseCommitLockSafely(commitLockKey, lockToken, shortSha);
    }
}
