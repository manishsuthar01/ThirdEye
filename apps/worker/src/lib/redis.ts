// import dotenv from "dotenv"
// dotenv.config();

import Redis from "ioredis"
const REDIS_URL = process.env.REDIS_URL || "redis://localhost:6379"
import { randomUUID } from "node:crypto"; // it uses a lib uv thread 

export const redis = new Redis(REDIS_URL, {
    maxRetriesPerRequest: 3,
    retryStrategy(times) {
        const delay = Math.min(times * 50, 2000);
        return delay;
    },
    lazyConnect: true,
})

// lua script 
const RELEASE_LOCK_LUA = `
if redis.call("get",KEYS[1]) == ARGV[1] then --
      return redis.call("del",KEYS[1])
else 
    return 0
end
`;

export async function acquireLock(key: string, ttlSecond: number): Promise<string | null> {

    const token = randomUUID();
    const result = await redis.set(key, token, "EX", ttlSecond, "NX");

    return result === "OK" ? token : null;
}

export async function releaseLock(key: string, token: string): Promise<boolean> {

    const result = await redis.eval(RELEASE_LOCK_LUA, 1, key, token);
    return result === 1;

}


redis.on("connect", () => {
    console.log("[Redis] Connected successfully to redis server.")
})
redis.on("error", (err) => {
    console.error("[Redis] Connection error:", err.message);
}); 