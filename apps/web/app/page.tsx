import { functionBaseUrl } from "@neon/env";

export const dynamic = "force-dynamic";

interface ScanSummary {
  id: string;
  repository_slug: string;
  pr_number: number | null;
  status: string;
  verdict: string | null;
  risk_score: number | null;
  head_sha: string;
  findings_count: number;
  created_at: string;
}

interface NeonStatus {
  functionUrl: string | null;
  branch: string | null;
  healthy: boolean;
  database: string | null;
  scans: ScanSummary[];
  error: string | null;
}

async function fetchNeonStatus(): Promise<NeonStatus> {
  let baseUrl: string | null = null;
  try {
    baseUrl = functionBaseUrl("scans");
  } catch {
    return {
      functionUrl: null,
      branch: process.env.NEON_BRANCH ?? null,
      healthy: false,
      database: null,
      scans: [],
      error: "Neon Functions environment variables are not configured.",
    };
  }

  try {
    const [healthRes, scansRes] = await Promise.all([
      fetch(`${baseUrl}/health`, { cache: "no-store" }),
      fetch(`${baseUrl}/scans?limit=10`, { cache: "no-store" }),
    ]);

    if (!healthRes.ok || !scansRes.ok) {
      return {
        functionUrl: baseUrl,
        branch: process.env.NEON_BRANCH ?? null,
        healthy: false,
        database: null,
        scans: [],
        error: `Neon Function returned status ${healthRes.status}/${scansRes.status}`,
      };
    }

    const health = (await healthRes.json()) as {
      ok?: boolean;
      branch?: string | null;
      database?: string | null;
    };
    const scansPayload = (await scansRes.json()) as { scans?: ScanSummary[] };

    return {
      functionUrl: baseUrl,
      branch: health.branch ?? process.env.NEON_BRANCH ?? null,
      healthy: Boolean(health.ok),
      database: health.database ?? null,
      scans: scansPayload.scans ?? [],
      error: null,
    };
  } catch (error) {
    return {
      functionUrl: baseUrl,
      branch: process.env.NEON_BRANCH ?? null,
      healthy: false,
      database: null,
      scans: [],
      error: error instanceof Error ? error.message : "Failed to reach Neon Function",
    };
  }
}

export default async function Home() {
  const status = await fetchNeonStatus();

  return (
    <div className="flex flex-col flex-1 items-center justify-center font-sans dark:bg-black bg-zinc-50">
      <main className="flex flex-1 w-full max-w-3xl flex-col items-center justify-center py-20 px-8 gap-8">
        <div className="text-center">
          <h1 className="text-4xl font-bold tracking-tight text-black dark:text-zinc-50">
            ThirdEye
          </h1>
          <p className="mt-4 text-lg text-zinc-600 dark:text-zinc-400 text-center max-w-md">
            AI-powered code review and commit analysis dashboard.
          </p>
        </div>

        <section className="w-full rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950 p-6">
          <div className="flex items-center justify-between gap-4">
            <h2 className="text-sm font-semibold uppercase tracking-wider text-zinc-500">
              Neon Backend Status
            </h2>
            <span className="text-sm font-medium text-zinc-900 dark:text-zinc-100">
              {status.healthy ? "Connected" : "Unavailable"}
            </span>
          </div>
          <dl className="mt-4 grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm text-zinc-600 dark:text-zinc-400">
            <div>
              <dt className="font-medium text-zinc-900 dark:text-zinc-200">Branch</dt>
              <dd>{status.branch ?? "unknown"}</dd>
            </div>
            <div>
              <dt className="font-medium text-zinc-900 dark:text-zinc-200">Database</dt>
              <dd>{status.database ?? "unknown"}</dd>
            </div>
            <div className="sm:col-span-2">
              <dt className="font-medium text-zinc-900 dark:text-zinc-200">Scans Function</dt>
              <dd className="break-all">{status.functionUrl ?? "not configured"}</dd>
            </div>
          </dl>
          {status.error ? (
            <p className="mt-4 text-sm text-red-600 dark:text-red-400">{status.error}</p>
          ) : status.scans.length === 0 ? (
            <p className="mt-4 text-sm text-zinc-500">No scan jobs recorded yet on this branch.</p>
          ) : (
            <ul className="mt-4 divide-y divide-zinc-200 dark:divide-zinc-800 text-sm">
              {status.scans.map((scan) => (
                <li key={scan.id} className="py-2 flex items-center justify-between gap-4">
                  <span className="font-medium text-zinc-900 dark:text-zinc-100">
                    {scan.repository_slug} {scan.pr_number ? `PR #${scan.pr_number}` : ""}
                  </span>
                  <span className="text-zinc-500">
                    {scan.status} {scan.verdict ? `· ${scan.verdict}` : ""} ({scan.findings_count} findings)
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </main>
    </div>
  );
}
