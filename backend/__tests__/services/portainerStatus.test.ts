import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { PortainerCheckResult } from '../../services/portainer'

vi.mock('../../logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}))

vi.mock('../../services/portainer', () => ({
  checkPortainer: vi.fn(),
}))

type StatusModule = typeof import('../../services/portainerStatus')

const OK: PortainerCheckResult = { status: 'ok', version: '2.45.2' }
const UNREACHABLE: PortainerCheckResult = { status: 'unreachable', version: null, detail: 'connect ECONNREFUSED' }
const AUTH_FAILED: PortainerCheckResult = { status: 'auth_failed', version: '2.45.2', httpStatus: 401 }
const TOO_OLD: PortainerCheckResult = { status: 'too_old', version: '2.20.0' }

describe('portainerStatus - état Portainer mis en cache, mode dégradé sans process.exit', () => {
  let status: StatusModule
  let mockCheck: ReturnType<typeof vi.fn>
  let logger: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn>; fatal: ReturnType<typeof vi.fn> }
  let exitSpy: ReturnType<typeof vi.spyOn>

  // Fait passer le délai minimal entre deux revérifications.
  const pastThrottle = async () => {
    await vi.advanceTimersByTimeAsync(status.PORTAINER_RECHECK_MIN_INTERVAL_MS)
  }

  beforeEach(async () => {
    vi.useFakeTimers()
    // Le calcul « non maintenue » dépend du jour : 2.45 LTS maintenue, 2.33 non.
    vi.setSystemTime(new Date('2026-10-24T12:00:00Z'))
    vi.resetModules()
    vi.clearAllMocks()
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    mockCheck = (await import('../../services/portainer')).checkPortainer as ReturnType<typeof vi.fn>
    logger = (await import('../../logger')).logger as unknown as typeof logger
    status = await import('../../services/portainerStatus')
  })

  afterEach(() => {
    status.stopPortainerStatusMonitor()
    expect(exitSpy).not.toHaveBeenCalled()
    expect(logger.fatal).not.toHaveBeenCalled()
    exitSpy.mockRestore()
    vi.useRealTimers()
  })

  it('avant la première vérification : injoignable, jamais vérifié, hissage refusé (E001)', () => {
    expect(status.getPortainerStatus()).toEqual({ status: 'unreachable', version: null, checkedAt: null })
    expect(status.getHoistBlocker()).toEqual({ portainerStatus: 'unreachable', code: 'E001' })
  })

  it.each([
    { result: UNREACHABLE, code: 'E001', message: 'unreachable' },
    { result: AUTH_FAILED, code: 'E002', message: 'authentication failed \\(401\\)' },
    { result: TOO_OLD, code: 'E003', message: 'not supported' },
  ])('démarrage avec Portainer $result.status → état exposé, hissage refusé ($code), log error unique', async ({ result, code, message }) => {
    mockCheck.mockResolvedValue(result)

    const snapshot = await status.refreshPortainerStatus()

    expect(snapshot.status).toBe(result.status)
    expect(snapshot.checkedAt).not.toBeNull()
    expect(status.getHoistBlocker()).toEqual({ portainerStatus: result.status, code })
    expect(logger.error).toHaveBeenCalledTimes(1)
    const loggedMessage = logger.error.mock.calls[0]?.at(-1) as string
    expect(loggedMessage).toMatch(new RegExp(`${message}.*docs/errors\\.md#${code.toLowerCase()}`))

    // Même état aux vérifications suivantes : aucun nouveau log.
    await pastThrottle()
    await status.refreshPortainerStatus()
    await pastThrottle()
    await status.refreshPortainerStatus()
    expect(mockCheck).toHaveBeenCalledTimes(3)
    expect(logger.error).toHaveBeenCalledTimes(1)
  })

  it('clé reconnue sans les droits nécessaires (403) → auth_failed, log E002 citant le 403', async () => {
    mockCheck.mockResolvedValue({ status: 'auth_failed', version: '2.45.2', httpStatus: 403 })

    await status.refreshPortainerStatus()

    expect(status.getHoistBlocker()).toEqual({ portainerStatus: 'auth_failed', code: 'E002' })
    expect(logger.error).toHaveBeenCalledWith(
      'Portainer authentication failed (403) - check your credentials (see docs/errors.md#e002)'
    )
  })

  it('démarrage normal → ok, hissage permis, log info « version check passed »', async () => {
    mockCheck.mockResolvedValue(OK)

    await status.refreshPortainerStatus()

    expect(status.getPortainerStatus()).toMatchObject({ status: 'ok', version: '2.45.2' })
    expect(status.getHoistBlocker()).toBeNull()
    expect(logger.info).toHaveBeenCalledWith({ version: '2.45.2' }, 'Portainer version check passed')
    expect(logger.error).not.toHaveBeenCalled()
  })

  it.each([UNREACHABLE, AUTH_FAILED, TOO_OLD])(
    'retour à la normale après $status, sans redémarrage : ok, hissage de nouveau permis',
    async degraded => {
      mockCheck.mockResolvedValueOnce(degraded).mockResolvedValueOnce(OK)

      await status.refreshPortainerStatus()
      expect(status.getHoistBlocker()).not.toBeNull()

      await pastThrottle()
      await status.refreshPortainerStatus()

      expect(status.getPortainerStatus().status).toBe('ok')
      expect(status.getHoistBlocker()).toBeNull()
      expect(logger.info).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('available again'))
    }
  )

  it('la dernière version détectée est conservée quand Portainer devient injoignable', async () => {
    mockCheck.mockResolvedValueOnce(OK).mockResolvedValueOnce(UNREACHABLE)

    await status.refreshPortainerStatus()
    await pastThrottle()
    await status.refreshPortainerStatus()

    expect(status.getPortainerStatus()).toMatchObject({ status: 'unreachable', version: '2.45.2' })
  })

  it('revérification à la demande : un résultat récent est renvoyé sans appel sortant', async () => {
    mockCheck.mockResolvedValue(UNREACHABLE)

    const first = await status.refreshPortainerStatus()
    await vi.advanceTimersByTimeAsync(status.PORTAINER_RECHECK_MIN_INTERVAL_MS - 1)
    for (let i = 0; i < 10; i++) {
      expect(await status.refreshPortainerStatus()).toBe(first)
    }
    expect(mockCheck).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1)
    await status.refreshPortainerStatus()
    expect(mockCheck).toHaveBeenCalledTimes(2)
  })

  it('appels simultanés pendant une vérification → une seule requête vers Portainer', async () => {
    let resolveCheck: (r: PortainerCheckResult) => void = () => undefined
    mockCheck.mockReturnValue(new Promise<PortainerCheckResult>(resolve => { resolveCheck = resolve }))

    const calls = [status.refreshPortainerStatus(), status.refreshPortainerStatus(), status.refreshPortainerStatus()]
    resolveCheck(OK)
    await Promise.all(calls)

    expect(mockCheck).toHaveBeenCalledTimes(1)
  })

  it('checkPortainer qui lèverait malgré tout → unreachable, jamais de promesse rejetée', async () => {
    mockCheck.mockRejectedValue(new Error('boom'))

    await expect(status.refreshPortainerStatus()).resolves.toMatchObject({ status: 'unreachable' })
  })

  it('vérification périodique : un Portainer revenu en ligne est pris en compte sans redémarrage', async () => {
    mockCheck.mockResolvedValueOnce(UNREACHABLE).mockResolvedValue(OK)
    await status.refreshPortainerStatus()
    status.startPortainerStatusMonitor()

    await vi.advanceTimersByTimeAsync(status.PORTAINER_CHECK_INTERVAL_MS)

    expect(mockCheck).toHaveBeenCalledTimes(2)
    expect(status.getPortainerStatus().status).toBe('ok')
  })

  it('version trop ancienne : log error au démarrage puis à chaque changement de version détecté', async () => {
    mockCheck
      .mockResolvedValueOnce(TOO_OLD)
      .mockResolvedValueOnce(TOO_OLD)
      .mockResolvedValueOnce({ status: 'too_old', version: '2.21.0' })

    await status.refreshPortainerStatus()
    await pastThrottle()
    await status.refreshPortainerStatus()
    await pastThrottle()
    await status.refreshPortainerStatus()

    expect(logger.error).toHaveBeenCalledTimes(2)
    expect(logger.error).toHaveBeenLastCalledWith(
      { version: '2.21.0', minimumRequired: '2.27.0' },
      expect.stringContaining('Portainer version 2.21.0 not supported - requires >= 2.27.0')
    )
  })

  it('version non maintenue mais compatible : warn au démarrage (une fois), hissage permis', async () => {
    mockCheck.mockResolvedValue({ status: 'ok', version: '2.33.6' })

    await status.refreshPortainerStatus()
    await pastThrottle()
    await status.refreshPortainerStatus()

    expect(status.getHoistBlocker()).toBeNull()
    expect(logger.warn).toHaveBeenCalledTimes(1)
    expect(logger.warn).toHaveBeenCalledWith(
      { version: '2.33.6', maintainedLines: ['2.39', '2.45'] },
      expect.stringContaining('no longer maintained')
    )
    expect(logger.error).not.toHaveBeenCalled()
  })

  it('version compatible et maintenue : ni warn ni error', async () => {
    mockCheck.mockResolvedValue(OK)

    await status.refreshPortainerStatus()

    expect(logger.warn).not.toHaveBeenCalled()
    expect(logger.error).not.toHaveBeenCalled()
  })

  describe('getPortainerStatusResponse - calculé depuis le cache', () => {
    it('avant toute version détectée : version, compatible et maintained à null', () => {
      expect(status.getPortainerStatusResponse()).toEqual({
        status: 'unreachable',
        checkedAt: null,
        version: null,
        compatible: null,
        maintained: null,
        minimumRequired: '2.27.0',
        maintainedLines: [
          { line: '2.39', endOfSupport: '2026-11' },
          { line: '2.45', endOfSupport: '2027-05' },
        ],
      })
    })

    it.each([
      { result: OK, compatible: true, maintained: true },
      { result: { status: 'ok', version: '2.33.6' }, compatible: true, maintained: false },
      { result: TOO_OLD, compatible: false, maintained: false },
    ])('$result.version → compatible $compatible, maintained $maintained', async ({ result, compatible, maintained }) => {
      mockCheck.mockResolvedValue(result)
      await status.refreshPortainerStatus()

      expect(status.getPortainerStatusResponse()).toMatchObject({ version: result.version, compatible, maintained })
    })

    it('Portainer devenu injoignable : dernière version connue toujours exposée', async () => {
      mockCheck.mockResolvedValueOnce(OK).mockResolvedValueOnce(UNREACHABLE)
      await status.refreshPortainerStatus()
      await pastThrottle()
      await status.refreshPortainerStatus()

      expect(status.getPortainerStatusResponse()).toMatchObject({ version: '2.45.2', compatible: true })
    })

    it("n'appelle jamais checkPortainer", () => {
      status.getPortainerStatusResponse()
      expect(mockCheck).not.toHaveBeenCalled()
    })
  })
})
