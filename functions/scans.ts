import { Pool } from "pg";
import { parseEnv } from "@neon/env";
import config from "../neon";

const { postgres } = parseEnv(config, ["DATABASE_URL"]);

// Module-scope pool is reused across requests on the same Neon Function isolate.
const pool = new Pool({
  connectionString: postgres.databaseUrl,
  max: 5,
});

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...CORS_HEADERS,
    },
  });
}

export default {
  async fetch(request: Request): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (request.method !== "GET") {
      return jsonResponse({ error: "Method Not Allowed" }, 405);
    }

    const url = new URL(request.url);

    try {
      if (url.pathname === "/" || url.pathname === "/health") {
        const { rows } = await pool.query<{
          db_time: Date;
          database_name: string;
        }>("SELECT NOW() AS db_time, current_database() AS database_name");

        return jsonResponse({
          ok: true,
          service: "thirdeye-scans-function",
          branch: process.env.NEON_BRANCH ?? null,
          database: rows[0]?.database_name ?? null,
          dbTime: rows[0]?.db_time ?? null,
        });
      }

      if (url.pathname === "/scans") {
        const limitParam = Number(url.searchParams.get("limit") ?? "20");
        const limit = Number.isFinite(limitParam)
          ? Math.max(1, Math.min(50, Math.floor(limitParam)))
          : 20;

        const { rows } = await pool.query(
          `
            SELECT
              sj.id,
              r.slug AS repository_slug,
              sj.pr_number,
              sj.status,
              sj.verdict,
              sj.risk_score,
              sj.duration_ms,
              sj.head_sha,
              COUNT(sf.finding_id)::int AS findings_count,
              sj.created_at,
              sj.completed_at
            FROM scan_jobs sj
            JOIN repositories r ON r.id = sj.repository_id
            LEFT JOIN scan_findings sf ON sf.scan_job_id = sj.id
            GROUP BY sj.id, r.slug
            ORDER BY sj.created_at DESC
            LIMIT $1;
          `,
          [limit]
        );

        return jsonResponse({
          ok: true,
          branch: process.env.NEON_BRANCH ?? null,
          count: rows.length,
          scans: rows,
        });
      }

      return jsonResponse({ error: "Not Found" }, 404);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Unknown database error";
      return jsonResponse({ ok: false, error: message }, 500);
    }
  },
};
