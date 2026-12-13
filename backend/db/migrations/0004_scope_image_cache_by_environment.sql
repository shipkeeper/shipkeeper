-- Le digest local d'une image diffère par environnement (architectures mixtes :
-- amd64 vs arm64 dans l'infra). image_digest_cache était keyée uniquement par
-- image_name, donc plusieurs environnements partageant la même image
-- s'écrasaient mutuellement dans le cache. On rescope par (image_name, environment_id).
DELETE FROM image_digest_cache;

CREATE TABLE image_digest_cache_new (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  image_name     TEXT NOT NULL,
  environment_id INTEGER NOT NULL,
  local_digest   TEXT,
  remote_digest  TEXT,
  has_update     INTEGER NOT NULL DEFAULT 0,
  semver_latest  TEXT,
  llm_summary    TEXT,
  checked_at     DATETIME,
  cache_stale    INTEGER NOT NULL DEFAULT 0,
  UNIQUE(image_name, environment_id)
);

DROP TABLE image_digest_cache;

ALTER TABLE image_digest_cache_new RENAME TO image_digest_cache;
