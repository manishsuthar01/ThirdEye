import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { redis, acquireLock, releaseLock } from "../src/lib/redis";
import { registryKeys, publishSnapshot, activeSnapshot } from "../src/sandbox/snapshots";

test("Redis publication fences overlapping writers and defers retirement", { skip: process.env.THIRDEYE_TEST_REDIS !== "1" }, async t => {
    const cfg = { provider: "vercel" as const, concurrency: 1, vcpus: 2, timeoutMs: 300000,
        auth: { teamId: "test", projectId: randomUUID(), token: "unused", fetch } };
    const keys = registryKeys(cfg);
    t.after(async () => { try { await redis.del(keys.active, keys.retired, keys.lock); } finally { redis.disconnect(); } });
    await assert.rejects(activeSnapshot(cfg), /No active/);
    const a = await acquireLock(keys.lock, 60);
    assert.ok(a);
    assert.equal(await acquireLock(keys.lock, 60), null);
    const snapshot = { snapshotId: "old", updatedAt: new Date().toISOString(), nextUpdate: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 86400000).toISOString(), dbSha256: "0".repeat(64), rulesSha256: "0".repeat(64),
        sizeBytes: 1, opengrepVersion: "fixture", trivyVersion: "fixture" };
    await publishSnapshot(cfg, a, snapshot);
    await releaseLock(keys.lock, a);
    const b = await acquireLock(keys.lock, 60);
    assert.ok(b);
    await assert.rejects(publishSnapshot(cfg, a, { ...snapshot, snapshotId: "stale-writer" }), /lease/);
    assert.deepEqual(await activeSnapshot(cfg), snapshot);
    await publishSnapshot(cfg, b, { ...snapshot, snapshotId: "new" });
    assert.equal((await activeSnapshot(cfg)).snapshotId, "new");
    assert.deepEqual(await redis.zrangebyscore(keys.retired, "-inf", Date.now()), []);
    assert.deepEqual(await redis.zrange(keys.retired, 0, -1), ["old"]);
});
