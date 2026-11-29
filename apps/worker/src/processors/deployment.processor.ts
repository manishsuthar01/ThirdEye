import type { NormalizedWebhookEvent } from "../types/webHookEvent";
import type { ConsumeMessage } from "@thirdeye/queue";
import { createJobWorkspace } from "../sandbox/job-manager";
import { ScanJob } from "@thirdeye/types";
import { randomBytes, randomUUID, verify } from "crypto";
import { executeScanPipeline } from "../orchestrators/scan-pipeline";

import { redis, acquireLock, releaseLock } from "../lib/redis";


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

    try {
        const result = await executeScanPipeline(job);
        if (result?.status === "SUCCESS") {
            await redis.set(cacheKey, JSON.stringify(result), "EX", 604800);
            console.log(`[Cache] SAVED result for commit ${shortSha} (TTL: 7d).`);
        }
    } catch (error: any) {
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
