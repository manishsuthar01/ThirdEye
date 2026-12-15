import { sandboxConfig } from "./config";
import { DockerSandboxRunner } from "./docker-runner";
import type { SandboxRunnerClient } from "./runner-client";

export async function initializeRunner(config = sandboxConfig()): Promise<{ runner: SandboxRunnerClient, concurrency: number }> {
    if (config.provider === "docker") return { runner: new DockerSandboxRunner(), concurrency: config.concurrency };
    const { VercelSandboxRunner, providerError } = await import("./vercel-runner");
    const { activeSnapshot } = await import("./snapshots");
    const { Snapshot } = await import("@vercel/sandbox");
    const manifest = await activeSnapshot(config);
    try {
        const snapshot = await Snapshot.get({ ...config.auth, snapshotId: manifest.snapshotId, signal: AbortSignal.timeout(15000) });
        if (snapshot.status !== "created") throw new Error("Active scanner snapshot is unavailable");
    } catch (error) { throw providerError(error); }
    return { runner: new VercelSandboxRunner(config), concurrency: config.concurrency };
}
