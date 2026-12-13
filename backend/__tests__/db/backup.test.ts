import { describe, it, expect, vi, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import Database from 'better-sqlite3'
import { sql } from 'kysely'

describe('backupDatabaseFile - snapshot cohérent d\'une DB WAL active (pas de copie fichier brute)', () => {
  let tmpDir: string

  afterEach(() => {
    vi.doUnmock('../../config/env')
    vi.doUnmock('../../logger')
    vi.resetModules()
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it(
    "des données écrites mais jamais checkpointées manuellement (encore uniquement dans -wal) sont présentes dans le fichier de backup - une copie fichier brute (fs.copyFileSync) les manquerait",
    async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipkeeper-backup-wal-'))
      const dbPath = path.join(tmpDir, 'shipkeeper.db')

      vi.doMock('../../config/env', () => ({ env: { DB_PATH: dbPath } }))
      vi.doMock('../../logger', () => ({
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), debug: vi.fn() },
      }))

      const { db, backupDatabaseFile } = await import('../../db/client')

      await sql`CREATE TABLE t (v TEXT)`.execute(db)
      await sql`INSERT INTO t (v) VALUES ('wal-only-data')`.execute(db)

      // The write above landed in -wal, not in the main .db file - no checkpoint has run.
      expect(fs.existsSync(`${dbPath}-wal`)).toBe(true)

      const backupPath = path.join(tmpDir, 'backup.db')
      await backupDatabaseFile(backupPath)

      // Opened as a wholly separate connection - proves the data is durably in the backup
      // file itself, not merely visible through some shared in-process state.
      const backupDb = new Database(backupPath, { readonly: true })
      const row = backupDb.prepare('SELECT v FROM t').get() as { v: string } | undefined
      backupDb.close()

      expect(row).toEqual({ v: 'wal-only-data' })
    },
    15000
  )
})

describe('backupDatabaseBeforeMigration', () => {
  let tmpDir: string

  afterEach(() => {
    vi.doUnmock('../../config/env')
    vi.doUnmock('../../logger')
    vi.doUnmock('../../db/client')
    vi.resetModules()
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  function setup(envOverrides: Record<string, unknown>, existedBefore: boolean, pending = true) {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipkeeper-backup-'))
    const dbPath = path.join(tmpDir, 'shipkeeper.db')
    const backupDir = path.join(tmpDir, 'backups')

    vi.doMock('../../config/env', () => ({
      env: {
        DB_PATH: dbPath,
        DB_BACKUP_BEFORE_MIGRATE: true,
        DB_BACKUP_RETENTION: 10,
        ...envOverrides,
      },
    }))
    const warn = vi.fn()
    vi.doMock('../../logger', () => ({
      logger: { info: vi.fn(), warn, error: vi.fn(), fatal: vi.fn(), debug: vi.fn() },
    }))
    const hasPendingMigrations = vi.fn().mockResolvedValue(pending)
    // Stands in for the real better-sqlite3 .backup() call under test above - this describe
    // block is about the orchestration around it (gating, rotation, permissions, WARN), not
    // the copy mechanism itself.
    const backupDatabaseFile = vi.fn(async (dest: string) => {
      if (!fs.existsSync(dbPath)) throw new Error(`ENOENT: no such file, open '${dbPath}'`)
      fs.copyFileSync(dbPath, dest)
    })
    vi.doMock('../../db/client', () => ({ dbFileExistedBeforeInit: existedBefore, hasPendingMigrations, backupDatabaseFile }))

    return { dbPath, backupDir, warn, hasPendingMigrations, backupDatabaseFile }
  }

  const today = () => new Date().toISOString().slice(0, 10)

  it('migration en attente + DB préexistante → copie la DB dans data/backups/YYYY-MM-DD_shipkeeper.db avant la migration', async () => {
    const { dbPath, backupDir } = setup({}, true, true)
    fs.writeFileSync(dbPath, 'fake-sqlite-content')

    const { backupDatabaseBeforeMigration } = await import('../../db/backup')
    await backupDatabaseBeforeMigration()

    const backupPath = path.join(backupDir, `${today()}_shipkeeper.db`)
    expect(fs.existsSync(backupPath)).toBe(true)
    expect(fs.readFileSync(backupPath, 'utf-8')).toBe('fake-sqlite-content')
  })

  it('aucune migration en attente (schéma déjà à jour) → pas de backup créé au redémarrage', async () => {
    const { dbPath, backupDir, backupDatabaseFile } = setup({}, true, false)
    fs.writeFileSync(dbPath, 'fake-sqlite-content')

    const { backupDatabaseBeforeMigration } = await import('../../db/backup')
    await backupDatabaseBeforeMigration()

    expect(backupDatabaseFile).not.toHaveBeenCalled()
    expect(fs.existsSync(backupDir)).toBe(false)
  })

  it('backup créé → permissions 0600 appliquées', async () => {
    const { dbPath, backupDir } = setup({}, true, true)
    fs.writeFileSync(dbPath, 'fake-sqlite-content')
    fs.chmodSync(dbPath, 0o644)

    const { backupDatabaseBeforeMigration } = await import('../../db/backup')
    await backupDatabaseBeforeMigration()

    const backupPath = path.join(backupDir, `${today()}_shipkeeper.db`)
    expect(fs.statSync(backupPath).mode & 0o777).toBe(0o600)
  })

  it('crée data/backups/ s\'il n\'existe pas', async () => {
    const { dbPath, backupDir } = setup({}, true, true)
    fs.writeFileSync(dbPath, 'fake-sqlite-content')
    expect(fs.existsSync(backupDir)).toBe(false)

    const { backupDatabaseBeforeMigration } = await import('../../db/backup')
    await backupDatabaseBeforeMigration()

    expect(fs.existsSync(backupDir)).toBe(true)
  })

  it('rotation : ne conserve que DB_BACKUP_RETENTION fichiers les plus récents', async () => {
    const { dbPath, backupDir } = setup({ DB_BACKUP_RETENTION: 3 }, true, true)
    fs.writeFileSync(dbPath, 'fake-sqlite-content')
    fs.mkdirSync(backupDir, { recursive: true })

    const oldDates = ['2026-01-01', '2026-01-02', '2026-01-03']
    for (const d of oldDates) {
      fs.writeFileSync(path.join(backupDir, `${d}_shipkeeper.db`), 'old-backup')
    }

    const { backupDatabaseBeforeMigration } = await import('../../db/backup')
    await backupDatabaseBeforeMigration()

    const remaining = fs
      .readdirSync(backupDir)
      .filter(f => f.endsWith('_shipkeeper.db'))
      .sort()

    expect(remaining).toHaveLength(3)
    // 4 files total (3 old + today's fresh one) with retention=3 → excess=1, only the
    // single oldest (2026-01-01) is rotated out.
    expect(remaining).toEqual(
      ['2026-01-02_shipkeeper.db', '2026-01-03_shipkeeper.db', `${today()}_shipkeeper.db`].sort()
    )
  })

  it('premier démarrage (DB inexistante avant ce process) → aucune tentative de backup, aucun WARN', async () => {
    const { dbPath, backupDir, warn, hasPendingMigrations } = setup({}, false, true)
    // dbFileExistedBeforeInit=false mirrors a fresh install: the DB may or may not exist
    // by the time backup runs (createDatabase() may have just created it), but nothing
    // existed BEFORE this process started, so there is nothing to back up.
    fs.writeFileSync(dbPath, 'freshly-created-by-createDatabase')

    const { backupDatabaseBeforeMigration } = await import('../../db/backup')
    await backupDatabaseBeforeMigration()

    expect(hasPendingMigrations).not.toHaveBeenCalled()
    expect(fs.existsSync(backupDir)).toBe(false)
    expect(warn).not.toHaveBeenCalled()
  })

  it('DB_BACKUP_BEFORE_MIGRATE=false → aucune tentative de backup', async () => {
    const { dbPath, backupDir, hasPendingMigrations } = setup({ DB_BACKUP_BEFORE_MIGRATE: false }, true, true)
    fs.writeFileSync(dbPath, 'fake-sqlite-content')

    const { backupDatabaseBeforeMigration } = await import('../../db/backup')
    await backupDatabaseBeforeMigration()

    expect(hasPendingMigrations).not.toHaveBeenCalled()
    expect(fs.existsSync(backupDir)).toBe(false)
  })

  it('échec d\'écriture (ex: DB_PATH inexistant au moment de la copie) → WARN non-fatal, ne lève pas', async () => {
    const { dbPath, warn } = setup({}, true, true)
    // dbFileExistedBeforeInit=true but the file has since vanished - backupDatabaseFile will throw.
    expect(fs.existsSync(dbPath)).toBe(false)

    const { backupDatabaseBeforeMigration } = await import('../../db/backup')
    await expect(backupDatabaseBeforeMigration()).resolves.not.toThrow()

    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.anything() }),
      expect.stringContaining('Failed to create pre-migration database backup')
    )
  })
})
