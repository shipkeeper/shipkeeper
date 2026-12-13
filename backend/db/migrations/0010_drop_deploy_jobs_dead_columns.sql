-- deploy_jobs.cache_stale and deploy_jobs.digest_after were write-only: no query in the
-- codebase ever selected them back (confirmed by grep — the only decision-driving
-- cache_stale is image_digest_cache.cache_stale — digest_after had exactly one reader,
-- getJobStatus, whose sole purpose was forwarding it into GET /jobs/:jobId/status — a
-- field the frontend never consumed). See the internal notes for the has_update
-- precedent this follows. The equivalent post-deploy digest information lives in
-- deploy_history.image_after (via 0009), queryable through GET /api/logs.
-- Neither column has a CHECK, index, or PK reference (verified against
-- 0001_initial_schema.sql) — plain DROP COLUMN, no table recreation needed.
ALTER TABLE deploy_jobs DROP COLUMN cache_stale;
ALTER TABLE deploy_jobs DROP COLUMN digest_after;
