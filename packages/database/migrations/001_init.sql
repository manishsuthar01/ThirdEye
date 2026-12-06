/*
Tables
          1. repositories
          2. scan_jobs (REFERENCES repositories(id))
          3. findings (REFERENCES repositories(id))
          4. scan_findings (REFERENCES scan_jobs(id), REFERENCES findings(id))
*/

    CREATE TABLE IF NOT EXISTS repositories (
        id                INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        github_repo_id    TEXT UNIQUE NOT NULL,
        slug              TEXT NOT NULL,
        default_branch    TEXT NOT NULL DEFAULT 'main',
        created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS scan_jobs (
        id                UUID PRIMARY KEY,
        repository_id     INTEGER NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
        trigger_id        TEXT UNIQUE,
        status            TEXT NOT NULL CHECK (status IN ('QUEUED', 'RUNNING', 'COMPLETED', 'FAILED')),
        verdict           TEXT CHECK (verdict IN ('PASS', 'WARN', 'BLOCK')),
        pr_number         INTEGER,
        base_sha          TEXT NOT NULL,
        head_sha          TEXT NOT NULL,
        risk_score        INTEGER,
        duration_ms       INTEGER,
        error_message     TEXT,
        created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        completed_at      TIMESTAMPTZ
    );

    CREATE INDEX IF NOT EXISTS idx_scan_jobs_repo_created
    ON scan_jobs (repository_id, created_at DESC);


    CREATE TABLE IF NOT EXISTS findings (
        id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        repository_id  INTEGER NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
        fingerprint    CHAR(64) NOT NULL,
        rule_id        TEXT NOT NULL,
        source         TEXT NOT NULL,
        category       TEXT NOT NULL,
        title          TEXT NOT NULL,
        file_path      TEXT NOT NULL,
        severity       TEXT NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low', 'info')),
        evidence       JSONB NOT NULL DEFAULT '[]'::JSONB,
        triage_status  TEXT NOT NULL DEFAULT 'OPEN' CHECK (triage_status IN ('OPEN', 'IGNORED', 'FALSE_POSITIVE', 'RESOLVED')),
        first_seen_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_seen_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (repository_id, fingerprint)
    );

    CREATE INDEX IF NOT EXISTS idx_findings_repo_triage
    ON findings (repository_id, triage_status);


    CREATE TABLE IF NOT EXISTS scan_findings (
        scan_job_id       UUID NOT NULL REFERENCES scan_jobs(id) ON DELETE CASCADE,
        finding_id        UUID NOT NULL REFERENCES findings(id) ON DELETE CASCADE,
        classification    TEXT NOT NULL CHECK (classification IN ('new', 'worsened', 'persistent', 'resolved')),
        severity_at_scan  TEXT NOT NULL CHECK (severity_at_scan IN ('critical', 'high', 'medium', 'low', 'info')),
        start_line        INTEGER,
        PRIMARY KEY (scan_job_id, finding_id)
    );