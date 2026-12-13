import { ScanJob, ScanResult, SecurityDelta } from "@thirdeye/types";
import { createJobWorkspace, type EphemeralWorkspace } from "../sandbox/job-manager";
import { DockerSandboxRunner } from "../sandbox/runner-client";
import { calculateSecurityDelta, evaluateDeploymentGate, buildGitHubCheckPayload } from "@thirdeye/analysis";
import { GitHubChecksClient } from "../services/github-checks.client";

const runnerClient = new DockerSandboxRunner();
const checksClient = new GitHubChecksClient();

export interface PipelineOutcome {
    status: "SUCCESS";
    verdict: "PASS" | "WARN" | "BLOCK";
    score: number;
    delta: SecurityDelta;
}

export async function executeScanPipeline(job: ScanJob): Promise<PipelineOutcome> {
    const [owner, repo] = job.repository.slug.split("/");
    let checkRunId: number | null = null;

    const shortJobId = job.jobId.slice(0, 8);
    const shortSha = job.revisions.headSha.slice(0, 7);

    console.log(`[Pipeline] Starting scan for ${job.repository.slug} (${shortSha}) [Job: ${shortJobId}]`);

    if (owner && repo && job.revisions.headSha) {
        checkRunId = await checksClient.createCheckRun(owner, repo, job.revisions.headSha);
    }

    let workspace: EphemeralWorkspace | undefined;
    try {
        workspace = await createJobWorkspace(job);
        await runnerClient.fetchSources(job, workspace);

        const scanResult: ScanResult = await runnerClient.runScanners(job, workspace);
        if (!scanResult || scanResult.status !== "SUCCESS" || scanResult.errors?.length) {
            throw new Error("Incomplete scanner results for job " + job.jobId);
        }

        console.log(`[Pipeline] Scanned ${shortSha} — Head: ${scanResult.headFindings.length}, Base: ${scanResult.baseFindings.length}`);

        const delta: SecurityDelta = calculateSecurityDelta(scanResult.baseFindings, scanResult.headFindings);
        const gate = evaluateDeploymentGate(delta);

        console.log(`[Verdict] Gate: ${gate.verdict.toUpperCase()} (Score: ${gate.score} | New: ${delta.new.length}, Resolved: ${delta.resolved.length}, Debt: ${delta.persistent.length})`);
        if (gate.reasons.length > 0) {
            gate.reasons.forEach((reason) => console.log(`  - ${reason}`));
        }

        if (owner && repo && job.revisions.headSha) {
            const checkPayload = buildGitHubCheckPayload(
                job.revisions.headSha,
                delta,
                gate,
                job.jobId
            );
            await checksClient.completeCheckRun(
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
        if (owner && repo && job.revisions.headSha) {
            await checksClient.completeCheckRun(owner, repo, job.revisions.headSha,
                job.revisions.prNumber, checkRunId, {
                    name: "ThirdEye / Security Delta Gate",
                    head_sha: job.revisions.headSha,
                    status: "completed",
                    conclusion: "failure",
                    completed_at: new Date().toISOString(),
                    output: {
                        title: "ThirdEye could not complete the security comparison",
                        summary: "The scan failed before ThirdEye could publish a security verdict. Job ID: " + job.jobId,
                        annotations: [],
                    },
                });
        }
        throw error;
    } finally {
        await workspace?.cleanup();
    }
}
