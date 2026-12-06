import { getPool } from "./index";
import { withTransaction } from "./index";

import fs from "node:fs/promises"
import path from "node:path";

export async function runMigration(): Promise<void> {

    const client = await getPool().connect();

    try {
        //  first run the CREATE TABLE IF NOT EXISTS schema_migrations (...).
        await client.query("BEGIN");
        await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
                             version    TEXT PRIMARY KEY,
                             applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                            );`
        )
        await client.query("COMMIT");
    } catch (error) {
        await client.query("ROLLBACK");
        throw error
    } finally {
        client.release();
    }

    const { rows } =
        await withTransaction(async (client) => {
            return await client.query(`
        SELECT version FROM schema_migrations
        ORDER BY version
    `)
        });

    //  create a map for the migrations
    const applied = new Set(rows.map(r => r.version));

    const migrationDir = path.resolve(__dirname, '../migrations');

    const filesnames = await fs.readdir(migrationDir, 'utf-8');
    const sqlFiles = filesnames.filter((f) => f.endsWith(".sql")).sort();

    let appliedCount = 0;

    for (let file of sqlFiles) {
        if (!applied.has(file)) {
            const sql = await fs.readFile(path.resolve(migrationDir, file), 'utf-8');
            await withTransaction(async (client) => {
                await client.query(sql);
                await client.query(
                    "INSERT INTO schema_migrations (version) VALUES ($1)",
                    [file]
                );
            });
            appliedCount++;
            console.log(`[@thirdeye/database]: Applied migration ${file}`);
        }
    }

    if (appliedCount === 0) {
        console.log("[@thirdeye/database]: Schema up to date (0 pending migrations).");
    }

}
