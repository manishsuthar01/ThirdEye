import { ScanJob, ScanResult, SecurityDelta } from "@thirdeye/types";
import { createJobWorkspace } from "../sandbox/job-manager";
import { DockerSandboxRunner } from "../sandbox/runner-client";
import { calculateSecurityDelta, evaluateDeploymentGate, buildGitHubCheckPayload } from "@thirdeye/analysis";
import { GitHubChecksClient } from "../services/github-checks.client";

const runnerClient = new DockerSandboxRunner();
const checksClient = new GitHubChecksClient();

export async function executeScanPipeline(job: ScanJob): Promise<void> {
    const [owner, repo] = job.repository.slug.split("/");
    let checkRunId: number | null = null;

    try {
        const shortJobId = job.jobId.slice(0, 8);
        const shortSha = job.revisions.headSha.slice(0, 7);

        console.log(`[Pipeline] Starting scan for ${job.repository.slug} (${shortSha}) [Job: ${shortJobId}]`);

        // Step 0: Create initial in_progress Check Run on GitHub
        if (owner && repo && job.revisions.headSha) {
            checkRunId = await checksClient.createCheckRun(owner, repo, job.revisions.headSha);
        }

        const workspace = await createJobWorkspace(job);
        try {
            await runnerClient.fetchSources(job, workspace);

            const scanResult: ScanResult = await runnerClient.runScanners(job, workspace);
            console.log(`[Pipeline] Scanned ${shortSha} — Head: ${scanResult.headFindings.length}, Base: ${scanResult.baseFindings.length}`);

            // Step 2: Compute Security Delta and Deployment Gate Verdict (@thirdeye/analysis)
            const delta: SecurityDelta = calculateSecurityDelta(scanResult.baseFindings, scanResult.headFindings);
            const gate = evaluateDeploymentGate(delta);

            console.log(`[Verdict] Gate: ${gate.verdict.toUpperCase()} (Score: ${gate.score} | New: ${delta.new.length}, Resolved: ${delta.resolved.length}, Debt: ${delta.persistent.length})`);
            if (gate.reasons.length > 0) {
                gate.reasons.forEach((reason) => console.log(`  - ${reason}`));
            }

            // Step 3: Publish Verdict & Diff Annotations to GitHub (Checks API or Status + PR Comment)
            const [owner, repo] = job.repository.slug.split("/");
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


        } catch (error) {
            console.error(`[Pipeline] Job ${job.jobId} failed:`, error);
            throw error;
        } finally {
            await workspace.cleanup();
        }

    } catch (error) {
        console.error(`Failed to create workspace for job ${job.jobId}:`, error);
        return;
    }

} 