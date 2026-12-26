import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Router } from 'express'

// Same predicate as backend/config/env.ts's isDockerhubConfigured() - inlined (not imported)
// because vi.mock factories are hoisted above all imports and can't reference outer-scope
// bindings not yet initialized at that point.
const mockIsDockerhubConfigured = (e: { DOCKERHUB_USERNAME?: string; DOCKERHUB_TOKEN?: string }) =>
  Boolean(e.DOCKERHUB_USERNAME && e.DOCKERHUB_TOKEN)

vi.mock('../config/env', () => ({
  env: { PORT: 3000, NODE_ENV: 'test', ALLOWED_ORIGINS: undefined },
  isDockerhubConfigured: mockIsDockerhubConfigured,
}))

vi.mock('../logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}))

vi.mock('../db/client', () => ({
  runMigrations: vi.fn().mockRejectedValue(new Error('migration boom')),
}))

vi.mock('../db/backup', () => ({
  backupDatabaseBeforeMigration: vi.fn(),
}))

vi.mock('../services/portainerStatus', () => ({
  refreshPortainerStatus: vi.fn(),
  startPortainerStatusMonitor: vi.fn(),
}))

vi.mock('../services/deployQueue', () => ({
  initDeployQueue: vi.fn(),
}))

vi.mock('../services/scheduler', () => ({
  initScheduler: vi.fn(),
}))

vi.mock('../services/staleRecheck', () => ({
  initStaleRecheckCron: vi.fn(),
}))

vi.mock('../middleware/auth', () => ({
  requireAuth: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}))

vi.mock('../middleware/rateLimit', () => ({
  authLimiter: (_req: unknown, _res: unknown, next: () => void) => next(),
  apiLimiter: (_req: unknown, _res: unknown, next: () => void) => next(),
  TRUST_PROXY: ['loopback', 'linklocal', 'uniquelocal'],
}))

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

describe('backend/index.ts startup failure', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('erreur non gérée au démarrage → logue fatal avec référence E013 puis process.exit(1)', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)

    await import('../index')
    // main() is a floating promise (main().catch(...)) - flush microtasks so the
    // rejection is observed before asserting on the logger/exit spies.
    await new Promise(resolve => setImmediate(resolve))

    const { logger } = await import('../logger')
    expect(logger.fatal).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      expect.stringContaining('(see docs/errors.md#e013)')
    )
    expect(exitSpy).toHaveBeenCalledWith(1)
  })
})

describe('backend/index.ts - WARN EXTERNAL_TLS_ENABLED non configuré au démarrage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.resetModules()
  })

  it('EXTERNAL_TLS_ENABLED_EXPLICIT=false → WARN Pino non-fatal avant même la tentative de migration', async () => {
    vi.doMock('../config/env', () => ({
      env: { PORT: 3000, NODE_ENV: 'test', ALLOWED_ORIGINS: undefined, EXTERNAL_TLS_ENABLED_EXPLICIT: false },
      isDockerhubConfigured: mockIsDockerhubConfigured,
    }))

    await import('../index')
    await new Promise(resolve => setImmediate(resolve))

    const { logger } = await import('../logger')
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('EXTERNAL_TLS_ENABLED is not configured'))
  })

  it('EXTERNAL_TLS_ENABLED_EXPLICIT=true → pas de WARN', async () => {
    vi.doMock('../config/env', () => ({
      env: {
        PORT: 3000,
        NODE_ENV: 'test',
        ALLOWED_ORIGINS: undefined,
        EXTERNAL_TLS_ENABLED_EXPLICIT: true,
        // Configured so the optional-services WARNs (added separately below) don't fire here -
        // this test only asserts on EXTERNAL_TLS_ENABLED.
        NTFY_URL: 'https://ntfy.example.com',
        NTFY_TOPIC: 'shipkeeper',
        // Absent : résumés LLM désactivés jusqu'à la V2, une valeur déclencherait le WARN
        // « LLM_* variables are ignored ».
        LLM_PLATFORM: undefined,
        AIRFLOW_URL: 'https://airflow.example.com',
        DOCKERHUB_USERNAME: 'someone',
        DOCKERHUB_TOKEN: 'token',
      },
      isDockerhubConfigured: mockIsDockerhubConfigured,
    }))

    await import('../index')
    await new Promise(resolve => setImmediate(resolve))

    const { logger } = await import('../logger')
    expect(logger.warn).not.toHaveBeenCalled()
  })
})

describe('backend/index.ts - WARN services optionnels non configurés au démarrage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.resetModules()
  })

  const baseEnv = {
    PORT: 3000,
    NODE_ENV: 'test',
    ALLOWED_ORIGINS: undefined,
    EXTERNAL_TLS_ENABLED_EXPLICIT: true,
  }

  it.each([
    {
      envOverrides: { NTFY_URL: undefined, NTFY_TOPIC: undefined },
      warnSubstring: 'ntfy is not configured',
      shouldWarn: true,
    },
    {
      envOverrides: { NTFY_URL: 'https://ntfy.example.com', NTFY_TOPIC: undefined },
      warnSubstring: 'NTFY_TOPIC is missing',
      shouldWarn: true,
    },
    {
      envOverrides: { NTFY_URL: undefined, NTFY_TOPIC: 'shipkeeper' },
      warnSubstring: 'NTFY_URL is missing',
      shouldWarn: true,
    },
    {
      envOverrides: { NTFY_URL: 'https://ntfy.example.com', NTFY_TOPIC: 'shipkeeper' },
      warnSubstring: 'ntfy is',
      shouldWarn: false,
    },
    // Résumés LLM et Airflow retirés de la V1 (T11) : aucun avertissement, variables présentes ou non.
    { envOverrides: { LLM_PLATFORM: 'ollama' }, warnSubstring: 'LLM', shouldWarn: false },
    { envOverrides: { LLM_PLATFORM: undefined }, warnSubstring: 'LLM', shouldWarn: false },
    {
      envOverrides: { PORTAINER_MIN_VERSION_IGNORED: true },
      warnSubstring: 'PORTAINER_MIN_VERSION is no longer used and is ignored',
      shouldWarn: true,
    },
    { envOverrides: { PORTAINER_MIN_VERSION_IGNORED: false }, warnSubstring: 'PORTAINER_MIN_VERSION', shouldWarn: false },
    { envOverrides: { SHIPKEEPER_VERSION_INVALID: true }, warnSubstring: 'SHIPKEEPER_VERSION invalide, remplacée par dev', shouldWarn: true },
    { envOverrides: { SHIPKEEPER_VERSION_INVALID: false }, warnSubstring: 'SHIPKEEPER_VERSION', shouldWarn: false },
    { envOverrides: { AIRFLOW_URL: undefined }, warnSubstring: 'Airflow', shouldWarn: false },
    { envOverrides: { AIRFLOW_URL: 'https://airflow.example.com' }, warnSubstring: 'Airflow', shouldWarn: false },
    {
      envOverrides: { DOCKERHUB_USERNAME: undefined, DOCKERHUB_TOKEN: undefined },
      warnSubstring: 'DockerHub credentials not configured',
      shouldWarn: true,
    },
    {
      envOverrides: { DOCKERHUB_USERNAME: 'someone', DOCKERHUB_TOKEN: undefined },
      warnSubstring: 'DockerHub credentials not configured',
      shouldWarn: true,
    },
    {
      envOverrides: { DOCKERHUB_USERNAME: 'someone', DOCKERHUB_TOKEN: 'token' },
      warnSubstring: 'DockerHub credentials not configured',
      shouldWarn: false,
    },
  ])('$envOverrides → WARN "$warnSubstring" attendu=$shouldWarn', async ({ envOverrides, warnSubstring, shouldWarn }) => {
    vi.doMock('../config/env', () => ({
      env: { ...baseEnv, ...envOverrides },
      isDockerhubConfigured: mockIsDockerhubConfigured,
    }))

    await import('../index')
    await new Promise(resolve => setImmediate(resolve))

    const { logger } = await import('../logger')
    const assertion = shouldWarn ? expect(logger.warn) : expect(logger.warn).not
    assertion.toHaveBeenCalledWith(expect.stringContaining(warnSubstring))
  })
})

describe('backend/index.ts - Portainer indisponible au démarrage : mode dégradé, jamais de process.exit', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.resetModules()
  })

  it.each(['unreachable', 'auth_failed', 'too_old'])(
    'Portainer %s → le serveur démarre quand même et la revérification périodique est lancée',
    async portainerStatus => {
      vi.doMock('../config/env', () => ({
        env: { PORT: 0, NODE_ENV: 'test', ALLOWED_ORIGINS: undefined, EXTERNAL_TLS_ENABLED_EXPLICIT: true },
        isDockerhubConfigured: mockIsDockerhubConfigured,
      }))
      vi.doMock('../db/client', () => ({ runMigrations: vi.fn().mockResolvedValue(undefined) }))
      vi.doMock('../db/filePermissions', () => ({ restrictDbFilePermissions: vi.fn() }))
      vi.doMock('../services/setupToken', () => ({ initSetupToken: vi.fn().mockResolvedValue(undefined) }))
      const refresh = vi.fn().mockResolvedValue({ status: portainerStatus, version: null, checkedAt: '2026-10-24T10:00:00.000Z' })
      const startMonitor = vi.fn()
      vi.doMock('../services/portainerStatus', () => ({
        refreshPortainerStatus: refresh,
        startPortainerStatusMonitor: startMonitor,
      }))
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
      const express = (await import('express')).default
      const listenSpy = vi
        .spyOn(express.application, 'listen')
        .mockImplementation(function (this: unknown, ...args: unknown[]) {
          const callback = args.find(a => typeof a === 'function') as (() => void) | undefined
          callback?.()
          return {} as ReturnType<typeof express.application.listen>
        })

      await import('../index')
      await vi.waitFor(() => {
        expect(listenSpy).toHaveBeenCalled()
      })

      expect(refresh).toHaveBeenCalledTimes(1)
      expect(startMonitor).toHaveBeenCalledTimes(1)
      expect(exitSpy).not.toHaveBeenCalled()
      const { logger } = await import('../logger')
      expect(logger.fatal).not.toHaveBeenCalled()
      listenSpy.mockRestore()
      exitSpy.mockRestore()
    }
  )
})
