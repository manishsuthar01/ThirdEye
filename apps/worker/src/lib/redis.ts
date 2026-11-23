// import dotenv from "dotenv"
// dotenv.config();

import Redis from "ioredis"
const REDIS_URL = process.env.REDIS_URL || "redis://localhost:6379"

export const redis = new Redis(REDIS_URL, {
    maxRetriesPerRequest: 3,
    retryStrategy(times) {
        const delay = Math.min(times * 50, 2000);
        return delay;
    },
    lazyConnect: true,
})

redis.on("connect", () => {
    console.log("[Redis] Connected successfully to redis server.")
})
redis.on("error", (err) => {
    console.error("[Redis] Connection error:", err.message);
});