-- Decouples deploy job success from post-deploy digest verification (see
-- notes internes — race between the frontend's DEPLOY_TIMEOUT_SECONDS
-- deadline, started before the Portainer PUT, and the backend's digest poll,
-- started after it). job_id lets the fire-and-forget digest recheck
-- (verifyDigestsAfterDeploy in deployQueue.ts) find its way back to the
-- deploy_history row it needs to complete once the poll settles.
-- updated_at/updated_by stay NULL unless a row was completed after the fact
-- by that recheck — updated_by is a constant ('digest-recheck') for now,
-- the column exists for a broader future use.
ALTER TABLE deploy_history ADD COLUMN job_id TEXT;
ALTER TABLE deploy_history ADD COLUMN updated_at DATETIME;
ALTER TABLE deploy_history ADD COLUMN updated_by TEXT;
