import { Pool, PoolClient } from "pg";

let pool: Pool | null = null;

function createPool(connectionString: string, max: number, label: string): Pool {
    const nextPool = new Pool({
        connectionString,
        max,
        idleTimeoutMillis: 30000,
        // Allow enough headroom for serverless Postgres cold starts and TLS channel binding.
        connectionTimeoutMillis: 15000,
    });

    nextPool.on("connect", () => {
        console.log(`[@thirdeye/database]: ${label} connected!`);
    });
    nextPool.on("error", (err) => {
        console.error(`[@thirdeye/database]: ${label} connection error:`, err);
    });

    return nextPool;
}

export function getPool(connectionString?: string): Pool {
    if (pool) return pool;

    const url = connectionString ?? process.env.DATABASE_URL;
    if (!url) {
        throw new Error("[@thirdeye/database]: Missing DATABASE_URL");
    }

    pool = createPool(url, 10, "Database");
    return pool;
}

/**
 * Creates a direct connection pool using DATABASE_URL_UNPOOLED (falling back to DATABASE_URL)
 * for DDL migrations or session-scoped work that should bypass PgBouncer pooling.
 */
export function createDirectPool(connectionString?: string): Pool {
    const url =
        connectionString ??
        process.env.DATABASE_URL_UNPOOLED ??
        process.env.DATABASE_URL;
    if (!url) {
        throw new Error("[@thirdeye/database]: Missing DATABASE_URL_UNPOOLED or DATABASE_URL");
    }

    return createPool(url, 2, "Database (direct)");
}

export async function withPoolTransaction<T>(
    targetPool: Pool,
    fn: (client: PoolClient) => Promise<T>
): Promise<T> {
    const client = await targetPool.connect();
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

export async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    return withPoolTransaction(getPool(), fn);
}

export async function pingDatabase(): Promise<void> {
    await getPool().query("SELECT 1");
}

export async function closeDatabase(): Promise<void> {
    if (!pool) return;
    await pool.end();
    pool = null;
}
