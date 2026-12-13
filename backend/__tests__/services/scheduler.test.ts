import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../db/client', () => ({
  db: {
    selectFrom: vi.fn(),
    deleteFrom: vi.fn(),
  },
}))

vi.mock('../../services/scanner', () => ({
  runScan: vi.fn(),
}))

vi.mock('../../logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}))

vi.mock('node-cron', () => {
  const taskStop = vi.fn()
  const schedule = vi.fn().mockReturnValue({ stop: taskStop })
  const validate = vi.fn().mockReturnValue(true)
  return { default: { schedule, validate } }
})

import { db } from '../../db/client'
import cron from 'node-cron'
import { logger } from '../../logger'
import { runScan } from '../../services/scanner'
import { initScheduler, restartScheduler } from '../../services/scheduler'

const mockRunScan = runScan as ReturnType<typeof vi.fn>

const mockDb = db as unknown as {
  selectFrom: ReturnType<typeof vi.fn>
  deleteFrom: ReturnType<typeof vi.fn>
}
const mockCron = cron as unknown as {
  schedule: ReturnType<typeof vi.fn>
  validate: ReturnType<typeof vi.fn>
}

function makeSelectChain(value: unknown) {
  const chain = { select: vi.fn(), where: vi.fn(), executeTakeFirst: vi.fn().mockResolvedValue(value) }
  chain.select.mockReturnValue(chain)
  chain.where.mockReturnValue(chain)
  return chain
}

function makeDeleteChain(numDeletedRows = 2) {
  const chain = { where: vi.fn(), executeTakeFirst: vi.fn().mockResolvedValue({ numDeletedRows }) }
  chain.where.mockReturnValue(chain)
  return chain
}

beforeEach(() => {
  vi.clearAllMocks()
  mockCron.schedule.mockReturnValue({ stop: vi.fn() })
  mockCron.validate.mockReturnValue(true)
  mockDb.selectFrom.mockReturnValue(makeSelectChain({ value: '"0 23 * * 0"' }))
  mockDb.deleteFrom.mockReturnValue(makeDeleteChain())
})

describe('initScheduler', () => {
  it('reads cron expr from preferences and schedules task', async () => {
    await initScheduler()

    expect(mockCron.validate).toHaveBeenCalledWith('0 23 * * 0')
    expect(mockCron.schedule).toHaveBeenCalledWith('0 23 * * 0', expect.any(Function))
  })

  it('does not start scheduler on invalid cron expr', async () => {
    mockCron.validate.mockReturnValue(false)

    await initScheduler()

    expect(mockCron.schedule).not.toHaveBeenCalled()
  })

  it('falls back to default expr when preference missing', async () => {
    mockDb.selectFrom.mockReturnValue(makeSelectChain(undefined))

    await initScheduler()

    expect(mockCron.validate).toHaveBeenCalledWith('0 23 * * 0')
  })

  it('purges expired sessions immediately at startup', async () => {
    await initScheduler()

    expect(mockDb.deleteFrom).toHaveBeenCalledWith('user_sessions')
  })

  it('purges expired sessions even when cron expr is invalid', async () => {
    mockCron.validate.mockReturnValue(false)

    await initScheduler()

    expect(mockDb.deleteFrom).toHaveBeenCalledWith('user_sessions')
    expect(mockCron.schedule).not.toHaveBeenCalled()
  })
})

describe('initScheduler - daily session cleanup', () => {
  it('schedules a daily cron at 0 0 * * * for session cleanup', async () => {
    await initScheduler()

    expect(mockCron.schedule).toHaveBeenCalledWith('0 0 * * *', expect.any(Function))
  })

  it('daily cleanup calls db.deleteFrom(user_sessions)', async () => {
    await initScheduler()

    // Find the callback registered for the daily cleanup cron
    const calls = mockCron.schedule.mock.calls as [string, () => void][]
    const dailyCall = calls.find(([expr]) => expr === '0 0 * * *')
    expect(dailyCall).toBeDefined()

    // Invoke the callback and let it settle
    await dailyCall![1]()
    await vi.runAllTimersAsync().catch(() => { /* no fake timers */ })

    // Allow microtasks to flush
    await Promise.resolve()

    expect(mockDb.deleteFrom).toHaveBeenCalledWith('user_sessions')
  })

  it('daily cleanup does not throw when db.deleteFrom fails', async () => {
    mockDb.deleteFrom.mockReturnValue({
      where: vi.fn().mockReturnValue({
        executeTakeFirst: vi.fn().mockRejectedValue(new Error('DB error')),
      }),
    })

    await initScheduler()

    const calls = mockCron.schedule.mock.calls as [string, () => void][]
    const dailyCall = calls.find(([expr]) => expr === '0 0 * * *')
    expect(dailyCall).toBeDefined()

    // callback returns void (not a Promise) - verify it doesn't throw synchronously
    // and that the async purge (voided internally) doesn't cause an unhandled rejection
    expect(() => { dailyCall![1]() }).not.toThrow()
    await Promise.resolve() // flush microtasks
  })
})

describe('restartScheduler', () => {
  it('stops current task and starts new one', async () => {
    const mockStop = vi.fn()
    mockCron.schedule.mockReturnValue({ stop: mockStop })

    await initScheduler()
    restartScheduler('0 6 * * *')

    expect(mockStop).toHaveBeenCalled()
    expect(mockCron.schedule).toHaveBeenLastCalledWith('0 6 * * *', expect.any(Function))
  })

  it('stops scheduler on invalid new expression', async () => {
    const mockStop = vi.fn()
    mockCron.schedule.mockReturnValue({ stop: mockStop })

    await initScheduler()
    mockCron.validate.mockReturnValue(false)

    restartScheduler('invalid')

    expect(mockStop).toHaveBeenCalled()
    // initScheduler schedules 2 tasks (scan cron + daily session cleanup); restartScheduler adds 0 on invalid expr
    expect(mockCron.schedule).toHaveBeenCalledTimes(2)
  })
})

describe('sondage cron - une erreur ne doit jamais arrêter le processus', () => {
  // Fonction de rappel enregistrée pour le sondage (le 1er cron.schedule ; le 2e est la purge
  // quotidienne des sessions).
  async function fireScheduledScan(): Promise<void> {
    const scanCallback = mockCron.schedule.mock.calls[0]?.[1] as () => void
    scanCallback()
    await new Promise(resolve => setImmediate(resolve))
  }

  it.each([
    ['Portainer injoignable', new TypeError('fetch failed')],
    ['clé API refusée', new Error('PORTAINER_AUTH_FAILED')],
    ['erreur HTTP', new Error('PORTAINER_HTTP_ERROR_503')],
  ])('%s → erreur journalisée, aucune promesse rejetée non gérée', async (_label, error) => {
    mockRunScan.mockRejectedValue(error)
    await initScheduler()

    await fireScheduledScan()

    expect(mockRunScan).toHaveBeenCalledWith('cron', 'Scheduler')
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: error.message }),
      'Scheduled scan failed'
    )
  })

  it('sondage déjà en cours (SCAN_IN_PROGRESS) → simple info, pas une erreur', async () => {
    mockRunScan.mockRejectedValue(new Error('SCAN_IN_PROGRESS'))
    await initScheduler()

    await fireScheduledScan()

    expect(logger.info).toHaveBeenCalledWith('Scheduled scan skipped - another scan is already running')
    expect(logger.error).not.toHaveBeenCalledWith(expect.anything(), 'Scheduled scan failed')
  })

  it('après restartScheduler, la nouvelle tâche absorbe aussi les erreurs', async () => {
    mockRunScan.mockRejectedValue(new TypeError('fetch failed'))
    restartScheduler('0 6 * * *')

    const scanCallback = mockCron.schedule.mock.calls.at(-1)?.[1] as () => void
    scanCallback()
    await new Promise(resolve => setImmediate(resolve))

    expect(logger.error).toHaveBeenCalledWith(expect.anything(), 'Scheduled scan failed')
  })
})

