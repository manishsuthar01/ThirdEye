import type { NormalizedWebhookEvent } from "../types/webHookEvent";
import type { ConsumeMessage } from "@thirdeye/queue";
import { createJobWorkspace } from "../sandbox/job-manager";
import { ScanJob } from "@thirdeye/types";
import { randomBytes, randomUUID, verify } from "crypto";
import { executeScanPipeline } from "../orchestrators/scan-pipeline";

import { redis, acquireLock, releaseLock } from "../lib/redis";
import { upsertRepository, createScanJob, completeScanJob, failScanJob, saveScanFindings } from "@thirdeye/database";


export default async function processDeploymentEvent(
    event: NormalizedWebhookEvent,
    rawmsg?: ConsumeMessage
): Promise<void> {
    if (!event.commitSha) {
        console.warn(`[Webhook] Skipping ${event.triggerId}: No commit SHA found.`);
        return;
    }

    const shortSha = event.commitSha.slice(0, 7);

    if (event.eventType === "push") {
        console.log(`[Webhook] Push event on ${event.projectSlug} (${shortSha})`);
        return;
    }

    if (event.eventType !== "pull_request") {
        return;
    }

    console.log(`[Webhook] PR #${event.metadata.prNumber} [${event.metadata.action}] on ${event.projectSlug} (${shortSha})`);

    const { baseSha, headSha, cloneUrl, prNumber } = event.metadata;
    if (!baseSha || !headSha || !cloneUrl) {
        console.warn(`[Webhook] Skipping PR #${prNumber}: missing baseSha, headSha, or cloneUrl.`);
        return;
    }

    const projectId = event.projectId || event.projectSlug;
    const cacheKey = `scan:result:${projectId}:${event.commitSha}`;
    const lockKey = `lock:scan:${projectId}:${event.commitSha}`;
    const cacheResult = await redis.get(cacheKey);

    if (cacheResult) {
        console.log(`[Cache] HIT for commit ${shortSha} — skipping duplicate scan.`);
        return;
    }

    const lockToken = await acquireLock(lockKey, 150);

    if (!lockToken) {
        console.log(`[Lock] BUSY for commit ${shortSha} — already being scanned by another worker.`);
        return;
    }
    const job: ScanJob = {
        jobId: randomUUID(),
        repository: {
            id: event.projectId,
            slug: event.projectSlug,
            cloneUrl
        },
        revisions: {
            baseSha,
            headSha,
            prNumber
        },
        timeoutMs: 20 * 60 * 1000,
    };
    let scanJobCreated = false;
    const startedAt = performance.now();

    try {
        const repo = await upsertRepository({
            githubRepoId: projectId,
            slug: event.projectSlug
        });

        const createJob = await createScanJob({
            id: job.jobId,
            repositoryId: repo.id,
            triggerId: event.triggerId,
            prNumber,
            baseSha,
            headSha,
        })
        if (!createJob) {
            console.log(`[DB] Duplicate trigger ${event.triggerId} — skipping scan.`);
            return;
        }
        scanJobCreated = true;

        const result = await executeScanPipeline(job);
        if (result?.status === "SUCCESS") {
            await saveScanFindings({
                repositoryId: repo.id,
                scanJobId: job.jobId,
                delta: result.delta,
            });

            await completeScanJob({
                id: job.jobId,
                verdict: result.verdict,
                riskScore: result.score,
                durationMs: performance.now() - startedAt,
            });
            const cachePayload = {
                status: result.status,
                verdict: result.verdict,
                score: result.score,
            };
            await redis.set(cacheKey, JSON.stringify(cachePayload), "EX", 604800);
            console.log(`[Cache] SAVED result for commit ${shortSha} (TTL: 7d).`);
        }
    } catch (error: any) {
        if (scanJobCreated) {
            try {
                await failScanJob({
                    id: job.jobId,
                    errorMessage: error?.message || "Unknown error",
                    durationMs: performance.now() - startedAt,
                });
            } catch (dbErr: any) {
                console.error(`[DB] Failed to mark job ${job.jobId} as FAILED:`, dbErr?.message);
            }
        }
        console.error(`[Pipeline] Failed for ${shortSha}: ${error?.message || "Unknown error"}`);
    } finally {
        try {
            const released = await releaseLock(lockKey, lockToken);
            if (!released) {
                console.warn(`[Lock] Expired or lost ownership for ${shortSha} before completion.`);
            }
        } catch (lockErr: any) {
            console.warn(`[Lock] Release error for ${shortSha}: ${lockErr?.message || "Unknown error"}`);
        }
    }
}
