import { validateFreshness } from "@thirdeye/types";
import type { CloudConfig } from "./config";
import { redis } from "../lib/redis";

export interface Manifest {
    snapshotId: string;
    updatedAt: string;
    nextUpdate: string;
    expiresAt: string;
    dbSha256: string;
    rulesSha256: string;
    sizeBytes: number;
    opengrepVersion: string;
    trivyVersion: string;
}
export { MAX_DB_AGE, validateFreshness } from "@thirdeye/types";
export function registryKeys(cfg: CloudConfig) {
    const prefix = `thirdeye:sandbox:{${cfg.auth.teamId}:${cfg.auth.projectId}}`;
    return { active: prefix + ":active", retired: prefix + ":retired", lock: prefix + ":refresh" };
}
export async function activeSnapshot(cfg: CloudConfig, requireFresh = true): Promise<Manifest> {
    const json = await redis.get(registryKeys(cfg).active);
    if (!json) throw new Error("No active scanner snapshot. Run pnpm sandbox:prepare");
    const manifest: Manifest = JSON.parse(json);
    if (!manifest.snapshotId || ![manifest.dbSha256, manifest.rulesSha256].every(d => /^[a-f0-9]{64}$/.test(d))) throw new Error("Invalid snapshot manifest");
    if (requireFresh) {
        validateFreshness(manifest.updatedAt);
        if (!(Date.parse(manifest.expiresAt) > Date.now() + cfg.timeoutMs)) throw new Error("Scanner snapshot expires before scan deadline");
    }
    return manifest;
}

// A scanner holds one manifest for a bounded base/head pair. The retirement delay
// exceeds the maximum 45-minute comparison, including any VM created from the old ID.
const publish = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
local old = redis.call('GET', KEYS[2])
if old then redis.call('ZADD', KEYS[3], ARGV[3], cjson.decode(old).snapshotId) end
redis.call('SET', KEYS[2], ARGV[2])
return 1`;

export async function publishSnapshot(cfg: CloudConfig, lease: string, candidate: Manifest) {
    const keys = registryKeys(cfg);
    const committed = await redis.eval(publish, 3, keys.lock, keys.active, keys.retired,
        lease, JSON.stringify(candidate), Date.now() + 3600000);
    if (committed !== 1) throw new Error("Refresh lease expired before publication");
}
