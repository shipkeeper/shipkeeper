-- ShipKeeper initial schema
-- Migration 0001 — creates all base tables

CREATE TABLE IF NOT EXISTS scan_history (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at    DATETIME NOT NULL,
  finished_at   DATETIME,
  environment   TEXT NOT NULL,
  stacks_total  INTEGER NOT NULL DEFAULT 0,
  updates_found INTEGER NOT NULL DEFAULT 0,
  errors        INTEGER NOT NULL DEFAULT 0,
  envs_offline  INTEGER NOT NULL DEFAULT 0,
  triggered_by  TEXT NOT NULL CHECK(triggered_by IN ('cron', 'manual', 'airflow'))
);

CREATE TABLE IF NOT EXISTS deploy_jobs (
  id             TEXT PRIMARY KEY,
  stack_id       INTEGER NOT NULL,
  stack_name     TEXT NOT NULL,
  environment_id INTEGER NOT NULL,
  status         TEXT NOT NULL CHECK(status IN ('queued', 'pending', 'running', 'success', 'error', 'interrupted')),
  digest_before  TEXT,
  digest_after   TEXT,
  error_message  TEXT,
  started_at     DATETIME,
  finished_at    DATETIME,
  cache_stale    INTEGER NOT NULL DEFAULT 0
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_one_active_job_per_stack
ON deploy_jobs(stack_id)
WHERE status IN ('queued', 'pending', 'running');

CREATE TABLE IF NOT EXISTS deploy_history (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  stack_name   TEXT NOT NULL,
  environment  TEXT NOT NULL,
  started_at   DATETIME NOT NULL,
  finished_at  DATETIME,
  duration_ms  INTEGER,
  status       TEXT NOT NULL CHECK(status IN ('success', 'error', 'interrupted')),
  error_message TEXT,
  image_before TEXT,
  image_after  TEXT
);

CREATE TABLE IF NOT EXISTS image_digest_cache (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  image_name    TEXT NOT NULL UNIQUE,
  local_digest  TEXT,
  remote_digest TEXT,
  has_update    INTEGER NOT NULL DEFAULT 0,
  semver_latest TEXT,
  llm_summary   TEXT,
  checked_at    DATETIME,
  cache_stale   INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL CHECK(role IN ('admin', 'operator', 'viewer')),
  created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS user_sessions (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  refresh_token TEXT NOT NULL UNIQUE,
  created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at    DATETIME NOT NULL,
  revoked_at    DATETIME
);

CREATE TABLE IF NOT EXISTS preferences (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Default preferences
INSERT OR IGNORE INTO preferences (key, value, updated_at) VALUES
  ('ui.theme', '"system"', CURRENT_TIMESTAMP),
  ('ui.language', '"fr"', CURRENT_TIMESTAMP),
  ('notifications.ntfy.enabled', 'false', CURRENT_TIMESTAMP),
  ('notifications.inapp.scan_done', 'true', CURRENT_TIMESTAMP),
  ('scheduler.cron', '"0 23 * * 0"', CURRENT_TIMESTAMP),
  ('logs.retention_days', '90', CURRENT_TIMESTAMP);
