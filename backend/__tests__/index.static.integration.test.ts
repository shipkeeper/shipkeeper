import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { Router } from 'express'
import { createTestServer, type TestServer } from './helpers/testServer'

// Instancie createApp() en production : l'ordre express.static puis repli SPA est celui de la
// vraie factory. Le dossier servi est un dossier temporaire contenant le VRAI
// frontend/public/anchor.svg et un index.html témoin. Même stratégie que
// index.integration.test.ts pour neutraliser main() au chargement du module.
const REPO_ROOT = path.resolve(__dirname, '../..')
const FRONTEND_PUBLIC = path.join(REPO_ROOT, 'frontend/public')
const FAVICON_SOURCE = path.join(FRONTEND_PUBLIC, 'anchor.svg')
const PNG_ICONS = [
  { file: 'favicon-32x32.png', size: 32 },
  { file: 'apple-touch-icon.png', size: 180 },
]
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const SPA_MARKER = '<div id="root"></div>'

vi.mock('../config/env', () => ({
  env: {
    NODE_ENV: 'production',
    ALLOWED_ORIGINS: undefined,
    AUTH_SECRET: 'test-secret-for-index-static-integration'.padEnd(64, '-'),
    AUTH_PROXY_ENABLED: false,
    AUTH_PROXY_HEADER: 'Remote-User',
    trustedIpRanges: [],
  },
}))

vi.mock('../logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}))

vi.mock('../db/client', () => ({
  db: {},
  runMigrations: vi.fn().mockRejectedValue(new Error('migration boom, intentionnel : main() ne doit pas démarrer')),
}))

vi.mock('../db/backup', () => ({ backupDatabaseBeforeMigration: vi.fn() }))
vi.mock('../services/portainerStatus', () => ({
  refreshPortainerStatus: vi.fn(),
  startPortainerStatusMonitor: vi.fn(),
  getPortainerStatusResponse: vi.fn(),
}))
vi.mock('../services/deployQueue', () => ({ initDeployQueue: vi.fn() }))
vi.mock('../services/scheduler', () => ({ initScheduler: vi.fn() }))
vi.mock('../services/staleRecheck', () => ({ initStaleRecheckCron: vi.fn() }))
vi.mock('../routes/health', () => ({ healthRouter: Router() }))
vi.mock('../routes/publicConfig', () => ({ publicConfigRouter: Router() }))
vi.mock('../routes/auth', () => ({ authRouter: Router() }))
vi.mock('../routes/admin', () => ({ adminRouter: Router() }))
vi.mock('../routes/environments', () => ({ environmentsRouter: Router() }))
vi.mock('../routes/stacks', () => ({ stacksRouter: Router() }))
vi.mock('../routes/images', () => ({ imagesRouter: Router() }))
vi.mock('../routes/jobs', () => ({ jobsRouter: Router() }))
vi.mock('../routes/settings', () => ({ settingsRouter: Router() }))
vi.mock('../routes/logs', () => ({ logsRouter: Router() }))
vi.mock('../routes/scan', () => ({ scanRouter: Router() }))
vi.mock('../routes/portainer', () => ({ portainerRouter: Router() }))

describe('favicon en production', () => {
  let frontendDist: string
  let testServer: TestServer
  let baseUrl: string

  beforeAll(async () => {
    // main() échoue ici (runMigrations rejeté) et appelle process.exit(1) : même parade que
    // index.integration.test.ts, sinon le worker Vitest serait tué.
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)

    frontendDist = mkdtempSync(path.join(tmpdir(), 'shipkeeper-static-'))
    copyFileSync(FAVICON_SOURCE, path.join(frontendDist, 'anchor.svg'))
    for (const { file } of PNG_ICONS) copyFileSync(path.join(FRONTEND_PUBLIC, file), path.join(frontendDist, file))
    writeFileSync(path.join(frontendDist, 'index.html'), `<!doctype html>${SPA_MARKER}`)

    const { createApp } = await import('../index')
    testServer = await createTestServer(createApp(frontendDist))
    baseUrl = `http://127.0.0.1:${(testServer.server.address() as AddressInfo).port.toString()}`
  })

  afterAll(async () => {
    await testServer.close()
    rmSync(frontendDist, { recursive: true, force: true })
  })

  it('GET /anchor.svg renvoie image/svg+xml, pas index.html', async () => {
    const res = await fetch(`${baseUrl}/anchor.svg`)
    const body = await res.text()

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toMatch(/^image\/svg\+xml/)
    expect(body).toContain('<svg')
    expect(body).not.toContain(SPA_MARKER)
  })

  it.each(PNG_ICONS)('GET /$file renvoie image/png, un vrai PNG de ${size}x${size}', async ({ file, size }) => {
    const res = await fetch(`${baseUrl}/${file}`)
    const png = Buffer.from(await res.arrayBuffer())

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toMatch(/^image\/png/)
    expect(png.subarray(0, 8)).toEqual(PNG_SIGNATURE)
    // Largeur et hauteur : 8 et 12 octets après l'en-tête IHDR, qui commence à l'octet 8.
    expect(png.readUInt32BE(16)).toBe(size)
    expect(png.readUInt32BE(20)).toBe(size)
  })

  it("un fichier absent retombe sur le repli SPA : c'est ce que recevait /anchor.svg avant", async () => {
    const res = await fetch(`${baseUrl}/absent.svg`)

    expect(res.headers.get('content-type')).toMatch(/^text\/html/)
    expect(await res.text()).toContain(SPA_MARKER)
  })
})

describe('frontend/public/anchor.svg', () => {
  const svg = readFileSync(FAVICON_SOURCE, 'utf8')

  it('a pour trait la valeur du token --color-amber, jamais currentColor', () => {
    const css = readFileSync(path.join(REPO_ROOT, 'frontend/src/index.css'), 'utf8')
    const amber = /--color-amber:\s*(#[0-9a-f]{6})/i.exec(css)?.[1]

    expect(amber).toBeDefined()
    expect(svg).toContain(`stroke="${String(amber)}"`)
    expect(svg).not.toMatch(/="currentColor"/)
  })

  it('porte la mention de licence ISC de Lucide', () => {
    expect(svg).toContain('ISC License')
    expect(svg).toContain('Lucide')
  })
})
