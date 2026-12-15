// SDK 5.3.1 retries short 429s inline. Apply a minimum local cooldown so its
// Retry-After handling returns the rate limit to the caller on the first attempt.
export const sandboxFetch: typeof fetch = async (input, init) => {
    const response = await fetch(input, init);
    if (response.status !== 429 || Number(response.headers.get("Retry-After")) > 20) return response;
    const headers = new Headers(response.headers);
    headers.set("Retry-After", "60");
    return new Response(response.body, { status: 429, statusText: response.statusText, headers });
};

function integer(env: NodeJS.ProcessEnv, key: string, fallback: number, max: number) {
    const raw = env[key] ?? String(fallback);
    const n = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < 1 || n > max) {
        throw new Error(`${key} must be an integer in [1, ${max}]`);
    }
    return n;
}

export function sandboxConfig(env = process.env) {
    const provider = env.SANDBOX_PROVIDER ?? (env.NODE_ENV === "production" ? undefined : "docker");
    if (provider !== "docker" && provider !== "vercel") throw new Error("Set SANDBOX_PROVIDER to docker or vercel");
    if (env.SANDBOX_MOCK_MODE === "true") throw new Error("Sandbox mock mode cannot process scan jobs");
    const concurrency = integer(env, "WORKER_CONCURRENCY", provider === "docker" ? 5 : 1, provider === "docker" ? 65535 : 9);
    if (provider === "docker") return { provider, concurrency } as const;
    const teamId = env.VERCEL_TEAM_ID;
    const projectId = env.VERCEL_PROJECT_ID;
    if (!teamId || !projectId || !/^[\w-]+$/.test(teamId) || !/^[\w-]+$/.test(projectId)) {
        throw new Error("Set VERCEL_TEAM_ID and VERCEL_PROJECT_ID for the dedicated project");
    }
    const token = env.VERCEL_TOKEN || env.VERCEL_OIDC_TOKEN;
    if (!token?.trim()) throw new Error("Missing Vercel authentication");
    if (!env.VERCEL_TOKEN) {
        const claims = JSON.parse(Buffer.from(token.split(".")[1] || "", "base64url").toString());
        if (claims.owner_id !== teamId || claims.project_id !== projectId) throw new Error("Vercel OIDC project mismatch");
    }
    return { provider, concurrency, auth: { token, teamId, projectId, fetch: sandboxFetch },
        vcpus: integer(env, "VERCEL_SANDBOX_VCPUS", 2, 2),
        timeoutMs: integer(env, "SANDBOX_TIMEOUT_MS", 300000, 45 * 60000),
    } as const;
}

export type CloudConfig = Extract<ReturnType<typeof sandboxConfig>, { provider: "vercel" }>;
