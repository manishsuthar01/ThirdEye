# Sandbox adapter integration report

## Verification

| Status | Check | Evidence |
| --- | --- | --- |
| PASS | TypeScript builds | Shared types, source-fetcher, scanner-runner and worker compile. The four new TypeScript test files also pass strict type checking. |
| PASS | Scanner, 7 tests | Compiled application, AST rules, credential-file checks, fingerprints and explicit scan errors. Single-revision and combined application runs agree on the test fixture. External scanner processes are stubbed in this test. |
| PASS | Worker and registry, 13 tests | Eight adapter contract cases, configuration and freshness, output validation and limits, source transport, pinned SDK request/429 behavior, and real Redis publication under competing lock owners. |
| PASS | Archive handling, 3 tests | Regular files, dotfiles, expanded-size limit, traversal, links, special files, duplicate files and multiple archive roots. |
| SKIPPED | Five opt-in live tests | Docker fixture, cross-provider parity, two Vercel security/lifecycle tests and GitHub/PostgreSQL processor integration. |
| BLOCKED | Live Docker execution | Local Engine access was denied. Automatic approval review rejected elevation for the Engine version check under the repository's Docker instruction. |
| BLOCKED | Live Vercel provisioning, rotation and scanning | Dedicated project credentials were unavailable. The PoC project's credentials and snapshot were excluded. |
| BLOCKED | Full GitHub/application verification | No designated test PR was supplied. Local PostgreSQL and RabbitMQ ports were unavailable. |

The mock transports produced identical base/head result structures and propagated failures. Matched live OpenGrep, Trivy, AST, file findings and fingerprints remain unverified. The live parity test checks the image and snapshot against the same rules and Trivy DB digests before comparing findings.

## Files changed

Paths below are relative to the repository root.

| Area | Created | Modified |
| --- | --- | --- |
| Root and docs | `.dockerignore`, `docs/sandbox-providers.md`, `docs/sandbox-validation.md` | `.env.example`, `README.md`, `package.json`, `pnpm-lock.yaml` |
| Shared scanner policy | `packages/types/src/scanner-policy.ts` | `packages/types/src/index.ts` |
| `apps/source-fetcher/` | `src/archive.ts`, `assets/extract.py`, `test/test_extract.py` | `src/index.ts`, `Dockerfile`, `package.json` |
| `apps/scanner-runner/` | `install-binaries.sh` | `Dockerfile`, `tsconfig.json`, `src/index.ts`, `src/scanners/trivy.scanner.ts`, `test/security.test.cjs` |
| `apps/worker/` | `src/sandbox/{config,docker-runner,vercel-runner,runner-factory,snapshots,provision}.ts`, `sandbox-assets/{install.sh,verify.py}` | `package.json`, `src/worker.ts`, `src/sandbox/runner-client.ts`, `src/sandbox/job-manager.ts`, `src/orchestrators/scan-pipeline.ts`, `src/processors/deployment.processor.ts` |
| `apps/worker/test/` | `{providers,registry,live,pipeline}.test.ts`, `fixtures/base/{routes.ts,id_rsa,backup.sql}`, `fixtures/head/{routes.ts,id_rsa,.env.example,package.json,package-lock.json}` | — |

## Capacity and hosting

The historical PoC measured 3.39–6.21 seconds of active CPU and 5.95–9.85 seconds of scan wall time per revision on its three fixtures, with 4 GiB provisioned. Its snapshot was 1,312,212,150 bytes. It ran OpenGrep and Trivy only. The integrated scanner adds extraction, AST/file analysis and result validation. Its CPU time, wall time, transfer and snapshot size need a live run.

With 60 successful rotations per 30-day month, the 5,000-creation Hobby allowance leaves a ceiling of **2,440 PR comparisons** before other usage. Each rotation uses a provisioning VM and a validation VM. Each PR uses two scan VMs. CPU capacity is `floor((18,000 CPU seconds − maintenance and other CPU seconds) / measured CPU seconds per PR)`. Memory, transfer and storage can lower capacity further. This execution created zero Vercel resources. [Vercel quotas and billing](https://vercel.com/docs/sandbox/pricing)

Use a dedicated Hobby team for free-tier operation. Billing follows the selected team. The SDK requires Node 22.19 or newer. Local tests here ran on 22.17.1. Repository symlinks and special entries explicitly fail acquisition or extraction. The Vercel runner relies on Linux ownership and process privileges for immutable inputs, and uses the provider firewall for egress. The updated snapshot's actual isolation still needs live verification. Commands for project linking, setup, refresh, parity and end-to-end testing are in [Scanner execution](sandbox-providers.md).
