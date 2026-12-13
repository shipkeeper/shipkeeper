-- Batches three independent changes to image_digest_cache into one migration because
-- SQLite cannot ALTER an existing CHECK constraint — any CHECK change requires a full
-- table recreation, so once that's unavoidable for one reason, every other pending
-- change to this table rides along rather than paying the recreation cost twice.
-- See the internal notes (paragraphs on resolution_status values and on
-- raw_image/image_id) for the prior audit trail this migration executes on.
--
-- 1) resolution_status CHECK: keeps 'local' AND 'unresolved' — a prior audit claimed
--    'unresolved' was dead (never written), which was wrong: scanner.ts's dangling-image
--    fallback (resolutionAttempted && !resolved) writes it on every scan where a compose
--    service can't be remapped, exercised by scanner.test.ts. Adds 'registry_error' — a
--    new value for deterministic OCI resolution failures (auth-failed / malformed-challenge
--    from ociClient.ts), distinct from both existing values. Nothing writes
--    'registry_error' yet — this migration only makes the value legal in the schema; the
--    write path is a separate, later prompt.
-- 2) raw_image / image_id: nullable, no backfill. Written once going forward by
--    setCachedDigest()/setResolutionStatus() (not yet wired in this migration) so that
--    findCurrentService() and similar lookups can stop re-querying Portainer for a
--    container already known to the cache. Existing rows stay NULL until their next
--    natural write — there is no source to backfill them from without a live Portainer
--    call, which is out of scope for a schema-only migration.
--    image_id mirrors service.imageId verbatim (same value already threaded through
--    getRemoteDigest/getImageInspection elsewhere in the codebase) — no new format
--    invented here. NOTE for whoever wires the read path: service.imageId's stability
--    across repeated Portainer calls (same length/casing every time, or not) has not
--    been verified — confirm before using this column in an equality comparison.
-- 3) resolved_registry: diagnostic-only for now, not read or written by any application
--    code in this migration. Nullable, values aligned with ImageOriginKind
--    (backend/services/imageOrigin.ts): 'dockerhub' | 'ghcr' | 'gcr' | 'quay' | 'local' |
--    'untracked'.

CREATE TABLE image_digest_cache_new (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  image_name         TEXT NOT NULL,
  environment_id     INTEGER NOT NULL,
  local_digest       TEXT,
  remote_digest      TEXT,
  semver_latest      TEXT,
  llm_summary        TEXT,
  checked_at         DATETIME,
  cache_stale        INTEGER NOT NULL DEFAULT 0,
  rate_limited_until DATETIME,
  stale_retry_count  INTEGER NOT NULL DEFAULT 0,
  resolution_status  TEXT CHECK (resolution_status IN ('local', 'unresolved', 'registry_error')),
  raw_image          TEXT,
  image_id           TEXT,
  resolved_registry  TEXT CHECK (resolved_registry IN ('dockerhub', 'ghcr', 'gcr', 'quay', 'local', 'untracked')),
  UNIQUE(image_name, environment_id)
);

-- Explicit column list on both sides (not SELECT *) so this statement fails loudly if
-- the source table's shape ever drifts from what's expected here, instead of silently
-- copying columns into the wrong slots.
INSERT INTO image_digest_cache_new (
  id, image_name, environment_id, local_digest, remote_digest, semver_latest,
  llm_summary, checked_at, cache_stale, rate_limited_until, stale_retry_count, resolution_status
)
SELECT
  id, image_name, environment_id, local_digest, remote_digest, semver_latest,
  llm_summary, checked_at, cache_stale, rate_limited_until, stale_retry_count, resolution_status
FROM image_digest_cache;

DROP TABLE image_digest_cache;

ALTER TABLE image_digest_cache_new RENAME TO image_digest_cache;
