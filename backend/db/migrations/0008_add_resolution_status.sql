-- 401/404 from Docker Hub on a single-word image doesn't always mean
-- "untracked" — locally-built images share the same naming shape as
-- official Docker Hub images once library/ is prefixed. This column
-- persists a structural confirmation (Portainer image inspection
-- RepoDigests) so a confirmed-local image is never retried against
-- Docker Hub again. Only 'local' is ever written — there is no
-- 'official' value: a successful Docker Hub resolution is already
-- fully covered by the existing digest cache/TTL logic and doesn't
-- need a redundant status. See the internal notes.
ALTER TABLE image_digest_cache
ADD COLUMN resolution_status TEXT
CHECK (resolution_status IN ('local', 'unresolved'));
