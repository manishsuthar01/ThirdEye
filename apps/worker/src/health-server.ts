import http from "node:http";
import "./worker";

/**
 * Lightweight HTTP entrypoint for PaaS hosts (such as Render Free Web Services)
 * that require binding $PORT. Kept separate from worker.ts so local worker runs
 * remain pure queue consumers, and /health stays DB-free so keep-alive pings
 * do not keep Neon compute awake.
 */
const port = Number(process.env.PORT || process.env.WORKER_HEALTH_PORT) || 4001;
const host = process.env.HOST || "0.0.0.0";

const server = http.createServer((req, res) => {
  if (req.method === "GET" && (req.url === "/health" || req.url === "/")) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        ok: true,
        service: "@thirdeye/pull-request-scan-worker",
        uptimeSeconds: Math.round(process.uptime()),
      })
    );
    return;
  }

  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "Not Found" }));
});

server.listen(port, host, () => {
  console.log(`[Worker Health] HTTP server listening on http://${host}:${port}/health`);
});
