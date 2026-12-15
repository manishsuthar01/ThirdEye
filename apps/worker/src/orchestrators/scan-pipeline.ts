import { buildGitHubCheckPayload, calculateSecurityDelta, evaluateDeploymentGate } from "@thirdeye/analysis";
import type { ScanJob, ScanResult, SecurityDelta } from "@thirdeye/types";
import { createJobWorkspace, type EphemeralWorkspace } from "../sandbox/job-manager";
import type { SandboxRunnerClient } from "../sandbox/runner-client";
import { GitHubChecksClient } from "../services/github-checks.client";

const githubChecks = new GitHubChecksClient();

export interface PullRequestScanOutcome {
    status: "SUCCESS";
    verdict: "PASS" | "WARN" | "BLOCK";
    score: number;
    delta: SecurityDelta;
}

function parseRepositorySlug(slug: string): { owner?: string; repo?: string } {
    const [owner, repo] = slug.split("/");
    return { owner, repo };
}

async function publishFailureStatus(
    owner: string,
    repo: string,
    job: ScanJob,
    checkRunId: number | null
): Promise<void> {
    await githubChecks.completeCheckRun(owner, repo, job.revisions.headSha, job.revisions.prNumber, checkRunId, {
        name: "ThirdEye / Security Delta Gate",
        head_sha: job.revisions.headSha,
        status: "completed",
        conclusion: "failure",
        completed_at: new Date().toISOString(),
        output: {
            title: "ThirdEye could not complete the security comparison",
            summary: `The scan failed before ThirdEye could publish a security verdict. Job ID: ${job.jobId}`,
            annotations: [],
        },
    });
}

export async function scanPullRequestRevisions(
    job: ScanJob,
    sandboxRunner: SandboxRunnerClient
): Promise<PullRequestScanOutcome> {
    const { owner, repo } = parseRepositorySlug(job.repository.slug);
    const hasGitHubTarget = Boolean(owner && repo && job.revisions.headSha);
    let checkRunId: number | null = null;

    const shortJobId = job.jobId.slice(0, 8);
    const shortHeadSha = job.revisions.headSha.slice(0, 7);

    console.log(`[Pipeline] Starting scan for ${job.repository.slug} (${shortHeadSha}) [Job: ${shortJobId}]`);

    if (hasGitHubTarget && owner && repo) {
        checkRunId = await githubChecks.createCheckRun(owner, repo, job.revisions.headSha);
    }

    let workspace: EphemeralWorkspace | undefined;
    try {
        workspace = await createJobWorkspace(job);
        await sandboxRunner.fetchSources(job, workspace);

        const scanResult: ScanResult = await sandboxRunner.runScanners(job, workspace);
        if (!scanResult || scanResult.status !== "SUCCESS" || scanResult.errors?.length) {
            throw new Error(`Incomplete scanner results for job ${job.jobId}`);
        }

        console.log(
            `[Pipeline] Scanned ${shortHeadSha} — Head: ${scanResult.headFindings.length}, Base: ${scanResult.baseFindings.length}`
        );

        const delta: SecurityDelta = calculateSecurityDelta(scanResult.baseFindings, scanResult.headFindings);
        const gate = evaluateDeploymentGate(delta);

        console.log(
            `[Verdict] Gate: ${gate.verdict.toUpperCase()} (Score: ${gate.score} | New: ${delta.new.length}, Resolved: ${delta.resolved.length}, Debt: ${delta.persistent.length})`
        );
        if (gate.reasons.length > 0) {
            gate.reasons.forEach((reason) => console.log(`  - ${reason}`));
        }

        if (hasGitHubTarget && owner && repo) {
            const checkPayload = buildGitHubCheckPayload(job.revisions.headSha, delta, gate, job.jobId);
            await githubChecks.completeCheckRun(
                owner,
                repo,
                job.revisions.headSha,
                job.revisions.prNumber,
                checkRunId,
                checkPayload
            );
        }

        return { status: "SUCCESS", verdict: gate.verdict, score: gate.score, delta };
    } catch (error) {
        if (hasGitHubTarget && owner && repo) {
            await publishFailureStatus(owner, repo, job, checkRunId);
        }
        throw error;
    } finally {
        await workspace?.cleanup();
    }
}
