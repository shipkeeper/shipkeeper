-- Guards against a second redeploy being enqueued while
-- verifyDigestsAfterDeploy is still running in the background after a
-- job has already moved to 'success' — see the internal notes
-- (concurrency risk noted 2026-07-17, closed here).
ALTER TABLE deploy_jobs ADD COLUMN verifying INTEGER NOT NULL DEFAULT 0;

DROP INDEX idx_one_active_job_per_stack;

-- Extends the original guard (queued/pending/running) to also cover a
-- job that has moved to 'success' but whose background digest
-- verification (verifyDigestsAfterDeploy) hasn't finished yet.
CREATE UNIQUE INDEX idx_one_active_job_per_stack
ON deploy_jobs(stack_id)
WHERE status IN ('queued', 'pending', 'running')
   OR (status = 'success' AND verifying = 1);
