import { pingDatabase, runMigration } from "@thirdeye/database";
import type { NormalizedWebhookEvent } from "@thirdeye/types";
import { queueManager } from "./lib/queue";
import { redis } from "./lib/redis";
import { handlePullRequestScan } from "./processors/pull-request-scan.processor";
import { sandboxConfig } from "./sandbox/config";
import { initializeRunner } from "./sandbox/runner-factory";

async function startPullRequestScanWorker() {
  const config = sandboxConfig();
  await pingDatabase();
  await runMigration();

  await redis.connect();
  const pong = await redis.ping();
  console.log(`[Pull Request Scan Worker] Redis ping: ${pong}`);

  const { runner, concurrency } = await initializeRunner(config);
  await queueManager.start();
  await queueManager.createConsumer<NormalizedWebhookEvent>(
    "deployments_queue",
    "deployment.#",
    (event) => handlePullRequestScan(event, runner),
    concurrency
  );
  console.log(`[Pull Request Scan Worker] Listening for events with concurrency ${concurrency}`);
}

startPullRequestScanWorker().catch((error) => {
  console.error("[Pull Request Scan Worker] Failed to start:", error);
  process.exit(1);
});
