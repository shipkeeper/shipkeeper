import { chmodSync, existsSync } from 'fs'
import { logger } from '../logger'

const RESTRICTED_MODE = 0o600

function restrictOne(filePath: string): void {
  if (!existsSync(filePath)) return
  try {
    chmodSync(filePath, RESTRICTED_MODE)
  } catch (err) {
    logger.warn({ err, path: filePath }, `Failed to restrict file permissions to 0600 on ${filePath}`)
  }
}

// Applies 0600 to the main SQLite file and its WAL/SHM sidecars (if present) - the
// sidecars hold not-yet-checkpointed pages of the same sensitive data (scrypt hashes,
// refresh tokens) as the main file. Runs on every startup, not just on first creation,
// so a pre-existing volume with looser permissions gets corrected too. Never fatal: a
// chmod failure is a hardening gap, not a startup blocker - same posture as the other
// optional services (ntfy/LLM/Airflow WARN on failure, never FATAL). Ownership (PUID/
// PGID) is a separate concern already handled by docker-entrypoint.sh.
export function restrictDbFilePermissions(dbPath: string): void {
  if (dbPath === ':memory:') return
  restrictOne(dbPath)
  restrictOne(`${dbPath}-wal`)
  restrictOne(`${dbPath}-shm`)
}
