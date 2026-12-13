-- Chantier "garde SSRF pour registres OCI génériques" — extension de la classification
-- d'origine d'image (ImageOriginKind, imageOrigin.ts) à un hôte OCI arbitraire non listé
-- parmi les 4 registres connus (ghcr.io/gcr.io/quay.io/registry-1.docker.io), sous réserve
-- d'une résolution DNS + garde IP privée/loopback/link-local (backend/services/
-- registryClients/hostGuard.ts). Voir les notes internes pour l'historique complet
-- de la conception.
--
-- SQLite ne permet pas d'ALTER un CHECK existant — la table est recréée en entier (même
-- contrainte déjà rencontrée en migration 0011 et 0015, même stratégie appliquée ici).
--
-- 1) resolution_status CHECK étendu avec 'untracked' : verdict permanent d'un hôte
--    oci-generic ayant échoué la garde SSRF (plage IP bloquée) — jamais retenté, jamais de
--    nouveau log après la première détection (voir applyOciDigestResult, registry.ts —
--    Partie B de ce chantier, pas encore câblée par cette migration seule).
-- 2) resolved_registry CHECK étendu avec 'oci-generic' : nouveau membre d'ImageOriginKind
--    (imageOrigin.ts) désignant un hôte accepté par la forme ET par la garde DNS/IP, mais
--    non listé parmi les 4 registres connus. 'untracked' y figurait déjà (migration 0011).
--
-- Aucune autre colonne, aucun autre CHECK, aucun index n'est modifié — seules les deux
-- listes de valeurs ci-dessous changent par rapport à la table héritée de la migration 0015.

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
  resolution_status     TEXT CHECK (resolution_status IN ('local', 'unresolved', 'registry_error', 'local_digest_unavailable', 'untracked')),
  raw_image             TEXT,
  image_id              TEXT,
  resolved_registry     TEXT CHECK (resolved_registry IN ('dockerhub', 'ghcr', 'gcr', 'quay', 'local', 'untracked', 'oci-generic')),
  remote_config_digest  TEXT,
  local_digest_source   TEXT CHECK (local_digest_source IN ('manifest', 'config')),
  UNIQUE(image_name, environment_id)
);

INSERT INTO image_digest_cache_new (
  id, image_name, environment_id, local_digest, remote_digest, semver_latest,
  llm_summary, checked_at, cache_stale, rate_limited_until, stale_retry_count,
  resolution_status, raw_image, image_id, resolved_registry, remote_config_digest,
  local_digest_source
)
SELECT
  id, image_name, environment_id, local_digest, remote_digest, semver_latest,
  llm_summary, checked_at, cache_stale, rate_limited_until, stale_retry_count,
  resolution_status, raw_image, image_id, resolved_registry, remote_config_digest,
  local_digest_source
FROM image_digest_cache;

DROP TABLE image_digest_cache;

ALTER TABLE image_digest_cache_new RENAME TO image_digest_cache;
