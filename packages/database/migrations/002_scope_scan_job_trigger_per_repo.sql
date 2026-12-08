ALTER TABLE scan_jobs
    DROP CONSTRAINT IF EXISTS scan_jobs_trigger_id_key;

ALTER TABLE scan_jobs
    ADD CONSTRAINT scan_jobs_repo_trigger_unique UNIQUE (repository_id, trigger_id);