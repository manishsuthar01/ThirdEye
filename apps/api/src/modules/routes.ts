import { Router } from "express";
import { functionBaseUrl } from "@neon/env";
import { listRecentScanJobs, pingDatabase } from "@thirdeye/database";
import webhooksRouter from "./webhooks/webhooks.router";

const router: Router = Router();

function getNeonScansFunctionUrl(): string | null {
    try {
        return functionBaseUrl("scans");
    } catch {
        return null;
    }
}

router
    .get("/", (_req, res) => {
        res.json({
            service: "@thirdeye/api",
            status: "ok",
            neonBranch: process.env.NEON_BRANCH ?? null,
            neonScansFunctionUrl: getNeonScansFunctionUrl(),
        });
    })
    .get("/health", async (_req, res) => {
        try {
            await pingDatabase();
            res.json({
                ok: true,
                service: "@thirdeye/api",
                database: "connected",
                neonBranch: process.env.NEON_BRANCH ?? null,
                neonScansFunctionUrl: getNeonScansFunctionUrl(),
            });
        } catch (error) {
            res.status(503).json({
                ok: false,
                service: "@thirdeye/api",
                database: "error",
                error: error instanceof Error ? error.message : "Database check failed",
            });
        }
    })
    .get("/scans", async (req, res) => {
        try {
            const rawLimit = Number(req.query.limit ?? 20);
            const limit = Number.isFinite(rawLimit) ? rawLimit : 20;
            const scans = await listRecentScanJobs(limit);
            res.json({
                ok: true,
                neonBranch: process.env.NEON_BRANCH ?? null,
                count: scans.length,
                scans,
            });
        } catch (error) {
            res.status(500).json({
                ok: false,
                error: error instanceof Error ? error.message : "Failed to fetch scans",
            });
        }
    })
    .use("/webhooks", webhooksRouter)
    .use((req, res) => {
        console.log(req.method, req.url, req.body);
        res.status(404).json({ error: "Not Found" });
    });

export default router
