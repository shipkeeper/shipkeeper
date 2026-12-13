-- Finding #3 (audit sécurité 2026-07-27) : backoff exponentiel par compte sur POST /api/auth/login.
-- INTEGER secondes Unix pour next_attempt_at, cohérent avec credentials_changed_at (migration 0013).
ALTER TABLE users ADD COLUMN failed_login_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN next_attempt_at INTEGER;
