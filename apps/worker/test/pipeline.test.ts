import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { handlePullRequestScan } from "../src/processors/pull-request-scan.processor";
import { initializeRunner } from "../src/sandbox/runner-factory";
import { getPool, closeDatabase, runMigration } from "@thirdeye/database";
import { redis } from "../src/lib/redis";

after(async () => { redis.disconnect(); if (process.env.THIRDEYE_LIVE_TESTS === "pipeline") await closeDatabase(); });

test("pull request scan processor persists a comparison and completes its GitHub Check Run", {
    skip: process.env.THIRDEYE_LIVE_TESTS !== "pipeline",
}, async () => {
    const slug = process.env.THIRDEYE_TEST_REPO;
    const number = Number(process.env.THIRDEYE_TEST_PR);
    if (!slug || !/^[\w.-]+\/[\w.-]+$/.test(slug) || !Number.isSafeInteger(number) || number < 1 ||
        !process.env.GITHUB_TOKEN || !process.env.DATABASE_URL) throw new Error("Configure a test PR, database and GitHub Checks token");
    const headers = { Authorization: "Bearer " + process.env.GITHUB_TOKEN, "User-Agent": "ThirdEye-Sandbox-Integration" };
    async function github(endpoint: string) {
        const response = await fetch("https://api.github.com/repos/" + slug + endpoint, { headers, signal: AbortSignal.timeout(15000) });
        assert.ok(response.ok, "GitHub HTTP " + response.status);
        return response.json();
    }
    const pr = await github("/pulls/" + number);
    const { runner } = await initializeRunner();
    await runMigration();
    // Use a synthetic test identity so a previous provider's deduplication key
    // cannot short-circuit the second scan. GitHub feedback targets the test PR.
    const trigger = randomUUID();
    await handlePullRequestScan({
        provider: "github", eventType: "pull_request", projectId: "integration-" + trigger,
        projectSlug: slug, projectName: pr.base.repo.name, commitSha: pr.head.sha, triggerId: trigger,
        triggerType: "test", timestamp: new Date(), metadata: { baseSha: pr.base.sha, headSha: pr.head.sha,
            prNumber: number, cloneUrl: pr.base.repo.clone_url, action: "synchronize" },
    }, runner);
    const { rows: [row] } = await getPool().query("SELECT id, status, error_message FROM scan_jobs WHERE trigger_id=$1", [trigger]);
    assert.equal(row?.status, "COMPLETED", row?.error_message);
    const persisted = await getPool().query("SELECT 1 FROM scan_findings WHERE scan_job_id=$1 LIMIT 1", [row.id]);
    assert.equal(persisted.rowCount, 1, "use a PR fixture with findings");
    const checks = await github("/commits/" + pr.head.sha + "/check-runs?filter=all&per_page=100");
    assert.ok(checks.check_runs.some((r: { status: string, output?: { summary?: string } }) =>
        r.status === "completed" && r.output?.summary?.includes(row.id)), "matching completed Check Run missing");
});
