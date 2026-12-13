import { describe, it, expect, vi, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

vi.mock('../../logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    debug: vi.fn(),
  },
}))

describe('restrictDbFilePermissions', () => {
  let tmpDir: string

  afterEach(() => {
    vi.restoreAllMocks()
    vi.doUnmock('fs')
    vi.resetModules()
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('applique 0600 sur le fichier DB principal', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipkeeper-perms-'))
    const dbPath = path.join(tmpDir, 'shipkeeper.db')
    fs.writeFileSync(dbPath, '')
    fs.chmodSync(dbPath, 0o644)

    const { restrictDbFilePermissions } = await import('../../db/filePermissions')
    restrictDbFilePermissions(dbPath)

    expect(fs.statSync(dbPath).mode & 0o777).toBe(0o600)
  })

  it('est idempotent : un fichier pré-existant en 0644 (ex: volume déjà peuplé) passe à 0600', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipkeeper-perms-'))
    const dbPath = path.join(tmpDir, 'shipkeeper.db')
    fs.writeFileSync(dbPath, 'existing content')
    fs.chmodSync(dbPath, 0o644)
    expect(fs.statSync(dbPath).mode & 0o777).toBe(0o644)

    const { restrictDbFilePermissions } = await import('../../db/filePermissions')
    restrictDbFilePermissions(dbPath)

    expect(fs.statSync(dbPath).mode & 0o777).toBe(0o600)
  })

  it('applique aussi 0600 sur -wal/-shm quand ils existent, sans échouer si absents', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipkeeper-perms-'))
    const dbPath = path.join(tmpDir, 'shipkeeper.db')
    const walPath = `${dbPath}-wal`
    const shmPath = `${dbPath}-shm`
    fs.writeFileSync(dbPath, '')
    fs.writeFileSync(walPath, '')
    fs.chmodSync(dbPath, 0o644)
    fs.chmodSync(walPath, 0o644)
    // shmPath n'est volontairement pas créé

    const { restrictDbFilePermissions } = await import('../../db/filePermissions')
    expect(() => restrictDbFilePermissions(dbPath)).not.toThrow()

    expect(fs.statSync(dbPath).mode & 0o777).toBe(0o600)
    expect(fs.statSync(walPath).mode & 0o777).toBe(0o600)
    expect(fs.existsSync(shmPath)).toBe(false)
  })

  it('ignore :memory: sans tenter de chmod', async () => {
    const { restrictDbFilePermissions } = await import('../../db/filePermissions')
    expect(() => restrictDbFilePermissions(':memory:')).not.toThrow()
  })

  it('chmod qui échoue : WARN Pino avec le chemin concerné, jamais de throw ni de process.exit', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipkeeper-perms-'))
    const dbPath = path.join(tmpDir, 'shipkeeper.db')
    fs.writeFileSync(dbPath, '')

    // Node's fs module exposes non-configurable properties, so vi.spyOn(fs, 'chmodSync')
    // fails with "Cannot redefine property" - vi.mock is the only way to override a single
    // builtin fs export while keeping the rest of the real module for everything else here.
    vi.resetModules()
    vi.doMock('fs', async () => {
      const actual = await vi.importActual<typeof import('fs')>('fs')
      return {
        ...actual,
        chmodSync: () => {
          throw new Error('EPERM: operation not permitted')
        },
      }
    })
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)

    const { restrictDbFilePermissions } = await import('../../db/filePermissions')
    const { logger } = await import('../../logger')

    expect(() => restrictDbFilePermissions(dbPath)).not.toThrow()
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ path: dbPath }),
      expect.stringContaining('0600')
    )
    expect(exitSpy).not.toHaveBeenCalled()
  })
})
