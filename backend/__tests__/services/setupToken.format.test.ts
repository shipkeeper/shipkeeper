import { describe, it, expect, vi, beforeEach } from 'vitest'
import { SETUP_TOKEN_PATTERN } from '../../../shared/setupTokenFormat'

// Format du jeton d'installation : une seule définition (shared/setupTokenFormat.ts), lue par le serveur
// (validateSetupToken) et par le formulaire (frontend/src/pages/Setup.tsx, voir Setup.tokenFlow.test.tsx).
// Preuve côté serveur : remplacer la définition partagée change la décision de validateSetupToken.

const format = vi.hoisted(() => ({ override: null as RegExp | null }))

vi.mock('../../../shared/setupTokenFormat', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../shared/setupTokenFormat')>()
  return {
    get SETUP_TOKEN_PATTERN() { return format.override ?? actual.SETUP_TOKEN_PATTERN },
  }
})

vi.mock('../../config/env', () => ({ env: { SETUP_TOKEN_TTL_SECONDS: 900 } }))
vi.mock('../../logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('../../db/client', () => ({ getPreference: vi.fn().mockResolvedValue(null) }))

const HEX = '0123456789abcdef'.repeat(4)

beforeEach(() => { format.override = null })

describe('format du jeton d\'installation (shared/setupTokenFormat.ts)', () => {
  it.each([
    [HEX, true],
    [HEX.toUpperCase(), true],
    ['aB'.repeat(32), true],
    [HEX.slice(0, 63), false],
    [HEX + 'a', false],
    [HEX.slice(0, 63) + 'g', false],
    [` ${HEX}`, false],
    [`${HEX}\n`, false],
    [HEX.slice(0, 32) + ' ' + HEX.slice(33), false],
    ['', false],
  ])('%j : %s', (candidate, expected) => {
    expect(SETUP_TOKEN_PATTERN.test(candidate)).toBe(expected)
  })

  it('motif sans état (ni g ni y) : deux tests successifs du même jeton donnent la même réponse', () => {
    expect(SETUP_TOKEN_PATTERN.flags).toBe('i')
    expect([SETUP_TOKEN_PATTERN.test(HEX), SETUP_TOKEN_PATTERN.test(HEX)]).toEqual([true, true])
  })

  it('validateSetupToken lit la définition partagée : la remplacer change sa décision', async () => {
    const { initSetupToken, validateSetupToken } = await import('../../services/setupToken')
    const { logger } = await import('../../logger')
    await initSetupToken()
    const message = vi.mocked(logger.info).mock.calls[0]?.[1]
    const token = /Token: ([0-9a-f]{64})/.exec(typeof message === 'string' ? message : '')?.[1] ?? ''
    expect(validateSetupToken(token)).toBe(true)

    format.override = /^$/
    expect(validateSetupToken(token)).toBe(false)
  })
})
