# Scanner execution

Set `SANDBOX_PROVIDER` on the worker. Production requires an explicit value. Both adapters run the compiled scanner, including TypeScript AST rules, credential-file checks, OpenGrep and Trivy. A comparison runs base and head sequentially, in two disposable environments. The worker accepts both results before calculating the delta or persisting findings.

```text
                             ┌─ Docker fetch container → read-only mount → scanner container ─┐
GitHub archive → source-fetcher                                                               ├→ ScanResult
                             └─ worker downloads bytes → deny-all VM → extract and scan ──────┘
```

## Docker

From the repository root, with the existing PostgreSQL, RabbitMQ and Redis services available, set `SANDBOX_PROVIDER=docker`. Build the updated fetcher and scanner images before starting the worker. The scanner image contains the vulnerability DB. Rebuild it before the DB's upstream update is 24 hours old. A cached Docker build layer can retain an old DB.

```sh
pnpm install --frozen-lockfile
docker build -f apps/source-fetcher/Dockerfile -t thirdeye-source-fetcher:latest .
docker build --no-cache -f apps/scanner-runner/Dockerfile -t thirdeye-scanner-runner:latest .
pnpm --filter @thirdeye/pull-request-scan-worker start
```

## Dedicated Vercel project

The owner creates a project on a Hobby team. The external worker needs Node 22.19 or later, pnpm 9.15, the existing application services, and the repository checkout. Provisioning also uses the host's `tar`. The SDK is pinned to 5.3.1. The provider uses the configured team's plan. A Pro team incurs usage charges. [Vercel pricing and quotas](https://vercel.com/docs/sandbox/pricing)

If using the Vercel CLI to retrieve the dedicated project's IDs, replace the scope and project name below. Run in a temporary directory so the web application's project link is preserved. [Vercel CLI link](https://vercel.com/docs/cli/link)

```powershell
$projectDir = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ("thirdeye-link-" + [guid]::NewGuid()))
vercel link --cwd $projectDir.FullName --scope YOUR_HOBBY_TEAM --project thirdeye-sandbox --yes
$link = Get-Content (Join-Path $projectDir.FullName '.vercel/project.json') -Raw | ConvertFrom-Json
$env:VERCEL_TEAM_ID = $link.orgId
$env:VERCEL_PROJECT_ID = $link.projectId
$env:SANDBOX_PROVIDER = 'vercel'
$env:WORKER_CONCURRENCY = '1'
```

Supply `VERCEL_TOKEN` from the external worker's secret store. A Vercel-hosted process can supply a project-matching `VERCEL_OIDC_TOKEN`. Put the project IDs and provider settings in the service environment for unattended restarts. Keep the existing `REDIS_URL`, database, broker and GitHub settings in that environment. Run these commands from the repository root.

```sh
pnpm install --frozen-lockfile
pnpm sandbox:prepare
pnpm --filter @thirdeye/pull-request-scan-worker start
```

Preparation prints the active snapshot ID, expiry, DB and rules digests, versions and size. Redis stores the authoritative manifest in a team- and project-specific key. New workers and both sides of each comparison use that registry. Redis persistence is required across restarts. Run `sandbox:prepare` again after changing scanner code, dependencies, rules, or when recovering a missing snapshot.

Have the existing host scheduler invoke the following command from the checkout, with the same trusted environment. For example, run every 12 hours and alert on a nonzero exit. Both freshness checks use the upstream DB update timestamp. A prolonged upstream outage can still interrupt scanning.

```sh
pnpm sandbox:refresh-db
```

Refresh checks Trivy's next update and snapshot expiry, updates only the DB in a clean provisioning VM restored from the trusted snapshot, and tests a second, offline VM. A Redis lock and a token-checked atomic publication protect the previous manifest if verification or locking fails. The next maintenance run deletes retired snapshots after a one-hour grace period. Comparisons are limited to 45 minutes. Unpublished snapshots expire after seven days.

## Isolation and limits

| Control | Docker | Vercel |
| --- | --- | --- |
| Input | Read-only bind mount | Separate extraction UID owns read-only files and directories without scanner write permission |
| Execution | UID 10001, dropped capabilities, no new privileges, network disabled | UID 10001, no sudo, no new privileges, empty environment with an explicit scanner allowlist, deny-all from VM creation |
| Resources | 2 CPUs, 2 GiB, 512 processes | 1–2 vCPUs, 2 GiB per vCPU, 512-process UID limit |
| Lifetime | Named containers with automatic removal and forced cleanup after command failure | Nonpersistent VM with server TTL and explicit stop/delete. Maintenance reaps abandoned terminal records |
| Runtime | Node 20 Alpine | Pinned Node 22.24.0 on the provider-managed x86-64 base image |

Vercel protects scanner assets with root ownership and permissions. Its default guest account has sudo. Repository code never runs as that account. The SDK has bounded transport retries. The worker surfaces auth, quota, timeout, invalid output and missing snapshot failures. Start with one worker and `WORKER_CONCURRENCY=1`. Queue prefetch is per worker process. `SANDBOX_TIMEOUT_MS` defaults to 300000 for the cloud comparison. Source acquisition has a separate deadline. A hard worker termination can leave its private temporary job directory on the trusted host. The cloud VM has an independent provider-enforced expiry.

The fetcher accepts regular files and directories under one archive root. Links and special files fail the job. Per revision limits are 32 MiB compressed, 128 MiB expanded (including tar headers), and 20,000 entries. Results are capped at 50 MiB per revision and per combined report. Preserve these constraints when choosing repository fixtures. Scanning uses the project's existing offline Trivy vulnerability and secret configuration.

## Verification

```sh
pnpm sandbox:test
python -B apps/source-fetcher/test/test_extract.py
```

Set `THIRDEYE_TEST_REDIS=1` for the real Redis publication test. It uses temporary, randomly namespaced keys. Live tests are opt-in. In PowerShell, set each mode and run the command from the root.

```powershell
$env:THIRDEYE_LIVE_TESTS = 'docker'   # local scanner image
pnpm sandbox:test:live
$env:THIRDEYE_LIVE_TESTS = 'security' # dedicated Vercel project
pnpm sandbox:test:live
$env:THIRDEYE_LIVE_TESTS = 'parity'   # both providers, SANDBOX_PROVIDER=vercel
pnpm sandbox:test:live
```

Parity requires matching DB bytes, rules and scanner versions. Rebuild the Docker image and prepare or refresh the cloud snapshot in the same upstream DB window. The test compares all finding fields, fingerprints and deltas after sorting and omitting the scan timestamp.

For the full processor test, use a test database and a PR containing findings. The test writes persistent scan rows and posts a Check Run on that PR. Set `THIRDEYE_TEST_REPO=owner/test-repo`, `THIRDEYE_TEST_PR`, and a GitHub token with Checks write access. Run once with each provider.

```powershell
$env:THIRDEYE_LIVE_TESTS = 'pipeline'
$env:SANDBOX_PROVIDER = 'docker'
pnpm sandbox:test:live
$env:SANDBOX_PROVIDER = 'vercel'
pnpm sandbox:test:live
Remove-Item Env:THIRDEYE_LIVE_TESTS
```

## Capacity

`[SandboxUsage]` logs SDK-reported active CPU milliseconds, wall time, allocated memory, creations, ingress and egress for each VM. Sum the two scan VMs per PR and account for provisioning, validation, retries and other team usage separately. A successful snapshot rotation uses two creations. At 30 rotations/month, the 5,000-creation Hobby allowance leaves at most 2,470 two-revision jobs before other usage. At two vCPUs, each revision also consumes at least one billed minute of 4 GB memory. CPU, memory and transfer can lower this substantially. [Vercel pricing and quotas](https://vercel.com/docs/sandbox/pricing)
