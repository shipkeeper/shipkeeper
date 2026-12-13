-- Verdict 'absent' : le registre a répondu que le dépôt ou le tag n'existe pas, ou en refuse
-- l'accès sans identifiants valides (404 MANIFEST_UNKNOWN ; Docker Hub et Quay : 401 sur le
-- manifeste malgré un jeton ; GHCR et GCR : 403 DENIED sur le jeton anonyme). Ce n'est pas une
-- panne : l'image s'affiche « Non surveillée » (« Absente du registre ou image privée ») et n'est
-- plus redemandée à chaque sondage (registry.ts, ABSENT_RECHECK_MS). Cas réel : shipkeeper:test
-- sur host-a (docker load, containerd image store), affiché « Erreur » : RepoDigests n'y est pas
-- vide pour une image locale, la confirmation 'local' échouait et l'échec Docker Hub était rangé
-- en 'failed'.
--
-- Nouvelle colonne fetch_failure_count : nombre d'échecs passagers consécutifs ('failed' : réseau,
-- 5xx, anomalie), remis à 0 par le succès suivant (setCachedDigest) ou un verdict
-- (setResolutionStatus). Règle l'espacement des revérifications par le cron staleRecheck.ts : 5 min
-- après le premier échec, doublé à chaque échec, borné à 6 h, au lieu d'attendre le sondage suivant.
-- 0 pour les lignes reprises : une ligne déjà 'failed' est revérifiée au prochain passage du cron.
--
-- SQLite ne permet pas d'ALTER un CHECK existant : la table est recréée en entier (même stratégie
-- que 0011, 0015 et 0016). Seuls changent la liste de resolution_status et l'ajout de
-- fetch_failure_count ; colonnes, CHECK et données de 0016, 0020 et 0021 sont repris tels quels.
-- Aucun index sur cette table.

CREATE TABLE image_digest_cache_new (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  image_name            TEXT NOT NULL,
  environment_id        INTEGER NOT NULL,
  local_digest          TEXT,
  remote_digest         TEXT,
  semver_latest         TEXT,
  llm_summary           TEXT,
  checked_at            DATETIME,
  cache_stale           INTEGER NOT NULL DEFAULT 0,
  rate_limited_until    DATETIME,
  stale_retry_count     INTEGER NOT NULL DEFAULT 0,
  resolution_status     TEXT CHECK (resolution_status IN ('local', 'unresolved', 'registry_error', 'local_digest_unavailable', 'untracked', 'absent')),
  raw_image             TEXT,
  image_id              TEXT,
  resolved_registry     TEXT CHECK (resolved_registry IN ('dockerhub', 'ghcr', 'gcr', 'quay', 'local', 'untracked', 'oci-generic')),
  remote_config_digest  TEXT,
  local_digest_source   TEXT CHECK (local_digest_source IN ('manifest', 'config')),
  last_fetch_error      TEXT CHECK (last_fetch_error IN ('failed', 'rate_limited')),
  remote_checked_at     TEXT,
  fetch_failure_count   INTEGER NOT NULL DEFAULT 0,
  UNIQUE(image_name, environment_id)
);

INSERT INTO image_digest_cache_new (
  id, image_name, environment_id, local_digest, remote_digest, semver_latest,
  llm_summary, checked_at, cache_stale, rate_limited_until, stale_retry_count,
  resolution_status, raw_image, image_id, resolved_registry, remote_config_digest,
  local_digest_source, last_fetch_error, remote_checked_at
)
SELECT
  id, image_name, environment_id, local_digest, remote_digest, semver_latest,
  llm_summary, checked_at, cache_stale, rate_limited_until, stale_retry_count,
  resolution_status, raw_image, image_id, resolved_registry, remote_config_digest,
  local_digest_source, last_fetch_error, remote_checked_at
FROM image_digest_cache;

DROP TABLE image_digest_cache;

ALTER TABLE image_digest_cache_new RENAME TO image_digest_cache;
