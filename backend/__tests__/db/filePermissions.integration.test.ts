import { describe, it, expect, vi, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

// Reproduces the real backend/index.ts sequence on a brand-new DB (file doesn't exist
// beforehand): createDatabase() runs open+pragma+restrictDbFilePermissions() as a side
// effect of importing db/client, then runMigrations() performs the first writes, then
// index.ts's second restrictDbFilePermissions() call runs. Cold dynamic imports of the
// full client module chain (better-sqlite3, kysely, migrations) take several seconds -
// these tests need a longer timeout than Vitest's 5000ms default.
describe('permissions fichier - enchaînement réel sur DB neuve (index.ts)', () => {
  let tmpDir: string

  afterEach(() => {
    vi.doUnmock('../../config/env')
    vi.resetModules()
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it(
    'open+pragma seuls (avant migrate) ne créent pas encore -wal/-shm sur une DB neuve, mais le fichier principal est déjà 0600',
    async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipkeeper-fresh-db-'))
      const dbPath = path.join(tmpDir, 'shipkeeper.db')
      expect(fs.existsSync(dbPath)).toBe(false)

      vi.doMock('../../config/env', () => ({ env: { DB_PATH: dbPath } }))
      vi.doMock('../../logger', () => ({
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), debug: vi.fn() },
      }))

      await import('../../db/client')

      expect(fs.existsSync(dbPath)).toBe(true)
      expect(fs.statSync(dbPath).mode & 0o777).toBe(0o600)
      expect(fs.existsSync(`${dbPath}-wal`)).toBe(false)
      expect(fs.existsSync(`${dbPath}-shm`)).toBe(false)
    },
    15000
  )

  it(
    'après migrate() + le second appel restrictDbFilePermissions() de index.ts, le fichier principal ET -wal/-shm sont 0600',
    async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipkeeper-fresh-db-'))
      const dbPath = path.join(tmpDir, 'shipkeeper.db')

      vi.doMock('../../config/env', () => ({ env: { DB_PATH: dbPath } }))
      vi.doMock('../../logger', () => ({
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), debug: vi.fn() },
      }))

      const { runMigrations } = await import('../../db/client')
      await runMigrations()

      // Migrations wrote data - the real first-write point where SQLite creates -wal/-shm.
      expect(fs.existsSync(`${dbPath}-wal`)).toBe(true)

      // Mirrors backend/index.ts: restrictDbFilePermissions(env.DB_PATH) called again after
      // runMigrations(), not just the one inside createDatabase().
      const { restrictDbFilePermissions } = await import('../../db/filePermissions')
      restrictDbFilePermissions(dbPath)

      expect(fs.statSync(dbPath).mode & 0o777).toBe(0o600)
      expect(fs.statSync(`${dbPath}-wal`).mode & 0o777).toBe(0o600)
      if (fs.existsSync(`${dbPath}-shm`)) {
        expect(fs.statSync(`${dbPath}-shm`).mode & 0o777).toBe(0o600)
      }
    },
    15000
  )

  it(
    "le second appel corrige explicitement -wal/-shm même dans un scénario où ils auraient été créés sans hériter du mode 0600 (ex: le premier appel avait échoué) - ne dépend pas du comportement d'héritage de permissions de SQLite",
    async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipkeeper-fresh-db-'))
      const dbPath = path.join(tmpDir, 'shipkeeper.db')
      const walPath = `${dbPath}-wal`
      const shmPath = `${dbPath}-shm`

      // Simulates -wal/-shm having been created while the main file was still at a
      // non-restricted mode (e.g. the createDatabase() chmod call failed and only WARNed) -
      // independent of whatever permission-inheritance behavior the underlying SQLite build
      // happens to have.
      fs.writeFileSync(dbPath, '')
      fs.writeFileSync(walPath, '')
      fs.writeFileSync(shmPath, '')
      fs.chmodSync(dbPath, 0o644)
      fs.chmodSync(walPath, 0o644)
      fs.chmodSync(shmPath, 0o644)

      const { restrictDbFilePermissions } = await import('../../db/filePermissions')
      restrictDbFilePermissions(dbPath)

      expect(fs.statSync(dbPath).mode & 0o777).toBe(0o600)
      expect(fs.statSync(walPath).mode & 0o777).toBe(0o600)
      expect(fs.statSync(shmPath).mode & 0o777).toBe(0o600)
    },
    15000
  )
})
