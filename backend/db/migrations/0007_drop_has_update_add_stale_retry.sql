-- has_update was write-only: written by scanner.ts/registry.ts/deployQueue.ts but never
-- read by any route or application logic (confirmed by a full-repo grep). "hasUpdate" as
-- seen by the frontend is always recomputed on the fly per-request by comparing
-- local_digest/remote_digest — the persisted column never fed anything. Dropping it to
-- avoid a future contributor reintroducing dead cache state. See the internal notes.
ALTER TABLE image_digest_cache DROP COLUMN has_update;

-- Retry counter consumed by the dedicated cache_stale re-verification cron
-- (backend/services/staleRecheck.ts). Caps re-verification attempts on an image whose
-- registry stays durably unreachable, so it doesn't retry forever every 5 minutes.
ALTER TABLE image_digest_cache ADD COLUMN stale_retry_count INTEGER NOT NULL DEFAULT 0;
