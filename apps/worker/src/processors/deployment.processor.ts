import type { NormalizedWebhookEvent } from "../types/webHookEvent";
import type { ConsumeMessage } from "@thirdeye/queue";
import { createJobWorkspace } from "../sandbox/job-manager";
import { ScanJob } from "@thirdeye/types";
import { randomBytes, randomUUID, verify } from "crypto";
import { executeScanPipeline } from "../orchestrators/scan-pipeline";

import { redis } from "../lib/redis";
export default async function processDeploymentEvent(
    event: NormalizedWebhookEvent,
    rawmsg?: ConsumeMessage
): Promise<void> {
    if (!event.commitSha) {
        console.warn(`[Webhook] Skipping ${event.triggerId}: No commit SHA found.`);
        return;
    }

    const shortSha = event.commitSha.slice(0, 7);
    const projectId = event.projectId || event.projectSlug;

    const cacheKey = `scan:result:${projectId}:${event.commitSha}`;
    const lockKey = `lock:scan:${projectId}:${event.commitSha}`;

    const cacheResult = await redis.get(cacheKey);
    if (cacheResult) {
        console.log(`[Cache] HIT for commit ${shortSha} — skipping duplicate scan.`);
        return;
    }

    // Distributed lock
    const acquireLock = await redis.set(lockKey, "in_progress", "EX", 150, "NX");
    if (!acquireLock) {
        console.log(`[Lock] BUSY for commit ${shortSha} — already being scanned by another worker.`);
        return;
    }

    if (event.eventType === "pull_request") {
        console.log(`[Webhook] PR #${event.metadata.prNumber} [${event.metadata.action}] on ${event.projectSlug} (${shortSha})`);

        const { baseSha, headSha, cloneUrl, prNumber } = event.metadata;
        if (!baseSha || !headSha || !cloneUrl) {
            console.warn(`[Webhook] Skipping PR #${prNumber}: missing baseSha, headSha, or cloneUrl`);
            await redis.del(lockKey);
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
            const result: any = await executeScanPipeline(job);
            await redis.set(cacheKey, JSON.stringify(result || { status: "success" }), "EX", 604800);
            console.log(`[Cache] SAVED result for commit ${shortSha} (TTL: 7d).`);
        } catch (error: any) {
            console.error(`[Pipeline] Job failed for commit ${shortSha}: ${error.message}`);
            return;
        } finally {
            await redis.del(lockKey);
        }
    }

    if (event.eventType === "push") {
        console.log(`[Webhook] Push event on ${event.projectSlug} (${shortSha})`);
        return;
    }
}
