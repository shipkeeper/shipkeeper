-- Chantier "digest local via config.digest sur hôtes sans containerd image store"
-- (host-c, overlay2) — voir rapport d'investigation (2026-08-21).
--
-- SQLite ne permet pas d'ALTER un CHECK existant — resolution_status doit être étendu
-- avec 'local_digest_unavailable', donc la table est recréée en entier (même contrainte
-- déjà rencontrée en migration 0011, même stratégie appliquée ici).
--
-- 1) remote_config_digest : digest de config OCI (garanti requis par la spec image-spec,
--    content-addressable — identique quel que soit le registre servant l'image) du
--    manifeste platform-spécifique déjà résolu par ociClient.ts. Toujours peuplé par le
--    scanner dès qu'une résolution OCI réussit, sur les 4 registres (Docker Hub/GHCR/
--    GCR/Quay) — extraction gratuite : le corps de la réponse manifeste est déjà reçu,
--    seul le header Docker-Content-Digest était lu jusqu'ici (voir investigation).
--    Nullable, pas de backfill (aucune source pour recalculer les lignes existantes sans
--    un nouvel appel réseau, hors scope d'une migration schema-only).
-- 2) local_digest_source : traçabilité de la provenance du digest local utilisé pour la
--    comparaison — 'manifest' quand ImageManifestDescriptor (Portainer containers/json)
--    est disponible (chemin historique, inchangé), 'config' quand le repli ImageID local
--    vs remote_config_digest a été utilisé (hôtes sans containerd image store, ex. host-c).
--    Nullable — reste NULL tant qu'aucune comparaison n'a eu lieu ou que le chemin
--    'manifest' historique n'écrit pas explicitement cette colonne.
-- 3) resolution_status CHECK étendu avec 'local_digest_unavailable' : garde-fou de
--    dernier recours écrit uniquement par le chemin de lecture (routes/stacks.ts) quand
--    ni ImageManifestDescriptor ni le repli ImageID/config.digest ne permettent de
--    conclure — jamais le chemin principal. Rompt délibérément l'invariant "le chemin de
--    lecture n'écrit jamais resolution_status" documenté ailleurs dans le code : c'est un
--    changement de comportement voulu pour ce cas précis, pas un oubli.
--
-- Edge case connu et documenté comme non résolu par ce chantier (limite acceptée, pas de
-- protection dessus) : une republication où le digest de config resterait identique mais
-- le manifeste changerait (ou l'inverse) — voir les notes internes.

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
  resolution_status     TEXT CHECK (resolution_status IN ('local', 'unresolved', 'registry_error', 'local_digest_unavailable')),
  raw_image             TEXT,
  image_id              TEXT,
  resolved_registry     TEXT CHECK (resolved_registry IN ('dockerhub', 'ghcr', 'gcr', 'quay', 'local', 'untracked')),
  remote_config_digest  TEXT,
  local_digest_source   TEXT CHECK (local_digest_source IN ('manifest', 'config')),
  UNIQUE(image_name, environment_id)
);

INSERT INTO image_digest_cache_new (
  id, image_name, environment_id, local_digest, remote_digest, semver_latest,
  llm_summary, checked_at, cache_stale, rate_limited_until, stale_retry_count,
  resolution_status, raw_image, image_id, resolved_registry
)
SELECT
  id, image_name, environment_id, local_digest, remote_digest, semver_latest,
  llm_summary, checked_at, cache_stale, rate_limited_until, stale_retry_count,
  resolution_status, raw_image, image_id, resolved_registry
FROM image_digest_cache;

DROP TABLE image_digest_cache;

ALTER TABLE image_digest_cache_new RENAME TO image_digest_cache;
