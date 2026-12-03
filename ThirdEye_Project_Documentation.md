# ThirdEye — Technical Project Documentation

> **Document Purpose:** Comprehensive, source-verified technical reference for **ThirdEye**, prepared for B.Tech CSE 7th-Semester Industrial Training / Project presentation (PPT) and technical viva. Every architectural, implementation, testing, and limitation claim in this document is verified directly against the repository codebase.

---

## Table of Contents

1. [Section 1: Project Overview](#section-1-project-overview)
2. [Section 2: Problem Statement and Motivation](#section-2-problem-statement-and-motivation)
3. [Section 3: Technology Stack](#section-3-technology-stack)
4. [Section 4: System Architecture](#section-4-system-architecture)
5. [Section 5: Internal Working and Data Flow](#section-5-internal-working-and-data-flow)
6. [Section 6: Core Features and Implementation](#section-6-core-features-and-implementation)
7. [Section 7: Important Technical Concepts](#section-7-important-technical-concepts)
8. [Section 8: Implementation Highlights](#section-8-implementation-highlights)
9. [Section 9: Testing and Results](#section-9-testing-and-results)
10. [Section 10: Current Limitations](#section-10-current-limitations)
11. [Section 11: Future Scope](#section-11-future-scope)
12. [Section 12: Local Demonstration Guide](#section-12-local-demonstration-guide)
13. [Section 13: PPT Preparation Reference](#section-13-ppt-preparation-reference)
14. [Section 14: Technical Viva Reference](#section-14-technical-viva-reference)
15. [Section 15: Implementation Verification Matrix](#section-15-implementation-verification-matrix)
16. [Additional Project Note: LegalGPT](#additional-project-note-legalgpt)

---

## Section 1: Project Overview

### Concise Description (For PPT Introduction Slide)

**ThirdEye** is an automated, containerized Pull Request security analysis and deployment gating system built with TypeScript, Node.js, Express, RabbitMQ, Redis, and Docker. It intercepts GitHub Pull Request webhook events, deduplicates redundant scans and guards against concurrent duplicate runs via Redis, asynchronously executes offline Static Application Security Testing (SAST), Software Composition Analysis (SCA), and secret scanning inside network-isolated Docker sandboxes on both the base and head revisions, computes a differential security delta to isolate net-new regressions from pre-existing issues, and publishes an automated `PASS`, `WARN`, or `BLOCK` verdict back to GitHub.

### Project Summary

| Attribute | Details |
|---|---|
| **Project Name** | ThirdEye (`thirdeye`, version `0.1.0`) |
| **Project Category** | Application Security (AppSec) Automation / DevSecOps / Asynchronous CI Security Gate |
| **Core Function** | Automated differential security scanning of GitHub Pull Requests (`base` vs. `head`) using OpenGrep and Trivy inside compartmentalized Docker containers, with Redis scan caching and distributed locking |
| **Primary Stack** | TypeScript, Node.js, Express 5, RabbitMQ (`amqplib`), Redis 7 (`ioredis`), Docker, OpenGrep, Trivy, GitHub REST APIs |
| **Project Nature** | Local / self-hosted monorepo prototype (`pnpm` workspaces) with active backend pipeline and stubbed/planned frontend, database, and AST modules |
| **AI Usage Status** | **Not AI-powered in current implementation.** AI-assisted triage (Google Gemini) is only mentioned in design documents as a planned future milestone (Milestone 5) and is not implemented anywhere in the codebase. |

### What ThirdEye Does

When a developer opens, updates (`synchronize`), or reopens a GitHub Pull Request:
1. **Webhook Ingestion (`apps/api`):** Receives GitHub `pull_request` webhook events, optionally verifies the HMAC-SHA256 signature, normalizes the event payload, and enqueues it onto RabbitMQ with an immediate `HTTP 202 Accepted` response.
2. **Idempotent Deduplication & Distributed Concurrency Guard (`apps/worker` + Redis):** Before spawning containers, checks Redis (`scan:result:{projectId}:{commitSha}`) for a 7-day cached outcome and acquires a Redis distributed lock (`lock:scan:{projectId}:{commitSha}` via `SET ... EX 150 NX`) released safely via an atomic Lua script.
3. **Two-Stage Sandboxed Execution (`apps/source-fetcher` & `apps/scanner-runner`):**
   - **Stage 1 (Source Fetcher):** Downloads GitHub tarball archives for both the PR `base` and `head` commits in a network-enabled container.
   - **Stage 2 (Scanner Runner):** Runs OpenGrep (SAST) and Trivy (dependency CVEs + hardcoded secrets) concurrently against both snapshots inside an air-gapped (`--network none`), unprivileged (`10001:10001`), read-only-source Docker container.
4. **Differential Security Delta & Gating (`packages/analysis`):** Matches normalized findings across `base` and `head` using SHA-256 fingerprints to classify findings into `new`, `worsened`, `resolved`, and `persistent`, computes a weighted risk score, and determines a `BLOCK`, `WARN`, or `PASS` verdict.
5. **GitHub Feedback (`apps/worker`):** Reports the result back to GitHub via the Checks API (for GitHub Apps) or automatically falls back to the Commit Status API plus a formatted Markdown Pull Request comment (for Personal Access Tokens), then caches the `PipelineOutcome` in Redis for 7 days.

### Why Automated Security Analysis Matters & Intended Users

- **Why Automated Analysis Matters:** Manual code reviews focus primarily on business logic and often miss subtle security anti-patterns (such as `eval()`, shell command injection via `exec()`, disabled TLS validation, exposed tokens, or vulnerable transitive dependencies). Running automated checks on every PR catches regressions before code is merged.
- **Intended Users:** Software developers, DevSecOps engineers, and engineering teams using GitHub Pull Request workflows for JavaScript/TypeScript web applications and dependency-managed repositories.
- **Primary Objectives:**
  1. Decouple webhook reception from heavy security scanning via asynchronous message queuing.
  2. Eliminate redundant container runs and concurrent race conditions using Redis caching and distributed locks.
  3. Prevent untrusted repository code and scanner binaries from accessing credentials or external networks using two-stage Docker isolation.
  4. Eliminate "alert fatigue" from legacy repository debt by evaluating the **difference** (`head` vs. `base`) rather than failing PRs for pre-existing issues.
  5. Deliver actionable gating decisions directly inside the GitHub Pull Request workflow.
- **Project Scope:** Currently implemented as an event-driven backend security pipeline (`api`, `worker`, `source-fetcher`, `scanner-runner`, `queue`, `analysis`, `types`). The web dashboard (`apps/web`), PostgreSQL persistence (`packages/database`), TypeScript AST engine (`packages/analysis/src/ast`), and unified diff parser (`packages/analysis/src/diff`) are currently starter templates or stubs.

---

## Section 2: Problem Statement and Motivation

### 1. Limitations of Manual Code Review
Human reviewers face time pressure, context-switching, and cognitive overload when reviewing pull requests. Security flaws such as unsafe SQL string interpolation, permissive CORS headers (`origin: '*'`), weak cryptographic hashes (`MD5`/`SHA1`), disabled TLS verification (`rejectUnauthorized: false`), or vulnerable packages buried in lockfiles are easily overlooked during manual peer review.

### 2. Security Regressions Introduced Through Code Changes
Modern applications change rapidly through incremental commits and pull requests. Even a small PR that adds a new route, helper, or dependency can introduce Remote Code Execution (RCE), Cross-Site Scripting (XSS), hardcoded credentials, or known CVEs. Waiting for periodic manual security audits allows vulnerabilities to reach main branches and production environments.

### 3. Alert Fatigue and Difficulty Tracking Findings Across Revisions
Running a traditional static analyzer on an existing repository often surfaces dozens or hundreds of pre-existing ("legacy") warnings. If every pull request is blocked or cluttered by unrelated baseline findings, developers ignore security alerts altogether. Without comparing `base` and `head` revisions using stable finding identifiers, teams cannot easily tell whether a PR **introduced** a new vulnerability, **fixed** an existing one, or left baseline issues untouched—especially when line numbers shift as unrelated code is edited above a finding.

### 4. Duplicate Webhooks & Concurrent Scan Race Conditions
GitHub webhook deliveries and rapid PR updates can trigger repeated or near-simultaneous events for the exact same `commitSha`. Without fast in-memory deduplication and distributed locking, workers waste CPU/disk spawning redundant Docker containers for identical snapshots.

### 5. Risk of Scanning Untrusted Code on Shared Workers
Executing third-party source code parsers or security scanners directly on the same host/container that holds `GITHUB_TOKEN` or broker credentials creates an isolation risk. A compromised parser or malicious repository configuration could attempt credential exfiltration or filesystem tampering if source fetching and scanning are not separated.

### 6. Need for Automated Workflow Integration
Security feedback is most effective when delivered directly where developers already work—inside the GitHub Pull Request interface—rather than requiring developers to run local CLI scanners manually or log into separate external dashboards.

---

## Section 3: Technology Stack

All versions below are verified directly from `package.json`, `pnpm-lock.yaml`, `docker-compose.yml`, `Dockerfile`s, and the local runtime (`node -v`, `pnpm -v`).

### Detailed Technology Inventory

| Category | Technology | Verified Version | Purpose | Actual Usage in ThirdEye |
|---|---|---|---|---|
| **Programming Language** | TypeScript | `5.9.3` (lockfile); `^5` in `package.json` | Static typing & shared contracts | Used across all workspaces (`apps/*` and `packages/*`) with `strict: true`, `composite: true`, and shared `tsconfig.base.json` (`ES2022`). |
| **Runtime** | Node.js | `v22.17.1` local (`>=20` in `engines`; `node:20-alpine` in Docker) | Server-side JS execution | Executes the Express API, RabbitMQ worker, `source-fetcher` container, and `scanner-runner` container. Uses native `fetch`, `node:crypto`, `node:child_process`, `node:fs/promises`, `node:stream`, and `process.loadEnvFile`. |
| **Backend Framework** | Express.js | `5.2.1` (`@types/express` `5.0.6`) | HTTP server & routing | Powers `apps/api` on port `4000`: JSON/URL-encoded body parsing, GitHub webhook verification middleware, routing (`GET /api/`, `POST /api/webhooks/github`), and error/404 handling. |
| **Messaging Infrastructure** | RabbitMQ (AMQP 0-9-1) | `rabbitmq:3-management-alpine` (Docker Compose) | Asynchronous message broker | Decouples webhook ingestion from scan execution using topic exchange `thirdeye.events`, durable queues (`deployments_queue`, `errors_queue`, `incidents_queue`), and dead-letter exchange `thirdeye.dlx` → `thirdeye.failed_events_dlq`. |
| **AMQP Client** | `amqplib` | `0.10.9` (`@types/amqplib` `0.10.8`) | Node.js RabbitMQ client | Wrapped by `QueueManager` in `packages/queue/src/index.ts` for channel creation, exchange/queue assertions, persistent message publishing, `prefetch` flow control, and `ack`/`reject`. |
| **In-Memory Cache & Locking** | Redis | `redis:7-alpine` (Docker Compose) | Scan deduplication cache & distributed mutex | Configured in `docker-compose.yml` (`6379`, `256mb` `volatile-lru`). Stores `scan:result:{projectId}:{commitSha}` (7-day TTL) and atomic `lock:scan:{projectId}:{commitSha}` locks (`150s` TTL). |
| **Redis Client** | `ioredis` | `6.1.0` (`@types/ioredis` `5.0.0`) | Node.js Redis client | Used in `apps/worker/src/lib/redis.ts`, `worker.ts`, and `deployment.processor.ts` for `connect()`, `ping()`, `get()`, `set(... "EX", ..., "NX")`, and `eval()` Lua lock release. |
| **SAST Engine** | OpenGrep | `latest` (`opengrep_musllinux_x86` binary in Dockerfile) | Pattern/rule-based static code analysis | Installed standalone in `apps/scanner-runner/Dockerfile`; invoked offline via `opengrep scan --json --quiet --no-git-ignore --config /rules` against `/input/base` and `/input/head` using `apps/scanner-runner/rules/security.yaml` (10 rules). |
| **SCA & Secret Scanner** | Trivy | `latest` (installed via Aquasec `install.sh` in Dockerfile) | Dependency vulnerability (CVE) & secret scanning | Installed in `apps/scanner-runner/Dockerfile` with pre-downloaded offline DB (`trivy image --download-db-only` at build time); invoked via `trivy fs --format json --skip-db-update --offline-scan --scanners vuln,secret`. |
| **Containerization** | Docker & Docker Compose | Compose spec `3.9` | Infrastructure & zero-trust sandboxing | `docker-compose.yml` runs PostgreSQL (`postgres:16-alpine`), RabbitMQ, and Redis. Worker spawns ephemeral `thirdeye-source-fetcher` and air-gapped `thirdeye-scanner-runner` containers via Docker CLI (`execFile('docker', ...)`). |
| **Archive Tooling** | GNU `tar` & `gzip` | Alpine `apk` packages | Streaming tarball extraction | Installed in `apps/source-fetcher/Dockerfile` to stream-extract GitHub repository tarballs (`tar -xz -C <dir> --strip-components=1`) without buffering full archives in memory. |
| **External Integration** | GitHub REST APIs | v3 (`application/vnd.github.v3+json`) | Source acquisition & PR feedback | Used via native `fetch` in `apps/source-fetcher` (tarball download) and `apps/worker/src/services/github-checks.client.ts` (Checks API `/check-runs`, Commit Status API `/statuses/:sha`, and PR Comments API `/issues/:pr/comments`). |
| **Frontend Framework (Starter)** | Next.js + React + Tailwind CSS | Next `16.3.6`, React `19.2.8`, Tailwind `4.3.3` | Web dashboard UI | Present in `apps/web` only as a minimal boilerplate landing page (`ThirdEye` heading and placeholder text). Not connected to API or database. |
| **Database (Planned / Unused)** | PostgreSQL | `postgres:16-alpine` (Docker Compose) | Persistent storage | Defined in `docker-compose.yml` (`5432`) and `.env.example`, and `packages/database` exists as an empty stub (`export {};`). No ORM, SQL client, or migrations are implemented. |
| **Package & Monorepo Manager** | `pnpm` | `9.15.0` (`>=9` in `engines`) | Workspace dependency management | Manages workspace linking (`workspace:*`) across `apps/*` and `packages/*` via `pnpm-workspace.yaml` and `pnpm-lock.yaml`. |
| **Dev & Lint Tooling** | `tsx`, ESLint, `eslint-config-next` | `tsx` `4.23.15`, ESLint `9.39.5`, `eslint-config-next` `16.3.6` | TS dev runner & linting | `tsx watch` runs `apps/api` and `apps/worker` in development; ESLint v9 is configured in `apps/web/eslint.config.mjs`. (`apps/*` and `packages/*` also declare `"lint": "eslint src/"`, though only `apps/web` has an ESLint config file.) |

> **Important Note on Unverified / Unused References in Repository Docs:**
> - `README.md` mentions **`scripts/benchmark.ts`** (`pnpm benchmark`) and **Google Gemini** (`gemini-2.5-flash`). Inspection confirms **zero `scripts/` directory and zero Gemini/AI SDK packages or code** exist in the repository.
> - `apps/api/src/config/index.ts` reads `GITHUB_APP_*` and `REDIS_URL` environment variables, though `apps/worker/src/lib/redis.ts` reads `process.env.REDIS_URL` directly and `GITHUB_APP_ID` / `GITHUB_APP_PRIVATE_KEY` are not yet wired to JWT authentication.

---

## Section 4: System Architecture

ThirdEye follows an **event-driven, asynchronous, monorepo architecture** with **Redis coordination** and **compartmentalized container execution**.

### Implemented Architecture Diagram

```mermaid
flowchart LR
    GH["GitHub Repository\n(Pull Request Webhook)"] -->|"POST /api/webhooks/github\n+ X-Hub-Signature-256"| API["apps/api\nExpress 5 Ingress Gateway\n(Port 4000)"]

    API -->|"HMAC Verification +\nPayload Normalization"| QM_PUB["packages/queue\nQueueManager.publishEvent()"]
    QM_PUB -->|"AMQP Publish\nroutingKey: deployment.github.pull_request"| RMQ["RabbitMQ Broker\nExchange: thirdeye.events (topic)\nQueue: deployments_queue\nDLX: thirdeye.dlx -> thirdeye.failed_events_dlq"]

    RMQ -->|"Consume (prefetch = WORKER_CONCURRENCY)"| WRK["apps/worker\nDeployment Processor &\nScan Pipeline Orchestrator"]

    WRK <-->|"1. Cache Check (7d TTL)\n2. Distributed Lock (SET EX 150 NX\n+ Lua Release)"| RDS[("Redis 7\nCache & Mutex\n(Port 6379)")]

    WRK -->|"3. Allocate temp workspace\nos.tmpdir()/thirdeye-job-<id>"| WS["Host Ephemeral Workspace\nbase/ | head/ | out/"]
    WRK -->|"4. docker run --rm\n(bridge network + DNS)"| SF["Stage 1 Container:\nthirdeye-source-fetcher\n(Node 20 + GNU tar)"]
    SF <-->|"GET /repos/:owner/:repo/tarball/:sha\n(GITHUB_TOKEN)"| GHAPI["GitHub REST API v3"]
    SF -->|"Extracts snapshots"| WS

    WRK -->|"5. docker run --rm\n--network none, UID 10001,\n--cap-drop ALL, /input:ro"| SR["Stage 2 Container:\nthirdeye-scanner-runner\n(OpenGrep + Offline Trivy)"]
    WS -->|"/input:ro"| SR
    SR -->|"Writes /out/results.json"| WS

    WS -->|"6. Reads ScanResult JSON"| ANA["packages/analysis\nDelta Engine + Scorer +\nGitHub Formatter"]
    ANA -->|"7. GitHubCheckPayload"| GHC["apps/worker\nGitHubChecksClient"]
    GHC -->|"Check Runs API OR fallback:\nCommit Status + PR Comment"| GHAPI
```

### Component-by-Component Explanation

1. **API Layer (`apps/api`):**
   - Entry point: `apps/api/src/server.ts`. Starts an Express 5 HTTP server on `API_PORT` (default `4000`).
   - Parses both `application/json` and `application/x-www-form-urlencoded` (unwrapping GitHub's `body.payload` field).
   - Routes `POST /api/webhooks/github` through `verifyGitHubWebHook` (`apps/api/src/middleware/verify-github.ts`) and `createWebhookHandler(githubAdapter)` (`apps/api/src/modules/webhooks/webhooks.controller.ts`).
   - Does **not** run scans synchronously; immediately returns `HTTP 202 Accepted` once the normalized event is published to RabbitMQ (or `HTTP 200` if the event is ignored).

2. **Message Broker & Queue Wrapper (`packages/queue` + RabbitMQ):**
   - `QueueManager` (`packages/queue/src/index.ts`) manages the AMQP connection/channel via `amqplib`.
   - Declares a durable topic exchange (`thirdeye.events`), a durable direct dead-letter exchange (`thirdeye.dlx`), a dead-letter queue (`thirdeye.failed_events_dlq`), and three system queues (`deployments_queue`, `errors_queue`, `incidents_queue`).
   - Only `deployments_queue` (bound to `deployment.#`) currently has an active producer and consumer.

3. **Redis Coordination Layer (`apps/worker/src/lib/redis.ts` + Redis 7):**
   - Connects via `ioredis` (`lazyConnect: true`, `maxRetriesPerRequest: 3`) during worker bootstrap (`redis.connect()` + `redis.ping()`).
   - **Scan Result Cache:** Stores `PipelineOutcome` JSON under `scan:result:{projectId}:{commitSha}` for `604800` seconds (7 days) to skip duplicate container runs.
   - **Distributed Lock (`acquireLock` / `releaseLock`):** Uses `SET key <uuid> EX 150 NX` to prevent two workers from scanning the same commit simultaneously, and executes an atomic Lua script (`RELEASE_LOCK_LUA`) on cleanup so a worker only deletes a lock if its UUID token still matches.

4. **Background Worker (`apps/worker`):**
   - Entry point: `apps/worker/src/worker.ts`. Connects to Redis and RabbitMQ, then registers `processDeploymentEvent` as consumer on `deployments_queue` with `prefetchCount = WORKER_CONCURRENCY || 5`.
   - `apps/worker/src/processors/deployment.processor.ts` checks Redis cache and acquires the Redis lock before building a `ScanJob` (UUID `jobId`, 20-minute timeout) and invoking `executeScanPipeline(job)`.
   - `apps/worker/src/orchestrators/scan-pipeline.ts` coordinates GitHub pre-status, temporary workspace allocation (`apps/worker/src/sandbox/job-manager.ts`), two-stage Docker execution (`apps/worker/src/sandbox/runner-client.ts`), delta analysis, GitHub feedback, and workspace cleanup.

5. **Stage 1 Sandbox — Source Fetcher (`apps/source-fetcher`):**
   - Built as a minimal `node:20-alpine` Docker image (`thirdeye-source-fetcher:latest`) with `tar` and `gzip`, running as non-root `node`.
   - Receives `CLONE_URL`, `BASE_SHA`, `HEAD_SHA`, and optional `GITHUB_TOKEN` via environment variables and mounts the job workspace at `/workspace`.
   - Downloads both `base` and `head` repository tarballs concurrently from GitHub's tarball API and pipes HTTP streams directly into `tar -xz --strip-components=1`.

6. **Stage 2 Sandbox — Scanner Runner (`apps/scanner-runner`):**
   - Built as a hardened `node:20-alpine` image (`thirdeye-scanner-runner:latest`) with pre-installed `opengrep` binary, `trivy` binary, pre-cached Trivy vulnerability DB, and custom rule file `/rules/security.yaml`.
   - Launched by the worker with `--network none`, `--memory 2g`, `--cpus 2.0`, `--pids-limit 512`, `--user 10001:10001`, `--cap-drop ALL`, `--security-opt no-new-privileges:true`, `/workspace` mounted read-only at `/input:ro`, and `/out` mounted writable.
   - Runs 4 concurrent scanner processes (OpenGrep on `base` & `head`; Trivy on `base` & `head`), normalizes findings with SHA-256 fingerprints, and writes `/out/results.json`.

7. **Analysis & Gating Engine (`packages/analysis`):**
   - Stateless library imported directly by `apps/worker`.
   - `calculateSecurityDelta()` (`packages/analysis/src/delta/index.ts`) performs an $O(N+M)$ fingerprint comparison between `baseFindings` and `headFindings`.
   - `evaluateDeploymentGate()` (`packages/analysis/src/scorer/index.ts`) calculates a weighted risk score and returns `PASS`, `WARN`, or `BLOCK`.
   - `buildGitHubCheckPayload()` (`packages/analysis/src/formatter/github-check.ts`) builds Check Run payloads, up to 50 line annotations, and a Markdown summary report.

8. **GitHub Feedback Client (`apps/worker/src/services/github-checks.client.ts`):**
   - Attempts to create an `in_progress` Check Run before scanning and update it (`PATCH`) after analysis.
   - Because standard Personal Access Tokens (`GITHUB_TOKEN`) cannot write to the GitHub Checks API (which requires a GitHub App installation token and returns `HTTP 403`), the client automatically falls back to setting a Commit Status (`pending` → `success`/`failure`) and posting the Markdown report as a PR comment.

9. **Shared Contracts (`packages/types`):**
   - Defines canonical TypeScript interfaces (`NormalizedWebhookEvent`, `SecurityFinding`, `SecurityDelta`, `ScanJob`, `ScanResult`) shared across `apps/worker`, `apps/source-fetcher`, `apps/scanner-runner`, and `packages/analysis`.

> **Unimplemented / Stubbed Components (Excluded from Implemented Architecture Diagram):**
> - `apps/web` (Next.js starter page only)
> - `packages/database` & `postgres` container (empty `export {}` stub; no queries or schema)
> - `packages/analysis/src/ast/*` & `packages/analysis/src/diff/parser.ts` (empty TODO stubs)
> - `errors_queue` and `incidents_queue` consumers (declared in RabbitMQ, no worker consumes them)
> - `vercelAdapter` & `verify-vercel.ts` (commented out / empty file)

---

## Section 5: Internal Working and Data Flow

### End-to-End Pull Request Analysis Lifecycle

1. **Event Reception (`apps/api/src/server.ts`, `webhooks.router.ts`):**
   GitHub sends a `POST /api/webhooks/github` request with headers `X-GitHub-Event`, `X-GitHub-Delivery`, and `X-Hub-Signature-256`. Express parses JSON or URL-encoded `payload` bodies.
2. **Input Validation & Signature Verification (`verify-github.ts`, `github.adapter.ts`):**
   - If `GITHUB_APP_WEBHOOK_SECRET` is configured, `verifyGitHubWebHook` computes `sha256=<hex>` HMAC over `JSON.stringify(req.body)` and compares using `crypto.timingSafeEqual`. (If the secret is empty, verification is skipped.)
   - `githubAdapter.normalize(req)` ignores `ping` events, payloads lacking `repository`, non-`pull_request` events, and PR actions outside `{"opened", "synchronize", "reopened"}` (returning `null`, causing the controller to reply `200 OK` with `{ received: true, ignored: true }`).
   - For accepted PRs, it builds a `NormalizedWebhookEvent` containing `projectId`, `projectSlug`, `baseSha`, `headSha`, `prNumber`, `cloneUrl`, and `triggerId`.
3. **Job Enqueuing / Message Publishing (`webhooks.controller.ts`, `packages/queue/src/index.ts`):**
   `githubAdapter.getRoutingKey(req)` produces `deployment.github.pull_request`. `queueManager.publishEvent()` serializes the event as JSON and publishes it persistently (`persistent: true`, `mandatory: true`) to topic exchange `thirdeye.events`. The API responds `HTTP 202 Accepted` with `{ received: true, status: "queued", eventId }`.
4. **RabbitMQ Routing & Worker Consumption (`packages/queue`, `apps/worker/src/worker.ts`):**
   RabbitMQ routes `deployment.github.pull_request` via binding `deployment.#` into durable queue `deployments_queue`. The worker consumes messages with `prefetch(WORKER_CONCURRENCY || 5)`.
5. **Redis Cache Lookup & Distributed Lock (`deployment.processor.ts`, `lib/redis.ts`):**
   - `processDeploymentEvent()` validates `commitSha`, `baseSha`, `headSha`, and `cloneUrl`.
   - **Cache check:** Reads `redis.get("scan:result:{projectId}:{commitSha}")`. If found, logs a cache hit and returns early (skipping duplicate Docker execution).
   - **Distributed lock:** Calls `acquireLock("lock:scan:{projectId}:{commitSha}", 150)` (`SET ... EX 150 NX` with a UUID token). If `null` (locked by another worker), logs busy and returns early.
   - Constructs a `ScanJob` (`jobId: randomUUID()`, `timeoutMs: 1_200_000`).
6. **Pre-Scan GitHub Status & Ephemeral Workspace Setup (`scan-pipeline.ts`, `job-manager.ts`):**
   - `checksClient.createCheckRun()` posts an `in_progress` Check Run (or falls back to `pending` Commit Status on `403`).
   - `createJobWorkspace()` creates `os.tmpdir()/thirdeye-job-<jobId>-<rand>/` with `base/`, `head/`, and `out/` subdirectories.
7. **Source Acquisition (`runner-client.ts`, `apps/source-fetcher/src/index.ts`):**
   - Unless `SANDBOX_MOCK_MODE === "true"`, `DockerSandboxRunner.fetchSources()` spawns `thirdeye-source-fetcher:latest` with a 120-second timeout.
   - Inside the container, `downloadAndExtractSnapshot()` concurrently fetches GitHub tarballs for `BASE_SHA` and `HEAD_SHA` (with up to 3 attempts and `attempt * 1500ms` backoff) and extracts them into `/workspace/base` and `/workspace/head`.
8. **Security Analysis Execution & Finding Generation (`runner-client.ts`, `apps/scanner-runner`):**
   - Unless `SANDBOX_MOCK_MODE === "true"`, `DockerSandboxRunner.runScanners()` spawns `thirdeye-scanner-runner:latest` with `--network none`, resource limits, and read-only `/input`.
   - Inside the container, `Promise.all` runs `runOpenGrep(baseDir)`, `runOpenGrep(headDir)`, `runTrivy(baseDir)`, and `runTrivy(headDir)` (each with a 120-second timeout and 50MB stdout buffer).
   - Normalizers map raw tool JSON into `SecurityFinding[]`, generating a deterministic SHA-256 fingerprint (`ruleId:normalizedPath:sanitizedSnippet`) and redacting secrets.
   - The container writes `ScanResult` to `/out/results.json`.
   *(Note: Changed-file extraction via `parseDiff` is NOT implemented; the scanners analyze the full extracted `base` and `head` directories.)*
9. **Finding Comparison & Gate Evaluation (`packages/analysis`):**
   - `calculateSecurityDelta(baseFindings, headFindings)` indexes `baseFindings` by `fingerprint` in a `Map` and classifies every finding into `new`, `worsened`, `persistent`, or `resolved`.
   - `evaluateDeploymentGate(delta)` computes the weighted risk score and outputs `BLOCK`, `WARN`, or `PASS`.
10. **Result Delivery, Redis Memoization & Cleanup (`github-checks.client.ts`, `deployment.processor.ts`, `job-manager.ts`):**
    - `buildGitHubCheckPayload()` builds the summary Markdown table and up to 50 diff annotations.
    - `checksClient.completeCheckRun()` updates the GitHub Check Run (`PATCH`) or falls back to `setCommitStatus()` + `postPRComment()`.
    - `scan-pipeline.ts` cleans up the temp workspace in its `finally` block (3 attempts, 1s delay) and returns `{ status: "SUCCESS", verdict, score }`.
    - `deployment.processor.ts` caches that outcome in Redis (`EX 604800`, 7 days) and releases the distributed lock in its `finally` block using `releaseLock(lockKey, lockToken)` (atomic Lua script).
    - `QueueManager` calls `channel.ack(msg)` once `processDeploymentEvent` resolves.

### Sequence Diagram (Actual Pull Request Workflow)

```mermaid
sequenceDiagram
    autonumber
    participant GH as GitHub
    participant API as apps/api (Express)
    participant RMQ as RabbitMQ (deployments_queue)
    participant WRK as apps/worker
    participant RDS as Redis 7 (Cache & Lock)
    participant SF as Container 1 (source-fetcher)
    participant SR as Container 2 (scanner-runner)
    participant ANA as packages/analysis

    GH->>API: POST /api/webhooks/github (pull_request)
    API->>API: verifyGitHubWebHook() + githubAdapter.normalize()
    API->>RMQ: publishEvent("deployment.github.pull_request", event)
    API-->>GH: HTTP 202 Accepted { status: "queued", eventId }

    RMQ-->>WRK: Deliver message (prefetch = WORKER_CONCURRENCY)
    WRK->>RDS: GET scan:result:{projectId}:{commitSha}
    alt Cache Hit
        RDS-->>WRK: Cached PipelineOutcome
        WRK-->>RMQ: Log hit, skip scan & ack(msg)
    else Cache Miss
        WRK->>RDS: SET lock:scan:{projectId}:{commitSha} <uuid> EX 150 NX
        alt Lock Busy
            RDS-->>WRK: null
            WRK-->>RMQ: Log busy, skip duplicate & ack(msg)
        else Lock Acquired
            RDS-->>WRK: "OK"
            WRK->>GH: POST /check-runs (in_progress) [or 403 -> Commit Status pending]
            WRK->>WRK: createJobWorkspace() in os.tmpdir()

            WRK->>SF: docker run --rm (bridge + DNS 8.8.8.8/1.1.1.1)
            SF->>GH: GET /repos/{owner}/{repo}/tarball/{baseSha & headSha}
            SF->>SF: Stream extract via GNU tar into base/ & head/
            SF-->>WRK: Exit 0

            WRK->>SR: docker run --rm --network none --user 10001:10001 /input:ro
            par Concurrent Offline Scans
                SR->>SR: opengrep scan (base & head)
                SR->>SR: trivy fs --offline-scan (base & head)
            end
            SR->>SR: Normalize findings + SHA-256 fingerprints + redact secrets
            SR-->>WRK: Write /out/results.json & Exit 0

            WRK->>ANA: calculateSecurityDelta(baseFindings, headFindings)
            WRK->>ANA: evaluateDeploymentGate(delta)
            WRK->>ANA: buildGitHubCheckPayload(headSha, delta, gate, jobId)
            WRK->>GH: PATCH /check-runs/{id} [or fallback: Commit Status + PR Comment]
            WRK->>WRK: workspace.cleanup() (finally block)
            WRK->>RDS: SET scan:result:{projectId}:{commitSha} EX 604800
            WRK->>RDS: EVAL Lua script (release lock if token matches)
            WRK-->>RMQ: channel.ack(msg)
        end
    end
```

> **Note on Mock Mode Workflow:** When `SANDBOX_MOCK_MODE=true` in `apps/worker`, the Docker steps bypass containers completely: `DockerSandboxRunner` writes two dummy `app.ts` files and outputs a hardcoded mock `ScanResult` containing 1 `high` finding (`mock.rule.missing_auth`) in `headFindings` and 0 in `baseFindings`, allowing pipeline, Redis cache/lock, delta, and GitHub feedback testing without Docker sandbox images.

---

## Section 6: Core Features and Implementation

### A. Backend and API

| Feature | What It Does | How It Works Internally | Source Files | Input / Output | Status |
|---|---|---|---|---|---|
| **Express Webhook Server** | Hosts HTTP endpoints and unwraps GitHub webhook payloads. | Initializes Express 5 (`express.json()`, `express.urlencoded({ extended: true })`), unwraps stringified `req.body.payload`, handles JSON `SyntaxError` with HTTP 400, mounts `/api/`. | `apps/api/src/server.ts`<br>`apps/api/src/modules/routes.ts` | Input: HTTP requests on port `4000`<br>Output: `200`/`202`/`400`/`404`/`500` JSON | **Complete** |
| **GitHub HMAC Verification Middleware** | Authenticates GitHub webhook deliveries. | Reads `X-Hub-Signature-256`, hashes `JSON.stringify(req.body)` with `GITHUB_APP_WEBHOOK_SECRET` via HMAC-SHA256, compares buffers using `crypto.timingSafeEqual`. Bypassed if secret is unset. | `apps/api/src/middleware/verify-github.ts` | Input: Request headers & parsed `req.body`<br>Output: `next()` or `401` JSON error | **Partial** *(Hashes re-serialized `req.body` instead of raw HTTP bytes)* |
| **GitHub Webhook Adapter** | Filters and normalizes GitHub events into canonical contracts. | Accepts `pull_request` (`opened`, `synchronize`, `reopened`), ignores `ping` and missing `repository`. Contains unreachable `push` logic after an early `return null` on line 74. | `apps/api/src/modules/webhooks/adapters/github.adapter.ts`<br>`apps/api/src/modules/webhooks/adapters/adapater.interface.ts` | Input: Express `Request`<br>Output: `NormalizedWebhookEvent \| null` | **Partial** *(PR implemented; `push` unreachable)* |
| **Vercel Webhook Integration** | Intended to ingest Vercel deployment events. | `vercelAdapter` normalizes `deployment` payload, but `POST /vercel` route is commented out in `webhooks.router.ts` and `verify-vercel.ts` is an empty file. | `apps/api/src/modules/webhooks/adapters/vercel.adapter.ts`<br>`apps/api/src/middleware/verify-vercel.ts`<br>`apps/api/src/modules/webhooks/webhooks.router.ts` | Input: Vercel webhook JSON<br>Output: Disabled | **Partial / Inactive** |
| **Configuration Loader** | Centralizes environment configuration. | Reads env vars into a `config` object (`port`, `host`, `databaseUrl`, `redisUrl`, `github.*`, `rabbitmq.*`). Note: `server.ts` and `worker.ts` load `.env` via `process.loadEnvFile` and modules like `redis.ts` read `process.env` directly. | `apps/api/src/config/index.ts` | Input: `process.env`<br>Output: `config` object | **Partial** *(Many fields unused)* |

### B. Message Queue & Redis Coordination

| Feature | What It Does | How It Works Internally | Source Files | Input / Output | Status |
|---|---|---|---|---|---|
| **RabbitMQ Topology & Broker Manager** | Manages AMQP connections, exchanges, queues, and DLQ bindings. | `QueueManager.start()` connects via `amqplib`, attaches a `return` listener for unroutable messages, asserts durable topic exchange `thirdeye.events`, direct DLX `thirdeye.dlx`, DLQ `thirdeye.failed_events_dlq` (key `failed`), and 3 durable queues (`deployments_queue`, `errors_queue`, `incidents_queue`). | `packages/queue/src/index.ts`<br>`docker-compose.yml` | Input: `RABBITMQ_URL`<br>Output: Initialized AMQP channel & topology | **Complete** |
| **Event Publisher** | Publishes normalized webhook events asynchronously. | `publishEvent()` serializes payload to JSON `Buffer` and calls `channel.publish(exchange, routingKey, buffer, { persistent: true, contentType: "application/json", timestamp, mandatory: true })`. | `packages/queue/src/index.ts`<br>`apps/api/src/modules/webhooks/webhooks.controller.ts` | Input: `routingKey`, `NormalizedWebhookEvent`<br>Output: `boolean` | **Complete** |
| **Consumer, Backpressure & DLQ Routing** | Consumes jobs with bounded concurrency and routes failed parses/uncaught errors to DLQ. | `createConsumer()` calls `channel.prefetch(prefetchCount)` (`WORKER_CONCURRENCY \|\| 5` in worker), parses JSON, awaits `consumerHandler`, calls `channel.ack(msg)` on success or `channel.reject(msg, false)` on thrown exception to route to `thirdeye.dlx`. | `packages/queue/src/index.ts`<br>`apps/worker/src/worker.ts` | Input: AMQP `ConsumeMessage`<br>Output: `ack` or `reject(false)` | **Partial** *(No retry counter/backoff; `deployment.processor.ts` catches pipeline errors and returns instead of throwing, bypassing DLQ on scan errors)* |
| **Redis Result Caching (Deduplication)** | Prevents re-scanning already-analyzed commits. | `deployment.processor.ts` checks `redis.get("scan:result:{projectId}:{commitSha}")`. On `SUCCESS`, stores `PipelineOutcome` JSON with `EX 604800` (7-day TTL). | `apps/worker/src/lib/redis.ts`<br>`apps/worker/src/processors/deployment.processor.ts`<br>`docker-compose.yml` | Input: `projectId`, `commitSha`<br>Output: Cached `PipelineOutcome` or scan skip | **Complete** *(On cache hit, skips scan without re-posting GitHub comment/status)* |
| **Redis Distributed Lock (Concurrency Guard)** | Prevents concurrent workers from scanning the same commit simultaneously. | `acquireLock(key, 150)` runs `redis.set(key, uuidToken, "EX", 150, "NX")`. `releaseLock(key, token)` executes atomic Lua script (`RELEASE_LOCK_LUA`) verifying token ownership before `DEL`. | `apps/worker/src/lib/redis.ts`<br>`apps/worker/src/processors/deployment.processor.ts` | Input: `lockKey`, `ttlSecond`<br>Output: Lock `token` or `null` | **Complete** |

### C. Security Analysis

| Feature | What It Does | How It Works Internally | Source Files | Input / Output | Status |
|---|---|---|---|---|---|
| **Two-Stage Docker Sandbox Orchestrator** | Separates networked code download from offline static scanning. | `DockerSandboxRunner` invokes `docker run --rm` via `execFile`. Stage 1 has bridge networking and DNS (`8.8.8.8`, `1.1.1.1`). Stage 2 runs with `--network none`, `--memory 2g`, `--cpus 2.0`, `--pids-limit 512`, `--user 10001:10001`, `--cap-drop ALL`, `--security-opt no-new-privileges:true`, `/input:ro`, and `/out`. Also supports `SANDBOX_MOCK_MODE=true`. | `apps/worker/src/sandbox/runner-client.ts`<br>`apps/worker/src/sandbox/job-manager.ts` | Input: `ScanJob`, `EphemeralWorkspace`<br>Output: Extracted code + `ScanResult` | **Complete** |
| **Source Snapshot Fetcher (Stage 1)** | Fetches `base` and `head` source trees from GitHub. | Parses `owner/repo` from `CLONE_URL`, downloads `https://api.github.com/repos/{owner}/{repo}/tarball/{sha}` concurrently for `BASE_SHA` and `HEAD_SHA` with 3 retries (`1500ms * attempt`), pipes stream to `tar -xz --strip-components=1`. | `apps/source-fetcher/src/index.ts`<br>`apps/source-fetcher/Dockerfile` | Input: Env vars (`CLONE_URL`, `BASE_SHA`, `HEAD_SHA`, `GITHUB_TOKEN`)<br>Output: `/workspace/base`, `/workspace/head` | **Complete** |
| **OpenGrep SAST Integration** | Scans JS/TS (and JSON/YAML for bearer regex) for 10 security anti-patterns. | Executes `opengrep scan --json --quiet --no-git-ignore --config /rules <dir>` (50MB maxBuffer, 120s timeout). Handles OpenGrep exit code `1` (findings present) via `err.stdout`. | `apps/scanner-runner/src/scanners/opengrep.scanner.ts`<br>`apps/scanner-runner/rules/security.yaml` | Input: `/input/base`, `/input/head`<br>Output: `SecurityFinding[]` (`category: "sast"`) | **Complete** *(Limited to 10 custom rules)* |
| **Trivy SCA & Secret Integration** | Scans dependency manifests/lockfiles for CVEs and files for secrets offline. | Executes `trivy fs --format json --skip-db-update --offline-scan --scanners vuln,secret <dir>` using DB pre-downloaded into the Docker image during `docker build`. | `apps/scanner-runner/src/scanners/trivy.scanner.ts`<br>`apps/scanner-runner/Dockerfile` | Input: `/input/base`, `/input/head`<br>Output: `SecurityFinding[]` (`dependency` & `secret`) | **Complete** |
| **Finding Normalization & Secret Redaction** | Unifies OpenGrep and Trivy outputs into canonical schema without leaking secrets. | `normalizeOpenGrepFindings` maps `ERROR→high`, `WARNING→medium`, `INFO→low`. `normalizeTrivyFindings` maps `CRITICAL/HIGH/MEDIUM/LOW` and redacts secrets (`first4***REDACTED***last2`, or `***REDACTED***` if `<8` chars). | `apps/scanner-runner/src/normalizer/opengrep.normalizer.ts`<br>`apps/scanner-runner/src/normalizer/trivy.normalizer.ts`<br>`packages/types/src/index.ts` | Input: Raw tool JSON<br>Output: `SecurityFinding[]` | **Complete** |
| **Custom TypeScript AST Engine** | Intended for framework-specific AST security rules. | `runAstAnalysis()` and `registeredRules` are empty `TODO` stubs returning `[]`. Not invoked by the worker or scanner. | `packages/analysis/src/ast/engine.ts`<br>`packages/analysis/src/ast/rules/index.ts` | Input: `filePath`, `fileContent`<br>Output: `[]` | **Planned / Stub** |

### D. Pull Request Analysis

| Feature | What It Does | How It Works Internally | Source Files | Input / Output | Status |
|---|---|---|---|---|---|
| **PR Scan Pipeline** | Coordinates end-to-end PR analysis from event to GitHub feedback. | `processDeploymentEvent` performs Redis cache/lock checks and builds `ScanJob`; `executeScanPipeline` creates Check Run, allocates workspace, runs Stage 1 & 2, validates `scanResult.status === "SUCCESS"`, computes delta & gate, publishes results, and cleans up workspace. | `apps/worker/src/processors/deployment.processor.ts`<br>`apps/worker/src/orchestrators/scan-pipeline.ts` | Input: `NormalizedWebhookEvent`<br>Output: `PipelineOutcome` + GitHub feedback | **Complete** |
| **Base vs. Head Comparison & Delta Classification** | Separates new PR regressions from existing debt and fixed issues. | Indexes `baseFindings` in a `Map<fingerprint, SecurityFinding>` and scans `headFindings` in $O(N+M)$ time to classify `new`, `worsened` (`headRank > baseRank`), `persistent`, and remaining unconsumed entries as `resolved`. | `packages/analysis/src/delta/index.ts` | Input: `baseFindings[]`, `headFindings[]`<br>Output: `SecurityDelta` | **Complete** |
| **Changed-File Extraction / Diff Parsing** | Intended to parse raw git diffs/hunks into changed files. | `parseDiff()` is a `TODO` stub returning `[]`; `github.service.ts` is a 1-line comment. PR scans run on full `base` and `head` tarballs instead of diff-filtered files. | `packages/analysis/src/diff/parser.ts`<br>`apps/worker/src/services/github.service.ts` | Input: `rawDiff`<br>Output: `[]` | **Planned / Stub** |
| **Deployment Gate Scoring** | Computes a deterministic `PASS` / `WARN` / `BLOCK` verdict. | Weights: `critical=10`, `high=5`, `medium=2`, `low=1`, `info=0`. Adds weights for `new` and `worsened`; subtracts `min(weight, 2)` per `resolved` (floored at `0`). `BLOCK` on any `critical`/`high` in `new` or `worsened`; `WARN` on any `medium` in `new` or `score >= 4`; else `PASS`. | `packages/analysis/src/scorer/index.ts` | Input: `SecurityDelta`<br>Output: `GateDecision` | **Complete** |
| **GitHub Check Runs & PAT Fallback** | Publishes scan status, Markdown dashboard, and annotations to GitHub. | `buildGitHubCheckPayload` creates up to 50 annotations (`failure`/`warning`/`notice`) and Markdown summary (top 20 regressions, top 10 resolved). `GitHubChecksClient` tries `/check-runs`; on `HTTP 403` (PAT) or null ID, falls back to Commit Status (`/statuses/:sha`) + PR Comment (`/issues/:pr/comments`). | `packages/analysis/src/formatter/github-check.ts`<br>`apps/worker/src/services/github-checks.client.ts` | Input: `headSha`, `SecurityDelta`, `GateDecision`, `prNumber`<br>Output: GitHub Check Run or Status + Comment | **Complete** *(GitHub App JWT auth itself is not implemented; PAT fallback is active)* |

### E. Finding Management

| Feature | What It Does | How It Works Internally | Source Files | Input / Output | Status |
|---|---|---|---|---|---|
| **Stable Finding Fingerprinting** | Prevents line-shift false positives across commits. | `generateFingerprint()` normalizes path separators (`\` → `/`), strips `/input/(base|head)/`, collapses whitespace in the snippet, and computes `SHA-256("${ruleId}:${normalizedPath}:${sanitizedSnippet}")`. | `apps/scanner-runner/src/normalizer/fingerprint.ts` | Input: `ruleId`, `filePath`, `evidenceSnippet`<br>Output: 64-char hex SHA-256 | **Complete** |
| **Finding Persistence & History** | Intended to persist repositories, scans, and detailed findings in PostgreSQL. | `packages/database/src/index.ts` only contains `export {};`. No ORM, SQL driver, schema, or repository layer exists. Only the lightweight `PipelineOutcome` summary (`status`, `verdict`, `score`) is cached in Redis for 7 days; detailed findings exist only in worker logs and ephemeral `/out/results.json`. | `packages/database/src/index.ts`<br>`apps/worker/src/processors/deployment.processor.ts` | N/A | **Planned / Stub** |

---

## Section 7: Important Technical Concepts

### 1. Static Application Security Testing (SAST)
- **What it means:** Analyzing source code at rest (without compiling or executing the application) to detect security vulnerabilities and insecure coding patterns.
- **Why it matters:** Catches flaws like `eval()`, shell injection, XSS sinks, and SQL concatenation early in the SDLC before code runs in production.
- **How ThirdEye uses it:** Runs OpenGrep inside the air-gapped `thirdeye-scanner-runner` container using 10 custom rules in `apps/scanner-runner/rules/security.yaml`.
- **Status:** **Implemented** (for the 10 defined JS/TS/JSON/YAML rules).

### 2. Static Code Analysis vs. Software Composition Analysis (SCA)
- **What it means:** Static code analysis inspects first-party source code; SCA inspects third-party package manifests and lockfiles (e.g., `package-lock.json`, `pnpm-lock.yaml`) against vulnerability databases (CVEs).
- **Why it matters:** Modern apps inherit most of their code from open-source dependencies; securing only first-party code misses known vulnerable packages.
- **How ThirdEye uses it:** Combines OpenGrep (first-party SAST) with Trivy (`--scanners vuln,secret`) for third-party dependency CVEs and secret detection.
- **Status:** **Implemented**.

### 3. Abstract Syntax Trees (AST)
- **What it means:** A tree representation of the syntactic structure of source code produced by a parser, enabling structural matching and control/data-flow inspection rather than fragile plain-text regex matching.
- **Why it matters:** AST-aware rules ignore comments/formatting differences and can match code semantics (e.g., distinguishing a literal string from a variable concatenated into a SQL query).
- **How ThirdEye relates to it:**
  - *Indirectly via OpenGrep:* OpenGrep internally uses tree-sitter/AST pattern matching for structural rules in `security.yaml` (except the `pattern-regex` rule).
  - *Direct custom AST engine:* `packages/analysis/src/ast/engine.ts` and `rules/index.ts` are **empty `TODO` stubs** (`return []`) and do **not** implement custom TypeScript Compiler API AST analysis.
- **Status:** **Not implemented directly in ThirdEye's own TypeScript code** (stub only; relevant as a future concept).

### 4. Producer–Consumer Architecture & Message Queues
- **What it means:** An architectural pattern where a producer enqueues work items into a broker and decoupled worker consumers pull and execute them independently.
- **Why it matters:** Prevents slow tasks (downloading tarballs, running Docker scanners for 10–60+ seconds) from blocking HTTP webhook endpoints and risking GitHub's webhook timeout.
- **How ThirdEye uses it:** `apps/api` (producer) publishes normalized events to RabbitMQ (`thirdeye.events` → `deployments_queue`) and immediately returns `HTTP 202`; `apps/worker` (consumer) processes jobs asynchronously.
- **Status:** **Implemented**.

### 5. Asynchronous Processing & Backpressure
- **What it means:** Executing long-running tasks out-of-band from the request thread while bounding how many concurrent jobs a worker accepts (`prefetch`).
- **Why it matters:** Without bounded prefetch, a burst of 100 PR webhooks could spawn 200 Docker containers simultaneously and exhaust host RAM/CPU.
- **How ThirdEye uses it:** RabbitMQ `channel.prefetch(WORKER_CONCURRENCY || 5)` limits unacknowledged messages held by a worker instance.
- **Status:** **Implemented**.

### 6. Idempotent Deduplication & Distributed Locking (Redis `SET NX` + Lua)
- **What it means:** Ensuring duplicate or simultaneous events for the same commit do not run redundant scans (`scan:result:{projectId}:{commitSha}` cache), and using an atomic mutual-exclusion lock (`SET key token EX ttl NX`) with token-checked Lua deletion so concurrent workers cannot race on the same commit or delete another worker's lock after TTL expiry.
- **Why it matters:** GitHub frequently fires multiple events for a single PR commit (or retries webhooks), and simple `GET` + `DEL` locks are vulnerable to race conditions if a slow scan outlives the lock TTL.
- **How ThirdEye uses it:** Implemented in `apps/worker/src/lib/redis.ts` and `deployment.processor.ts` using `ioredis`, `randomUUID()`, `150s` lock TTL, `604800s` (7-day) cache TTL, and `RELEASE_LOCK_LUA`.
- **Status:** **Implemented**.

### 7. RabbitMQ Acknowledgements (`ack` / `reject`) & Dead-Letter Exchange (DLX)
- **What it means:** Explicit consumer confirmation signals telling RabbitMQ whether a message was processed successfully (`ack`) or failed (`reject`/`nack`). Unrecoverable rejections (`requeue: false`) can be routed by RabbitMQ to a Dead-Letter Exchange and Dead-Letter Queue (DLQ).
- **Why it matters:** Prevents silent message loss on crashes while avoiding infinite retry loops for malformed "poison" messages.
- **How ThirdEye uses it:** Configured in `packages/queue/src/index.ts` (`thirdeye.dlx` → `thirdeye.failed_events_dlq`). *Caveat:* Because `deployment.processor.ts` catches pipeline errors and logs them without rethrowing, RabbitMQ currently receives `ack` even when Docker/scanner failures occur; DLQ routing only triggers on JSON parse errors or uncaught exceptions (such as Redis errors outside the inner `try/catch`).
- **Status:** **Partially implemented** (broker topology & wrapper complete; processor error swallowing prevents DLQ trigger on scan failures).

### 8. GitHub Webhooks & HMAC Signature Verification
- **What it means:** HTTP callbacks sent by GitHub on repository events, signed with a shared secret using HMAC-SHA256 (`X-Hub-Signature-256`).
- **Why it matters:** Allows ThirdEye to react in real time to PR updates while verifying that requests genuinely originated from GitHub.
- **How ThirdEye uses it:** Handled by `POST /api/webhooks/github` and `verifyGitHubWebHook` (`crypto.timingSafeEqual`).
- **Status:** **Implemented** (with caveat: hashes `JSON.stringify(req.body)` rather than raw HTTP payload bytes, and skips verification if `GITHUB_APP_WEBHOOK_SECRET` is unset).

### 9. GitHub Check Runs & Commit Status Fallback
- **What it means:** GitHub Check Runs (`/check-runs`) provide rich CI/CD status cards, Markdown summaries, and inline diff annotations (requiring GitHub App authentication). Commit Statuses (`/statuses/:sha`) + PR comments provide simpler pass/fail checks compatible with Personal Access Tokens (PATs).
- **Why it matters:** Surfaces security gate verdicts directly on the PR merge screen.
- **How ThirdEye uses it:** `GitHubChecksClient` attempts Check Runs first and automatically falls back to Commit Status + PR Comment on `HTTP 403`.
- **Status:** **Implemented** (GitHub App JWT generation itself is not implemented; PAT fallback is the active path).

### 10. Base / Head Differential Comparison & Finding Lifecycle
- **What it means:** Scanning both the target branch commit (`baseSha`) and the PR branch commit (`headSha`), then computing the set difference to classify findings as `new`, `worsened`, `persistent`, or `resolved`.
- **Why it matters:** Isolates regressions introduced *by the PR itself*, preventing legacy debt from blocking unrelated feature work while rewarding fixes.
- **How ThirdEye uses it:** `source-fetcher` downloads both revisions; `scanner-runner` scans both; `calculateSecurityDelta()` computes the 4 states per PR run in memory. Long-term cross-PR historical tracking in PostgreSQL is **not** implemented yet.
- **Status:** **Implemented per-run (in-memory); Historical PostgreSQL persistence Not Implemented**.

### 11. Docker Containerization & Air-Gapped Sandboxing
- **What it means:** Packaging processes with isolated namespaces, cgroups, filesystems, capabilities, and network stacks.
- **Why it matters:** Untrusted repository code or vulnerable static-analysis parsers cannot exfiltrate `GITHUB_TOKEN`, modify host files, or fork-bomb the worker.
- **How ThirdEye uses it:** Two-stage container isolation: `thirdeye-source-fetcher` (networked, no scanners) and `thirdeye-scanner-runner` (`--network none`, `--cap-drop ALL`, `--user 10001:10001`, read-only mount `/input:ro`, `--memory 2g`, `--cpus 2.0`, `--pids-limit 512`).
- **Status:** **Implemented**.

---

## Section 8: Implementation Highlights

1. **Zero-Trust Compartmentalized Two-Stage Sandboxing (`apps/worker/src/sandbox/runner-client.ts`, `apps/source-fetcher/`, `apps/scanner-runner/`):**
   Instead of cloning and scanning inside the worker process, ThirdEye physically separates **credentialed network access** (Stage 1: `source-fetcher` with `GITHUB_TOKEN` and DNS) from **untrusted code parsing** (Stage 2: `scanner-runner` with `--network none`, zero tokens, non-root UID `10001`, `--cap-drop ALL`, `no-new-privileges:true`, CPU/memory/PID cgroups, and read-only `/input:ro`). Even if a malicious repo exploits a scanner parser, it has no network path to exfiltrate secrets and cannot modify source files.

2. **Redis Deduplication & Atomic Lua Distributed Locking (`apps/worker/src/lib/redis.ts`, `deployment.processor.ts`):**
   Prevents wasted container runs and concurrency races across workers using a 7-day result cache (`scan:result:{projectId}:{commitSha}`) and an atomic `SET ... EX 150 NX` mutex with a cryptographic UUID owner token verified via a server-side Lua script (`RELEASE_LOCK_LUA`) on release.

3. **Air-Gapped Pre-Baked Scanner Image (`apps/scanner-runner/Dockerfile`):**
   Trivy's vulnerability database (`trivy image --download-db-only`), OpenGrep's standalone musl binary, and `/rules/security.yaml` are baked into the container image at build time, allowing Trivy (`--skip-db-update --offline-scan`) and OpenGrep to execute completely offline at runtime.

4. **Streaming Tarball Acquisition Without Full Git History (`apps/source-fetcher/src/index.ts`):**
   Rather than running `git clone` (which downloads full commit history), Stage 1 streams GitHub's tarball endpoint directly through `Readable.fromWeb` into GNU `tar -xz --strip-components=1` concurrently for `base` and `head`, with 3-attempt retry backoff.

5. **Line-Drift-Resilient Fingerprinting & $O(N+M)$ Delta Engine (`apps/scanner-runner/src/normalizer/fingerprint.ts`, `packages/analysis/src/delta/index.ts`):**
   Hashing `ruleId + normalizedPath + whitespaceNormalizedSnippet` avoids false `new` alerts when developers insert or delete unrelated lines above an existing vulnerability, and `Map`-based comparison classifies findings in linear $O(N+M)$ time.

6. **Secret Redaction Before Persistence/Reporting (`apps/scanner-runner/src/normalizer/trivy.normalizer.ts`):**
   Trivy secret matches are passed through `redactSecret()` (`first4***REDACTED***last2` or `***REDACTED***`) *before* being stored in `results.json` or sent in GitHub PR comments/logs.

7. **Deterministic Risk Scoring & Dual-Channel GitHub Reporting (`packages/analysis/src/scorer/index.ts`, `apps/worker/src/services/github-checks.client.ts`):**
   The policy gate balances strict regression blocking (`BLOCK` on any `critical`/`high` regression) with resolution incentives (deducting up to 2 points per resolved finding), while `GitHubChecksClient` gracefully degrades from GitHub Checks API to Commit Status + PR Comments when running with a standard PAT.

---

## Section 9: Testing and Results

A rigorous inspection of the repository reveals the following factual testing status:

| Area | Repository Evidence | Verified Status & Details |
|---|---|---|
| **Automated Unit / Integration Tests** | Searched entire repository (`apps/*`, `packages/*`). | **None implemented.** No `*.test.ts`, `*.spec.ts`, Jest, Vitest, or Node test runner scripts exist in any `package.json`. |
| **Performance Benchmark Suite** | `README.md` lines 205–223 mention `scripts/benchmark.ts` and `pnpm benchmark`. | **Not present in repository.** `scripts/` directory does not exist, and `package.json` has no `benchmark` script. No `benchmark-results.json`, `benchmark-report.md`, or `benchmark-results.csv` files exist. |
| **Mock / Dry-Run Pipeline Mode** | Implemented in `apps/worker/src/sandbox/runner-client.ts` (lines 40–46, 68–101). | **Implemented.** Setting `SANDBOX_MOCK_MODE=true` simulates `fetchSources` (writing `app.ts` to `base/` and `head/`) and `runScanners` (writing `/out/results.json` with 1 `high` mock finding `mock.rule.missing_auth`), enabling end-to-end verification of `api` → `RabbitMQ` → `Redis` → `worker` → `analysis` → `GitHub` without Docker sandbox execution. |
| **Manual Webhook Simulation** | Documented in `README.md` lines 177–201. | **Documented.** Provides a PowerShell `Invoke-RestMethod` payload targeting `http://localhost:4000/api/webhooks/github` with `X-GitHub-Event: pull_request`. |
| **Test Coverage & Runtime Metrics** | Checked all files and build metadata. | **No verified test coverage percentages, scan latency measurements, or benchmark results exist in the repository.** *(Note: `REDIS_GUIDE.md` cites an illustrative "~40%" figure as an example interview talking point, not as a measured benchmark from this repo.)* |

> **Guidance for Presenter:** Do not claim automated test coverage or quote latency/benchmark numbers in the PPT or viva unless you personally run a live test/demonstration and record those exact measurements beforehand.

---

## Section 10: Current Limitations

Every limitation below is directly verified from the source code:

1. **Incomplete GitHub App Authentication:**
   `apps/api/src/config/index.ts` and `.env.example` define `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_APP_CLIENT_ID`, and `GITHUB_APP_CLIENT_SECRET`, and `github.adapter.ts` captures `installationId`, but **no GitHub App JWT signing or installation access token exchange is implemented**. Only static `GITHUB_TOKEN` (PAT) authentication is used, meaning the Checks API (`/check-runs`) returns `HTTP 403` with a PAT and falls back to Commit Status + PR comments.
2. **Webhook Signature Verification Limitations (`apps/api/src/middleware/verify-github.ts`):**
   - Computes HMAC over `JSON.stringify(req.body)` instead of the raw unparsed HTTP request body bytes (`req.rawBody`). Differences in JSON formatting, key ordering, or `application/x-www-form-urlencoded` wrapping can cause valid GitHub signatures to fail verification.
   - If `GITHUB_APP_WEBHOOK_SECRET` is empty/unset, signature verification is bypassed completely (`return next()`).
3. **Limited Language & SAST Rule Coverage:**
   - `apps/scanner-runner/rules/security.yaml` contains **only 10 custom OpenGrep rules** targeting JavaScript/TypeScript (`javascript, typescript, js, ts`), plus one bearer-token regex rule covering `json` and `yaml`. Python, Java, Go, C/C++, PHP, Ruby, and framework-specific authorization/IDOR rules are not covered by the SAST rule pack.
   - No taint-tracking or inter-procedural dataflow analysis rules are configured; rules rely on local syntactic patterns and regex, which can produce false positives and false negatives.
4. **No Custom AST Engine or Diff-Scoped Scanning:**
   - `packages/analysis/src/ast/engine.ts` (`runAstAnalysis`) and `packages/analysis/src/diff/parser.ts` (`parseDiff`) are unimplemented stubs returning `[]`.
   - Every PR scans the entire `base` and `head` tarballs rather than filtering to changed files, increasing scan time on large repositories.
5. **Unreachable Push Handler & Disabled Vercel Integration:**
   - In `apps/api/src/modules/webhooks/adapters/github.adapter.ts` (lines 73–74), an early `return null;` makes the entire `if (event === "push")` block unreachable.
   - In `apps/api/src/modules/webhooks/webhooks.router.ts`, the `/vercel` route is commented out, and `apps/api/src/middleware/verify-vercel.ts` is empty.
   - `errors_queue` and `incidents_queue` are declared in `QueueManager` but have no consumers.
6. **Worker Error Handling Bypasses Dead-Letter Queue (DLQ):**
   - `processDeploymentEvent` (`apps/worker/src/processors/deployment.processor.ts` lines 76–78) catches errors from `executeScanPipeline` and logs them without rethrowing. Consequently, `QueueManager.createConsumer` calls `channel.ack(msg)` even when a scan fails, preventing `channel.reject(msg, false)` from routing failed scan jobs to `thirdeye.failed_events_dlq`. Also, no retry count (`x-death`) or transient backoff is implemented in RabbitMQ consumers.
7. **Cache Hit Does Not Re-Report to New PRs & Lock TTL Edge Case:**
   - On a Redis cache HIT (`deployment.processor.ts` lines 43–47), the worker logs and returns early without posting a Commit Status or PR comment—so if a commit was previously scanned on another PR or branch, a new PR for that same `commitSha` won't receive a GitHub status/comment from the cache hit.
   - Lock TTL is fixed at `150` seconds (`acquireLock(lockKey, 150)`), whereas `ScanJob.timeoutMs` is `1,200,000` ms (20 minutes). If a large repository takes longer than 150 seconds, the lock expires while the scan is still running (handled safely on release by `RELEASE_LOCK_LUA`, though another worker could start a parallel scan after 150s).
8. **No PostgreSQL Persistence Layer (`packages/database` is Empty):**
   - Despite `postgres` in `docker-compose.yml`, `packages/database/src/index.ts` is `export {};`. Detailed `SecurityFinding[]` records, repositories, and historical trends are **not** stored in PostgreSQL; Redis only caches `{ status, verdict, score }` for 7 days.
9. **No API Rate Limiting:**
   - No Express rate-limiting middleware is configured on `apps/api`.
10. **Scalability & Host Docker Coupling:**
    - `DockerSandboxRunner` shells out directly to the host `docker` CLI (`execFile('docker', ...)`) and mounts `os.tmpdir()` host paths. Scaling workers horizontally across separate hosts requires Docker socket/daemon access and local temp storage on each worker node.
    - Because `source-fetcher` uses `api.github.com/.../tarball/{sha}`, GitHub-hosted repositories are assumed; non-GitHub Git hosts are unsupported.
11. **Local Webhook Exposure & Testing Gaps:**
    - Real GitHub webhooks require a publicly reachable HTTPS URL (e.g., via `ngrok` or `smee.io`) to reach `localhost:4000`.
    - No automated unit, integration, or benchmark test suite exists in the codebase.

---

## Section 11: Future Scope

All items below are **NOT CURRENTLY IMPLEMENTED** in ThirdEye:

1. **Complete GitHub App Authentication & Automated Repo Onboarding *(NOT CURRENTLY IMPLEMENTED)*:**
   Implement JWT signing with `GITHUB_APP_ID` / `GITHUB_APP_PRIVATE_KEY` to exchange `installationId` for short-lived installation tokens. *Benefit:* Enables native GitHub Check Runs with inline diff annotations (`PATCH /check-runs`) and private repo access without static user PATs.
2. **Database Persistence & Historical Analytics *(NOT CURRENTLY IMPLEMENTED)*:**
   Implement PostgreSQL schema and ORM/query client in `packages/database` to persist repositories, `ScanJob` runs, `SecurityFinding` records, and `SecurityDelta` history. *Benefit:* Enables trend tracking, audit logs, and dashboard queries.
3. **Functional Next.js Web Dashboard (`apps/web`) *(NOT CURRENTLY IMPLEMENTED)*:**
   Replace the placeholder `apps/web/app/page.tsx` with authenticated views showing scan history, PR gate decisions, finding details, and repository posture.
4. **Cache Replay to GitHub & Lock Heartbeat Extension *(NOT CURRENTLY IMPLEMENTED)*:**
   Store full `GitHubCheckPayload` (or summary) in Redis so cache hits can still post Commit Statuses/PR comments on new PRs, and renew lock TTLs during long scans.
5. **API Rate Limiting *(NOT CURRENTLY IMPLEMENTED)*:**
   Add token-bucket or sliding-window rate limiting on `apps/api` (using Express middleware or Redis sorted sets as outlined in `REDIS_GUIDE.md` Phase 4).
6. **Custom TypeScript AST Engine & Diff-Scoped Scanning *(NOT CURRENTLY IMPLEMENTED)*:**
   Implement `packages/analysis/src/ast/engine.ts` (TypeScript Compiler API) and `packages/analysis/src/diff/parser.ts` (unified diff hunk parsing). *Benefit:* Enables framework-aware authorization/IDOR checks and faster scans focused on modified files.
7. **Expanded Language & Rule Coverage *(NOT CURRENTLY IMPLEMENTED)*:**
   Add OpenGrep rule packs for Python, Java, Go, and framework-specific OWASP Top 10 patterns (SQLi, SSRF, broken access control).
8. **Worker Retry Policies & Effective DLQ Recovery *(NOT CURRENTLY IMPLEMENTED)*:**
   Propagate transient/fatal scan errors properly in `deployment.processor.ts` so RabbitMQ routes failures to `thirdeye.failed_events_dlq`, add bounded retries with exponential backoff, and preserve raw HTTP body buffers in `verify-github.ts` for exact HMAC validation.
9. **Push Event Scanning, Vercel Integration & Incident Correlation *(NOT CURRENTLY IMPLEMENTED)*:**
   Fix the unreachable `push` branch in `github.adapter.ts`, implement `verify-vercel.ts`, enable `/api/webhooks/vercel`, and build consumers for `errors_queue` and `incidents_queue`.
10. **Automated Test & Benchmark Suite *(NOT CURRENTLY IMPLEMENTED)*:**
    Add unit tests (delta engine, scorer, normalizers, adapters), integration tests (API + RabbitMQ + Redis + mock runner), and reproducible benchmark scripts (`scripts/benchmark.ts`).
11. **Post-Gate AI Semantic Triage & Remediation *(NOT CURRENTLY IMPLEMENTED)*:**
    As outlined in `architecture.md` (Milestone 5), run asynchronous LLM-based reachability triage and patch suggestion *after* the fast deterministic gate without delaying CI verdicts.

---

## Section 12: Local Demonstration Guide

> **Note:** No `git` or `docker` commands were executed during documentation preparation; commands below are taken verbatim from `package.json`, `README.md`, `docker-compose.yml`, and `.env.example`.

### 1. Prerequisites
- **Node.js** `>= 20` (verified local environment: `v22.17.1`)
- **pnpm** `>= 9` (`packageManager`: `pnpm@9.15.0`)
- **Docker Desktop** (Linux containers enabled; required for RabbitMQ, Redis, and sandbox containers)
- **Optional (for live GitHub PR feedback):** A GitHub Personal Access Token (`GITHUB_TOKEN`)

### 2. Installation & Environment Setup
1. Install dependencies across the monorepo:
   ```powershell
   pnpm install
   ```
2. Create `.env` from `.env.example`:
   ```powershell
   Copy-Item .env.example .env
   ```
3. Configure key environment variables in `.env`:
   - `RABBITMQ_URL=amqp://thirdeye:thirdeye@localhost:5672`
   - `REDIS_URL=redis://localhost:6379` *(defaults to `redis://localhost:6379` in `redis.ts` if omitted)*
   - `API_PORT=4000`
   - `API_HOST=0.0.0.0`
   - `WORKER_CONCURRENCY=5`
   - `GITHUB_TOKEN=<your_token>` *(optional for mock mode; required for private repos and posting GitHub status/comments)*
   - `GITHUB_APP_WEBHOOK_SECRET=` *(leave empty during local `Invoke-RestMethod` simulation to bypass HMAC check, or sign requests if set)*
   - `SANDBOX_MOCK_MODE=true` *(optional: set in worker environment to test pipeline without building/running Docker sandboxes)*

### 3. Start Infrastructure Services (RabbitMQ & Redis)
Start RabbitMQ and Redis using Docker Compose (`apps/worker` requires both at startup):
```powershell
docker compose up -d rabbitmq redis
```
- RabbitMQ AMQP port: `5672`
- RabbitMQ Management UI: `http://localhost:15672` (default user/pass: `thirdeye` / `thirdeye`)
- Redis port: `6379`

### 4. Build Sandbox Docker Images (Required for Real Scans)
When `SANDBOX_MOCK_MODE` is **not** `true`, build both sandbox images from the repository root:
```powershell
docker build -f apps/source-fetcher/Dockerfile -t thirdeye-source-fetcher:latest .
docker build -f apps/scanner-runner/Dockerfile -t thirdeye-scanner-runner:latest .
```

### 5. Build & Start Application Services
Optionally compile TypeScript across all packages:
```powershell
pnpm build
```
Open two terminals in the repository root:
- **Terminal 1 (Background Worker):**
  ```powershell
  pnpm dev:worker
  ```
  *(Expected startup logs: `[Redis] Connected successfully to redis server.`, `[ThirdEye Worker] Redis Ping response: PONG`, and `Connected to RabbitMQ`.)*
- **Terminal 2 (API Gateway):**
  ```powershell
  pnpm dev:api
  ```

### 6. Health Checks & Verification
- **API check:** Send `GET http://localhost:4000/api/` → expected response: `Hello World!`.
- **RabbitMQ check:** Open `http://localhost:15672` and confirm exchange `thirdeye.events`, queue `deployments_queue`, and DLQ `thirdeye.failed_events_dlq` exist.
- **Redis check:** Worker startup prints `Redis Ping response: PONG`.

### 7. Triggering a Local Analysis (Without Public Deployment)
Simulate a GitHub Pull Request webhook locally using PowerShell:
```powershell
$payload = @{
    action = "opened"
    repository = @{
        id = 101
        name = "react"
        full_name = "facebook/react"
        clone_url = "https://github.com/facebook/react.git"
        default_branch = "main"
    }
    pull_request = @{
        number = 1
        title = "Demo Security Scan"
        user = @{ login = "demo-user" }
        base = @{ ref = "main"; sha = "main" }
        head = @{ ref = "main"; sha = "main" }
    }
} | ConvertTo-Json -Depth 5

Invoke-RestMethod -Uri "http://localhost:4000/api/webhooks/github" `
  -Method Post `
  -Headers @{ "X-GitHub-Event" = "pull_request"; "X-GitHub-Delivery" = "demo-delivery-001" } `
  -Body $payload `
  -ContentType "application/json"
```
*(Tip: Triggering the exact same `Invoke-RestMethod` payload a **second time** demonstrates Redis deduplication: `[Cache] HIT for commit ... — skipping duplicate scan.`)*

### 8. Inspecting Results & Expected Output
- **API Terminal:** Logs `[GitHubAdapter] Ingested PR #1 [opened] ...` and `[API] Enqueued deployment.github.pull_request ... -> 202 Accepted`, returning `{ "received": true, "status": "queued", "eventId": "..." }`.
- **Worker Terminal:** Logs `[Webhook] PR #1`, workspace/sandbox execution, `[Pipeline] Scanned ...`, `[Verdict] Gate: ...`, `[Cache] SAVED result for commit ... (TTL: 7d).`, and on a repeat request `[Cache] HIT for commit ... — skipping duplicate scan.`.
- **GitHub PR (if `GITHUB_TOKEN` has write permission on target repo):** Displays Commit Status (`success`/`failure`) and a formatted Markdown summary comment on the PR.

### 9. Local vs. Publicly Accessible Features
- **Works 100% locally (no public deployment needed):** Express webhook endpoint, RabbitMQ queuing & DLQ, Redis caching & distributed locks, `SANDBOX_MOCK_MODE=true` pipeline, real Docker `source-fetcher` + `scanner-runner` scanning against any public GitHub repo (or private repo with `GITHUB_TOKEN`), delta calculation, and console gate verdicts.
- **Requires public webhook tunnel (e.g., `ngrok` / `smee.io`) or public hosting:** Receiving *live* automatic webhooks directly from GitHub when a developer pushes to a PR on github.com.

### 10. Troubleshooting
- **Worker exits at startup with Redis connection error:** `worker.ts` calls `await redis.connect()` and `await redis.ping()` at boot; ensure `docker compose up -d redis` is running on port `6379`.
- **API returns `401 Invalid GitHub webhook signature`:** Ensure `GITHUB_APP_WEBHOOK_SECRET` in `.env` matches the signature or is left empty for local unsigned test requests.
- **Worker fails to connect to RabbitMQ:** Verify `docker compose up -d rabbitmq` is healthy and `RABBITMQ_URL` uses `thirdeye:thirdeye@localhost:5672`.
- **`docker run` fails in worker:** Confirm Docker Desktop is running and both `thirdeye-source-fetcher:latest` and `thirdeye-scanner-runner:latest` were built. For quick pipeline demos without Docker images, set `SANDBOX_MOCK_MODE=true`.
- **`GitHubChecksClient` logs `HTTP 403`:** Expected when using a Personal Access Token instead of a GitHub App; the client automatically falls back to Commit Status + PR Comment.

---

## Section 13: PPT Preparation Reference

Recommended **16-slide** academic presentation deck tailored strictly to ThirdEye's actual implementation:

1. **Slide 1 — Title Slide**
   - *Key Points:* Project title (**ThirdEye**), subtitle (*Automated Differential Pull Request Security Analysis & Deployment Gating System*), student name, B.Tech CSE 7th-Semester Industrial Training / Project, guide/college details.
   - *Technical Details:* Built with TypeScript, Node.js, Express 5, RabbitMQ, Redis 7, Docker, OpenGrep, Trivy.
   - *Visual:* Clean project title banner / minimal architecture icon.
   - *Presenter Note:* Introduce ThirdEye as a DevSecOps backend system that automatically scans GitHub Pull Requests inside isolated containers and blocks security regressions before merge.

2. **Slide 2 — Project Introduction**
   - *Key Points:* What ThirdEye is; target users (developers/DevSecOps teams); scope (PR security scanning + gating for JS/TS & dependencies); non-AI deterministic rule-based engine.
   - *Technical Details:* Monorepo (`apps/api`, `apps/worker`, `apps/source-fetcher`, `apps/scanner-runner`, `packages/analysis`, `packages/queue`, `packages/types`).
   - *Visual:* High-level 4-box flow: `GitHub PR -> API + RabbitMQ -> Redis + Isolated Scanners -> Delta Gate & PR Feedback`.
   - *Presenter Note:* Emphasize that ThirdEye focuses on **net-new security regressions** rather than overwhelming developers with legacy alerts.

3. **Slide 3 — Problem Statement**
   - *Key Points:* Manual reviews miss security bugs; legacy scanners create alert fatigue; line-number shifts break naive diff comparisons; duplicate webhooks waste compute; running untrusted code on shared workers risks credential leaks.
   - *Technical Details:* Examples caught by ThirdEye rules: `eval()`, `child_process.exec()`, `dangerouslySetInnerHTML`, hardcoded JWT/Bearer secrets, SQL string concatenation, vulnerable dependencies.
   - *Visual:* Side-by-side comparison: *Naive Repo Scan (100 old alerts)* vs. *Differential PR Scan (1 new regression)*.
   - *Presenter Note:* Explain why "alert fatigue" causes teams to disable security checks, motivating differential base-vs-head analysis.

4. **Slide 4 — Objectives**
   - *Key Points:* (1) Non-blocking webhook ingestion, (2) Idempotent deduplication & concurrency guarding, (3) Zero-trust air-gapped scanning, (4) Line-drift-resilient finding comparison, (5) Deterministic risk gating (`PASS`/`WARN`/`BLOCK`) & GitHub PR feedback.
   - *Technical Details:* HTTP `202 Accepted` ingress, Redis `SET NX` + 7d cache, `--network none` scanner sandbox, SHA-256 fingerprinting, weighted severity scoring.
   - *Visual:* Bullet/icon grid mapping each objective to its module (`apps/api`, `redis.ts`, `scanner-runner`, `packages/analysis`, `worker`).
   - *Presenter Note:* Keep objectives concrete and tie each one to an implemented module.

5. **Slide 5 — Proposed Solution Overview**
   - *Key Points:* Event-driven pipeline separating ingestion, queuing, Redis coordination, source fetching, offline scanning, delta scoring, and GitHub reporting.
   - *Technical Details:* Combines SAST (OpenGrep) + SCA & Secrets (Trivy) + custom delta engine (`@thirdeye/analysis`) + Redis (`ioredis`).
   - *Visual:* Simplified end-to-end solution flowchart.
   - *Presenter Note:* Highlight that all scanning happens out-of-band so GitHub webhooks never time out and duplicate commits are skipped in milliseconds.

6. **Slide 6 — Technology Stack & Monorepo Structure**
   - *Key Points:* `pnpm` monorepo (`apps/*` and `packages/*`); TypeScript `5.9.3`, Node.js, Express `5.2.1`, RabbitMQ (`amqplib`), Redis 7 (`ioredis` `6.1.0`), Docker, OpenGrep, Trivy, GitHub REST APIs.
   - *Technical Details:* Shared `packages/types` guarantees compile-time contract safety between API producer, worker, and containers.
   - *Visual:* Monorepo folder tree diagram + concise tech stack table.
   - *Presenter Note:* Explain *why* a monorepo was chosen (atomic type updates across producer, worker, and containers without npm publishing overhead).

7. **Slide 7 — System Architecture**
   - *Key Points:* Exact implemented component topology from GitHub webhook to GitHub feedback.
   - *Technical Details:* Express (`:4000`) → RabbitMQ (`thirdeye.events` / `deployments_queue` / `thirdeye.dlx`) → Worker (`concurrency=5`) ↔ Redis (`:6379`) → Stage 1 & Stage 2 containers → Analysis → GitHub API.
   - *Visual:* Mermaid architecture diagram from Section 4 (implemented components only).
   - *Presenter Note:* Walk through the diagram left-to-right; explicitly note which auxiliary parts (Next.js UI, PostgreSQL persistence) are future milestones.

8. **Slide 8 — Backend API & Webhook Ingestion (`apps/api`)**
   - *Key Points:* `POST /api/webhooks/github`; JSON + URL-encoded payload unwrapping; HMAC-SHA256 verification (`crypto.timingSafeEqual`); event filtering (`opened`, `synchronize`, `reopened`).
   - *Technical Details:* Returns `200` for ignored events (`ping`, non-PR), `202` for queued PRs, `401` on invalid signature.
   - *Visual:* Request pipeline flow inside `apps/api`.
   - *Presenter Note:* Explain why `timingSafeEqual` is used (prevents timing side-channel attacks) and why `202 Accepted` signals async handoff.

9. **Slide 9 — RabbitMQ & Redis Coordination (`packages/queue`, `apps/worker`)**
   - *Key Points:* RabbitMQ topic exchange (`thirdeye.events`), durable queues, `prefetch` backpressure, DLX (`thirdeye.dlx`), PLUS Redis 7-day result cache (`scan:result:{projectId}:{commitSha}`) and distributed `SET EX 150 NX` mutex with atomic Lua release script.
   - *Technical Details:* Routing key `deployment.github.pull_request` → `deployments_queue`; default `WORKER_CONCURRENCY=5`; `RELEASE_LOCK_LUA` prevents accidental lock deletion after TTL expiry.
   - *Visual:* RabbitMQ → Worker ↔ Redis Cache/Lock decision flowchart.
   - *Presenter Note:* Explain the clean division of roles: RabbitMQ handles durable asynchronous job delivery, while Redis handles sub-millisecond deduplication and distributed locking.

10. **Slide 10 — Two-Stage Zero-Trust Sandboxing (`source-fetcher` & `scanner-runner`)**
    - *Key Points:* Strict privilege separation between Stage 1 (networked, token-scoped tarball fetcher) and Stage 2 (air-gapped `--network none`, non-root `10001:10001`, `--cap-drop ALL`, `/input:ro`, 2GB RAM, 2 CPUs).
    - *Technical Details:* Stage 1 streams GitHub tarballs through GNU `tar`; Stage 2 runs OpenGrep + offline Trivy concurrently on `base` and `head`.
    - *Visual:* Two-compartment security boundary diagram showing network/credential/permission isolation.
    - *Presenter Note:* Explain *why* keeping `GITHUB_TOKEN` out of the scanner container prevents code-execution exfiltration.

11. **Slide 11 — Security Analysis Engine (OpenGrep + Trivy)**
    - *Key Points:* OpenGrep SAST (10 rules covering RCE, XSS, secrets, CORS/TLS, weak crypto, SQLi) + Trivy SCA & Secret detection + normalization & secret redaction (`first4***REDACTED***last2`).
    - *Technical Details:* Canonical `SecurityFinding` schema (`fingerprint`, `ruleId`, `source`, `category`, `severity`, `location`, `evidence`, `remediation`).
    - *Visual:* Sample JSON transformation from raw scanner output → normalized `SecurityFinding`.
    - *Presenter Note:* Emphasize that Trivy DB and OpenGrep binaries are pre-cached in the Docker image so scans work with zero internet access.

12. **Slide 12 — Differential Delta & Finding Lifecycle (`packages/analysis`)**
    - *Key Points:* Stable SHA-256 fingerprint (`ruleId + path + snippet`); $O(N+M)$ `Map` comparison; 4 states (`new`, `worsened`, `persistent`, `resolved`); weighted deployment gate (`BLOCK` / `WARN` / `PASS`).
    - *Technical Details:* Weights: Critical=10, High=5, Medium=2, Low=1; Resolved credit = `min(weight, 2)`. `BLOCK` on any critical/high regression; `WARN` on medium or score $\ge 4$.
    - *Visual:* Base vs. Head Venn/set-partition diagram + Gate Decision Matrix table.
    - *Presenter Note:* Explain how hashing the snippet instead of line numbers solves line-drift false positives.

13. **Slide 13 — GitHub Feedback & Implementation Highlights**
    - *Key Points:* Dual-channel reporting: Check Runs API (GitHub App) with automatic `HTTP 403` fallback to Commit Status API + PR Markdown summary comment (PAT).
    - *Technical Details:* Up to 50 inline annotations, top 20 regressions table, top 10 resolved fixes, job ID footer.
    - *Visual:* Mockup/snippet of the generated Markdown PR gate table (`Analysis Summary` + `Regressions Introduced`).
    - *Presenter Note:* Highlight the practical engineering decision to support PAT fallback so the system works without full GitHub App hosting.

14. **Slide 14 — Demonstration, Testing & Current Status**
    - *Key Points:* Implemented pipeline verified via `SANDBOX_MOCK_MODE=true`, Redis cache-hit verification on repeat webhooks, and local PowerShell webhook triggers; honest disclosure that automated unit tests and performance benchmarks are not yet implemented.
    - *Technical Details:* Sequence of local demo (`docker compose up -d rabbitmq redis` → `pnpm dev:worker` → `pnpm dev:api` → `Invoke-RestMethod` twice to show Scan + Redis Cache Hit).
    - *Visual:* Implementation status summary badge table (`IMPLEMENTED` vs. `STUB / PLANNED`).
    - *Presenter Note:* Be transparent with faculty: show what runs end-to-end today and clearly state what remains stubbed.

15. **Slide 15 — Current Limitations & Future Scope**
    - *Key Points:* *Limitations:* PAT-only auth, 10 JS/TS SAST rules, no PostgreSQL persistence, full-tarball scan (no diff filtering), worker error swallowing bypasses DLQ, raw-body HMAC quirk, cache hit skips GitHub comment. *Future Scope:* GitHub App JWTs, PostgreSQL history, Next.js UI, TS AST engine, automated tests.
    - *Technical Details:* Cite actual stub modules (`packages/database`, `packages/analysis/src/ast`, `diff/parser.ts`, `apps/web`).
    - *Visual:* Two-column table: *Current Gaps* → *Planned Enhancements*.
    - *Presenter Note:* Faculty appreciate honest architectural self-critique paired with concrete remediation paths.

16. **Slide 16 — Conclusion & Q&A**
    - *Key Points:* Summary of ThirdEye's engineering contributions (async RabbitMQ queuing, Redis caching + Lua locking, zero-trust two-stage Docker sandboxes, $O(N+M)$ differential delta gating, GitHub workflow integration) and readiness for viva questions.
    - *Visual:* Clean closing slide.
    - *Presenter Note:* Reiterate the core value proposition in one sentence and invite questions.

---

## Section 14: Technical Viva Reference

1. **What is ThirdEye?**
   ThirdEye is an automated Pull Request security analysis and deployment gating system. It receives GitHub PR webhooks, deduplicates and locks jobs with Redis, runs offline SAST (OpenGrep) and SCA/secret scanning (Trivy) on both `base` and `head` commits inside isolated Docker containers, computes the security delta, and reports a `PASS`, `WARN`, or `BLOCK` verdict back to GitHub.

2. **Why was ThirdEye developed?**
   To catch security regressions introduced in Pull Requests automatically without overwhelming developers with pre-existing legacy alerts, without duplicating work on repeated webhooks, and without exposing sensitive tokens or host systems when scanning untrusted repository code.

3. **Is ThirdEye AI-powered?**
   No. The currently implemented pipeline is 100% deterministic and rule/database-driven (OpenGrep YAML rules, Trivy vulnerability/secret DB, SHA-256 fingerprinting, and weighted scoring). AI semantic triage (Gemini) is only a planned future milestone in design documents.

4. **Why did you choose TypeScript?**
   ThirdEye is a multi-app distributed system (`api`, `worker`, `source-fetcher`, `scanner-runner`, `analysis`, `queue`). TypeScript with `strict: true` and shared `@thirdeye/types` ensures that webhook events, `ScanJob` payloads, and `SecurityFinding` schemas remain consistent across all services at compile time.

5. **Why Node.js?**
   Node.js provides non-blocking I/O ideal for webhook ingestion, streaming tarball downloads (`Readable.fromWeb`), spawning CLI processes (`docker`, `opengrep`, `trivy` via `execFile`/`spawn`), native `fetch` for GitHub APIs, and `node:crypto` for HMAC, UUIDs, and SHA-256 hashing.

6. **Why Express.js (v5)?**
   Express (`5.2.1`) provides lightweight HTTP routing, built-in JSON and URL-encoded body parsing, clean middleware chaining (such as `verifyGitHubWebHook`), and straightforward error handling without unnecessary framework overhead.

7. **Why RabbitMQ instead of processing scans directly inside the Express API?**
   Downloading source tarballs and running Docker containers can take tens of seconds or minutes, which would block HTTP connections and exceed GitHub's webhook timeout. RabbitMQ decouples fast webhook acknowledgment (`HTTP 202`) from slow background scanning and buffers bursts safely.

8. **Why do you use BOTH RabbitMQ and Redis? Aren't they redundant?**
   No—they solve complementary problems. RabbitMQ provides **durable asynchronous job delivery** (queues, routing keys, consumer `prefetch`, `ack`, DLQ), whereas Redis provides **sub-millisecond ephemeral coordination**: 7-day result deduplication (`scan:result:{projectId}:{commitSha}`) and atomic distributed locking (`SET NX`) across workers.

9. **How does Redis prevent duplicate scans in ThirdEye?**
   In `apps/worker/src/processors/deployment.processor.ts`, before spawning any container, the worker checks `redis.get("scan:result:{projectId}:{commitSha}")`. If a result exists, it skips scanning immediately. On a successful scan, it caches the `PipelineOutcome` in Redis with a 7-day TTL (`604800` seconds).

10. **How does ThirdEye's Redis distributed lock prevent race conditions and unsafe lock deletion?**
    `acquireLock()` (`apps/worker/src/lib/redis.ts`) generates a unique `randomUUID()` token and executes `redis.set(lockKey, token, "EX", 150, "NX")`, ensuring only one worker wins the lock atomically. When releasing, `releaseLock()` runs an atomic Lua script (`RELEASE_LOCK_LUA`) that checks `redis.call("get", KEYS[1]) == ARGV[1]` before calling `DEL`, so a slow worker whose 150s lock expired cannot accidentally delete another worker's newer lock.

11. **How is RabbitMQ configured in ThirdEye (`packages/queue`)?**
    `QueueManager` uses `amqplib` to declare a durable topic exchange (`thirdeye.events`), a durable direct dead-letter exchange (`thirdeye.dlx`), a DLQ (`thirdeye.failed_events_dlq`), and three durable queues (`deployments_queue`, `errors_queue`, `incidents_queue`).

12. **What is the role of the background worker (`apps/worker`)?**
    At startup, the worker connects to Redis (`ping()`), connects to RabbitMQ, and consumes events from `deployments_queue` (bound to `deployment.#`). For each PR event, it checks Redis cache, acquires the Redis lock, creates a `ScanJob`, sets an initial GitHub status, manages the temporary disk workspace, invokes the two Docker sandboxes, runs the delta/gate engine, posts the final GitHub verdict, caches the outcome, and releases the lock/workspace.

13. **How does ThirdEye prevent the worker from being overwhelmed during webhook bursts?**
    It uses RabbitMQ consumer backpressure via `channel.prefetch(prefetchCount)`, configured by `WORKER_CONCURRENCY` (default `5`), capping how many unacknowledged jobs a worker handles concurrently.

14. **What happens when a RabbitMQ message is acknowledged (`ack`)?**
    Calling `channel.ack(msg)` tells RabbitMQ the consumer finished processing the message, so the broker permanently removes it from `deployments_queue`.

15. **What happens if a worker fails while processing a message?**
    In `QueueManager.createConsumer`, if `consumerHandler` throws an exception (or `JSON.parse` fails), `channel.reject(msg, false)` is called, routing the message to `thirdeye.dlx` → `thirdeye.failed_events_dlq` without infinite requeuing. *However, in the current code*, `processDeploymentEvent` catches errors from `executeScanPipeline` and logs them without rethrowing, which causes `QueueManager` to `ack` failed scan jobs rather than sending them to the DLQ—a known limitation to improve.

16. **What is SAST, and how does ThirdEye perform it?**
    SAST (Static Application Security Testing) analyzes source code at rest without executing it. ThirdEye performs SAST using OpenGrep (`opengrep scan --json --config /rules`) with 10 custom rules in `apps/scanner-runner/rules/security.yaml`.

17. **What is OpenGrep?**
    OpenGrep is an open-source static analysis engine (supporting Semgrep-style YAML rules) compiled as a standalone Linux musl binary inside `apps/scanner-runner/Dockerfile` to scan JS/TS/JSON/YAML files offline.

18. **What is Trivy, and what does it scan in ThirdEye?**
    Trivy (by Aqua Security) is an open-source security scanner. ThirdEye runs `trivy fs --offline-scan --scanners vuln,secret` to perform Software Composition Analysis (detecting CVEs in dependencies) and secret scanning (detecting leaked credentials).

19. **How does Trivy work without internet access inside the scanner container?**
    During `docker build` of `apps/scanner-runner/Dockerfile`, `trivy image --download-db-only` pre-populates the vulnerability database inside `/home/thirdeye/.cache`. At runtime, Trivy runs with `--skip-db-update --offline-scan`.

20. **Why does ThirdEye use TWO separate Docker containers instead of one?**
    To enforce compartmentalized zero-trust isolation. `source-fetcher` needs internet access and `GITHUB_TOKEN` to download repo tarballs, whereas `scanner-runner` parses untrusted repository code. Separating them lets `scanner-runner` run with `--network none` and zero credentials, preventing exfiltration if a parser is exploited.

21. **What Docker security hardening flags are applied to `scanner-runner`?**
    `--rm`, `--network none`, `--memory 2g`, `--cpus 2.0`, `--pids-limit 512`, `--user 10001:10001`, `--cap-drop ALL`, `--security-opt no-new-privileges:true`, and mounting the source directory read-only (`-v <workspace>:/input:ro`).

22. **How does `source-fetcher` acquire code without `git clone`?**
    It fetches GitHub's tarball endpoint (`https://api.github.com/repos/{owner}/{repo}/tarball/{sha}`) via `fetch` and pipes the HTTP web stream directly into `tar -xz -C <dir> --strip-components=1`, avoiding full `.git` history overhead.

23. **How does ThirdEye process a GitHub Pull Request end-to-end?**
    `POST /api/webhooks/github` → `verifyGitHubWebHook` → `githubAdapter.normalize` (filters `opened`/`synchronize`/`reopened`) → RabbitMQ `deployments_queue` → Redis cache check & `SET NX` lock → `executeScanPipeline` → Stage 1 tarball fetch (`base` & `head`) → Stage 2 offline OpenGrep + Trivy → `calculateSecurityDelta` → `evaluateDeploymentGate` → GitHub Check Run / Status + PR Comment → workspace cleanup → Redis 7d cache write & Lua lock release.

24. **What is a GitHub webhook, and how does ThirdEye handle URL-encoded vs. JSON webhooks?**
    A GitHub webhook is an HTTP POST notification triggered by repository events. GitHub can send `application/json` or `application/x-www-form-urlencoded` (where JSON is placed in `req.body.payload`). `apps/api/src/server.ts` parses both and unwraps `req.body.payload` via `JSON.parse`.

25. **How does webhook signature verification work in `apps/api`, and what is its current flaw?**
    `verifyGitHubWebHook` computes an HMAC-SHA256 digest using `GITHUB_APP_WEBHOOK_SECRET` and compares it against `X-Hub-Signature-256` with `crypto.timingSafeEqual`. Its current flaw is that it hashes `JSON.stringify(req.body)` instead of the raw HTTP request bytes, and skips verification if the secret is unset.

26. **What is a GitHub Check Run, and what happens if ThirdEye only has a Personal Access Token (PAT)?**
    A Check Run (`/repos/:owner/:repo/check-runs`) is a rich GitHub App API supporting `in_progress`/`completed` states, Markdown summaries, and inline diff annotations. A PAT lacks permission for Check Runs (`HTTP 403`), so `GitHubChecksClient` automatically falls back to the Commit Status API (`/statuses/:sha`) plus posting a PR comment (`/issues/:pr/comments`).

27. **How does base/head comparison work in `packages/analysis`?**
    `calculateSecurityDelta(baseFindings, headFindings)` loads `baseFindings` into a `Map` keyed by `fingerprint`. It then iterates `headFindings`: missing from `baseMap` → `new`; present with higher severity → `worsened`; present with same/lower severity → `persistent` (and deleted from `baseMap`). Anything left in `baseMap` at the end → `resolved`.

28. **What is the time complexity of ThirdEye's delta comparison?**
    $O(N + M)$, where $N$ is the number of `baseFindings` and $M$ is the number of `headFindings`, because `Map` insertion, lookup, and deletion are $O(1)$ average time.

29. **How are findings fingerprinted, and why does that prevent line-drift false positives?**
    `generateFingerprint()` computes `SHA-256(ruleId : normalizedPath : whitespaceNormalizedSnippet)`. Because line numbers are excluded from the hash, adding comments or code above an existing vulnerability does not change its fingerprint.

30. **How does ThirdEye prevent leaked secrets from appearing in `results.json` or PR comments?**
    `redactSecret()` in `trivy.normalizer.ts` masks matched secret strings to `first4***REDACTED***last2` (or `***REDACTED***` if length `< 8`) before constructing the `SecurityFinding` and computing its fingerprint.

31. **How does the Deployment Gate decide between `PASS`, `WARN`, and `BLOCK`?**
    `evaluateDeploymentGate` assigns weights (`critical=10`, `high=5`, `medium=2`, `low=1`, `info=0`) to `new` and `worsened` findings and subtracts `min(weight, 2)` per `resolved` finding (floored at `0`). Any `critical`/`high` in `new` or `worsened` produces `BLOCK`; any `medium` in `new` or `score >= 4` produces `WARN`; otherwise `PASS`.

32. **Does ThirdEye analyze only the git diff (changed files) of a PR?**
    Not yet. `packages/analysis/src/diff/parser.ts` (`parseDiff`) is currently a `TODO` stub returning `[]`. Currently, ThirdEye downloads and scans the full `base` and `head` repository snapshots.

33. **Does ThirdEye implement its own TypeScript Compiler API AST scanner?**
    Not yet. `packages/analysis/src/ast/engine.ts` (`runAstAnalysis`) and `rules/index.ts` are stub files returning `[]`. All implemented SAST scanning currently comes from OpenGrep.

34. **What security vulnerabilities do ThirdEye's OpenGrep rules currently detect?**
    10 rules across 6 groups in `apps/scanner-runner/rules/security.yaml`: `eval`/`Function` RCE, `child_process.exec` command injection, React `dangerouslySetInnerHTML`, DOM `document.write`/`innerHTML`, hardcoded JWT secrets, hardcoded Bearer/API tokens (`ghp_`, `xox*`, `AIza*`), permissive CORS (`*`/`true`), disabled TLS validation (`rejectUnauthorized: false` / `NODE_TLS_REJECT_UNAUTHORIZED=0`), weak MD5/SHA1 hashing, and SQL string concatenation/template literals.

35. **How are temporary scan files cleaned up on the host?**
    `createJobWorkspace` creates a unique directory in `os.tmpdir()` and returns a `cleanup()` callback executed in a `finally` block in `scan-pipeline.ts`. `cleanup()` calls `fs.rm(workspacePath, { recursive: true, force: true })` with up to 3 attempts and a 1-second delay between retries (important on Windows for transient file locks).

36. **How can ThirdEye be demonstrated locally without building Docker scanner images?**
    By starting RabbitMQ + Redis (`docker compose up -d rabbitmq redis`) and setting `SANDBOX_MOCK_MODE=true` in the worker environment. `DockerSandboxRunner` then simulates source snapshots and generates a deterministic mock `ScanResult` containing 1 `high` regression (`mock.rule.missing_auth`), exercising RabbitMQ, Redis caching/locking, delta analysis, gate scoring, and GitHub reporting.

37. **What is the current status of `apps/web` and `packages/database`?**
    Both are starter/stub packages. `apps/web` renders a static Next.js page with placeholder text, and `packages/database/src/index.ts` exports `{}` with no PostgreSQL client or schema implemented.

38. **Why is `push` event scanning not working even though code exists for it in `github.adapter.ts`?**
    In `apps/api/src/modules/webhooks/adapters/github.adapter.ts`, line 74 has an unconditional `return null;` immediately before the `if (event === "push")` block, making that code unreachable. Even if reached, `deployment.processor.ts` only logs push events and returns.

39. **What are the biggest limitations of ThirdEye today?**
    No PostgreSQL persistence, no GitHub App JWT authentication, raw-body mismatch in HMAC verification, only 10 JS/TS OpenGrep rules, worker error swallowing that prevents DLQ routing on scan failure, cache hits not posting GitHub statuses to new PRs, no automated tests, and host Docker CLI coupling.

40. **What improvements would you prioritize next?**
    (1) Propagate errors in `deployment.processor.ts` so DLQ works and fix raw-body HMAC verification, (2) implement `packages/database` persistence with PostgreSQL, (3) add GitHub App JWT authentication for native Check Runs, (4) write unit/integration tests for `packages/analysis` and `apps/api`, and (5) implement `parseDiff` + `ast/engine.ts` for diff-scoped and framework-aware analysis.

---

## Section 15: Implementation Verification Matrix

| Feature | Status | Evidence / Source Files | Notes |
|---|---|---|---|
| Express HTTP Webhook Server (`:4000`, JSON + form-urlencoded unwrapping) | **IMPLEMENTED** | `apps/api/src/server.ts`, `apps/api/src/modules/routes.ts`, `apps/api/src/modules/webhooks/webhooks.router.ts` | Returns `202` on queued PRs, `200` on ignored events, `400` on invalid JSON. |
| GitHub Webhook HMAC-SHA256 Verification | **PARTIALLY IMPLEMENTED** | `apps/api/src/middleware/verify-github.ts` | Uses `timingSafeEqual`, but hashes `JSON.stringify(req.body)` instead of raw bytes and skips check when secret is empty. |
| GitHub Pull Request Webhook Normalization | **IMPLEMENTED** | `apps/api/src/modules/webhooks/adapters/github.adapter.ts` | Supports `opened`, `synchronize`, `reopened`. |
| GitHub Push Webhook Handling | **NOT IMPLEMENTED** | `apps/api/src/modules/webhooks/adapters/github.adapter.ts` (L73–99), `apps/worker/src/processors/deployment.processor.ts` (L22–25) | Dead/unreachable code in adapter due to `return null` on L74; log-and-return in worker. |
| Vercel Webhook Ingestion & Verification | **NOT IMPLEMENTED** | `apps/api/src/modules/webhooks/webhooks.router.ts` (L16–20), `apps/api/src/middleware/verify-vercel.ts`, `apps/api/src/modules/webhooks/adapters/vercel.adapter.ts` | Route commented out; `verify-vercel.ts` is 0 bytes. |
| RabbitMQ Topic Exchange, Queues & DLX/DLQ Topology | **IMPLEMENTED** | `packages/queue/src/index.ts`, `docker-compose.yml` | `thirdeye.events`, `thirdeye.dlx`, `thirdeye.failed_events_dlq`, `deployments_queue`, `errors_queue`, `incidents_queue`. |
| Worker Consumption & Backpressure (`prefetch`) | **IMPLEMENTED** | `apps/worker/src/worker.ts`, `packages/queue/src/index.ts` | `deployments_queue` consumed with `WORKER_CONCURRENCY \|\| 5`. |
| Redis 7 Container & `ioredis` Client | **IMPLEMENTED** | `docker-compose.yml` (`redis:7-alpine`), `apps/worker/package.json` (`ioredis@6.1.0`), `apps/worker/src/lib/redis.ts`, `apps/worker/src/worker.ts` | Worker connects and pings Redis on startup (`PONG`). |
| Redis Scan Result Deduplication Cache (7d TTL) | **IMPLEMENTED** | `apps/worker/src/processors/deployment.processor.ts` (L40–47, L72–75) | Caches `PipelineOutcome` under `scan:result:{projectId}:{commitSha}` (`EX 604800`). Skips duplicate scan on hit. |
| Redis Distributed Lock (`SET EX NX` + Lua Release) | **IMPLEMENTED** | `apps/worker/src/lib/redis.ts` (L18–39), `apps/worker/src/processors/deployment.processor.ts` (L49–53, L78–86) | Uses UUID owner token, 150s TTL, and atomic `RELEASE_LOCK_LUA`. |
| Worker DLQ Routing on Scan Failure | **PARTIALLY IMPLEMENTED** | `packages/queue/src/index.ts` (L113–120), `apps/worker/src/processors/deployment.processor.ts` (L76–78) | `QueueManager` rejects on thrown error, but `deployment.processor.ts` catches and logs without rethrowing, causing `ack` instead of DLQ routing. |
| Ephemeral Disk Workspace & Retry Cleanup | **IMPLEMENTED** | `apps/worker/src/sandbox/job-manager.ts` | Uses `os.tmpdir()` and 3-attempt cleanup with 1s delay. |
| Stage 1 Container (`source-fetcher` tarball streaming) | **IMPLEMENTED** | `apps/source-fetcher/src/index.ts`, `apps/source-fetcher/Dockerfile` | Concurrent `base` & `head` GitHub tarball download + GNU `tar` extraction. |
| Stage 2 Container (`scanner-runner` air-gapped Docker) | **IMPLEMENTED** | `apps/worker/src/sandbox/runner-client.ts`, `apps/scanner-runner/src/index.ts`, `apps/scanner-runner/Dockerfile` | `--network none`, UID `10001`, `--cap-drop ALL`, `/input:ro`, 2GB RAM, 2 CPUs. |
| OpenGrep SAST Integration & Custom Rules | **IMPLEMENTED** | `apps/scanner-runner/src/scanners/opengrep.scanner.ts`, `apps/scanner-runner/rules/security.yaml`, `apps/scanner-runner/src/normalizer/opengrep.normalizer.ts` | 10 rules for JS/TS/JSON/YAML. |
| Trivy Offline SCA & Secret Scanning + Redaction | **IMPLEMENTED** | `apps/scanner-runner/src/scanners/trivy.scanner.ts`, `apps/scanner-runner/src/normalizer/trivy.normalizer.ts`, `apps/scanner-runner/Dockerfile` | Pre-cached DB at build time; redacts matched secrets. |
| Sandbox Mock Mode (`SANDBOX_MOCK_MODE=true`) | **IMPLEMENTED** | `apps/worker/src/sandbox/runner-client.ts` (L40–46, L68–101) | Allows local pipeline demos without Docker sandbox images. |
| SHA-256 Fingerprinting & $O(N+M)$ Delta Engine | **IMPLEMENTED** | `apps/scanner-runner/src/normalizer/fingerprint.ts`, `packages/analysis/src/delta/index.ts` | Classifies `new`, `worsened`, `persistent`, `resolved`. |
| Weighted Risk Scoring & Policy Gate | **IMPLEMENTED** | `packages/analysis/src/scorer/index.ts` | Outputs `BLOCK`, `WARN`, or `PASS`. |
| GitHub Check Runs + PAT Commit Status/PR Comment Fallback | **IMPLEMENTED** | `packages/analysis/src/formatter/github-check.ts`, `apps/worker/src/services/github-checks.client.ts` | Full Check Run payload + automatic `403` fallback to Commit Status & PR Comment. |
| GitHub App JWT / Installation Token Authentication | **NOT IMPLEMENTED** | `apps/api/src/config/index.ts`, `.env.example`, `apps/worker/src/services/github-checks.client.ts` | Config placeholders exist, but no JWT signing or token exchange exists. |
| Changed-File Diff Parser (`parseDiff`) | **NOT IMPLEMENTED** | `packages/analysis/src/diff/parser.ts`, `apps/worker/src/services/github.service.ts` | Empty `TODO` stub returning `[]`. |
| Custom TypeScript Compiler API AST Engine | **NOT IMPLEMENTED** | `packages/analysis/src/ast/engine.ts`, `packages/analysis/src/ast/rules/index.ts` | Empty `TODO` stub returning `[]`. |
| PostgreSQL Persistence (`packages/database`) | **NOT IMPLEMENTED** | `packages/database/src/index.ts`, `docker-compose.yml` | Postgres container defined in Compose, but package is `export {};`. |
| Next.js Observability Dashboard (`apps/web`) | **PARTIALLY IMPLEMENTED** | `apps/web/app/page.tsx`, `apps/web/app/layout.tsx` | Next.js 16 starter UI only; no API integration or data views. |
| Error & Incident Queue Consumers | **PLANNED** | `packages/queue/src/index.ts` (L21–22), `architecture.md` | Queues declared in RabbitMQ; no consumers implemented. |
| Automated Tests & `scripts/benchmark.ts` | **NOT IMPLEMENTED** | `README.md` (claimed), repository root | No test files or `scripts/` directory exist in the codebase. |
| AI Semantic Triage / Gemini Remediation | **PLANNED** | `README.md`, `architecture.md`, `docs/SECURITY_ANALYSIS_PIPELINE.md` | Documented as Milestone 5; zero AI SDKs or code in repo. |

---

## Additional Project Note: LegalGPT

- **Verification Status:** **UNVERIFIED.** No files, source code, documentation, deployment URLs, or references to **LegalGPT** exist anywhere inside the ThirdEye repository (`c:\Users\Hp\Desktop\ThirdEye`). Therefore, its architecture, tech stack, features, and deployment details cannot be documented from this codebase without fabrication.
- **Recommendation for the 7th-Semester PPT:**
  - **Keep ThirdEye as the sole primary project.** ThirdEye already contains substantial systems engineering depth (monorepo design, RabbitMQ asynchronous queuing, Redis caching and Lua-backed distributed locking, two-stage air-gapped Docker sandboxing, SAST/SCA normalization, $O(N+M)$ differential delta scoring, and GitHub workflow integration) that comfortably fills a 15–18 slide presentation and viva.
  - **Only mention LegalGPT optionally** (e.g., 1 brief "Additional / Deployed Project" slide at the end, *after* ThirdEye's conclusion) **if** you separately provide verified details/repository evidence for LegalGPT to the PPT preparer and if college guidelines permit mentioning a secondary deployed project alongside your primary industrial training submission. Do not mix its scope or stack with ThirdEye.
