import { mkdirSync, readdirSync, unlinkSync } from 'fs'
import * as path from 'path'
import { env } from '../config/env'
import { logger } from '../logger'
import { restrictDbFilePermissions } from './filePermissions'
import { dbFileExistedBeforeInit, hasPendingMigrations, backupDatabaseFile } from './client'

const BACKUP_FILENAME_PATTERN = /^\d{4}-\d{2}-\d{2}_/

function rotateBackups(backupDir: string, dbBasename: string): void {
  const suffix = `_${dbBasename}`
  const files = readdirSync(backupDir)
    .filter(f => BACKUP_FILENAME_PATTERN.test(f) && f.endsWith(suffix))
    // YYYY-MM-DD prefix sorts chronologically as a plain string sort - oldest first.
    .sort()

  const excess = files.length - env.DB_BACKUP_RETENTION
  if (excess <= 0) return

  for (const file of files.slice(0, excess)) {
    try {
      unlinkSync(path.join(backupDir, file))
    } catch (err) {
      logger.warn({ err, file }, `Failed to remove old database backup ${file} during rotation`)
    }
  }
}

// Runs once at startup, before runMigrations() - a failed migration is meant to be
// recoverable from this backup (E008's documented remediation). Never blocks startup:
// a backup failure is a resilience gap for the NEXT migration attempt, not a reason to
// refuse serving traffic now. Skipped entirely (no attempt, no WARN) on a genuine first
// startup - dbFileExistedBeforeInit is false, there is nothing yet to back up, and
// warning about it would be noise on every fresh install. Also skipped when the schema
// is already up to date - otherwise every restart with no pending migration would burn
// a DB_BACKUP_RETENTION slot for no reason.
export async function backupDatabaseBeforeMigration(): Promise<void> {
  if (!env.DB_BACKUP_BEFORE_MIGRATE) return
  if (env.DB_PATH === ':memory:') return
  if (!dbFileExistedBeforeInit) return
  if (!(await hasPendingMigrations())) return

  const backupDir = path.join(path.dirname(env.DB_PATH), 'backups')
  const dbBasename = path.basename(env.DB_PATH)
  const today = new Date().toISOString().slice(0, 10)
  const backupPath = path.join(backupDir, `${today}_${dbBasename}`)

  try {
    mkdirSync(backupDir, { recursive: true })
    // db.backup() (better-sqlite3 native API) rather than a raw file copy - produces a
    // transactionally-consistent snapshot of a WAL-mode DB, including pages still only in
    // -wal that a plain file copy would miss without an explicit checkpoint first.
    await backupDatabaseFile(backupPath)
    // Copies of the live DB carry the same sensitive data (scrypt hashes, refresh tokens) -
    // same posture as restrictDbFilePermissions(env.DB_PATH) itself.
    restrictDbFilePermissions(backupPath)
    rotateBackups(backupDir, dbBasename)
  } catch (err) {
    logger.warn({ err }, `Failed to create pre-migration database backup at ${backupPath}`)
  }
}
