/**
 * @thirdeye/database
 *
 * PostgreSQL schema definitions, migrations,
 * database client initialization, and query functions.
 *
 * This package is shared across the API, worker, and web apps.
 */

import { Pool, PoolClient } from "pg";

let pool: Pool | null = null;

export function getPool(connectionString?: string): Pool {
    if (pool) return pool;

    const url = connectionString ?? process.env.DATABASE_URL;
    if (!url) {
        throw new Error("[@thirdeye/database]: Missing DATABASE_URL");
    }

    pool = new Pool({
        connectionString: url,
        max: 10,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 5000,
    });

    pool.on("connect", () => {
        console.log("[@thirdeye/database]: Database connected!");
    });
    pool.on("error", (err) => {
        console.error("[@thirdeye/database]: Database connection error:", err);
    });

    return pool;
}

export async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await getPool().connect();
    try {
        await client.query("BEGIN");
        const result = await fn(client);
        await client.query("COMMIT");
        return result;
    } catch (err) {
        await client.query("ROLLBACK");
        throw err;
    } finally {
        client.release();
    }
}

export async function pingDatabase(): Promise<void> {
    await getPool().query("SELECT 1");
}

export async function closeDatabase(): Promise<void> {
    if (!pool) return;
    await pool.end();
    pool = null;
}

export { runMigration } from "./migrate";


export { upsertRepository } from "./queries/repositories";
export type { RepositoryRow, UpsertRepositoryInput } from "./queries/repositories";