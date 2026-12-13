-- Docker Hub rate limits (429) are a per-image, temporary condition — not a
-- generic fetch error. Persisting a retry-after timestamp lets the frontend
-- show "rate limited" instead of a misleading up-to-date/error badge, without
-- needing a new scheduled job: the next cron or manual scan just retries.
ALTER TABLE image_digest_cache ADD COLUMN rate_limited_until DATETIME;
