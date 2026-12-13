import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readHoistSession, writeHoistSession, clearHoistSession } from './hoistSession'

// Stockage indisponible (navigation privée, stockage bloqué ou plein) : chaque accès protégé laisse une trace en
// console (console.warn), sans aucune donnée du suivi : ni jobId, ni valeur stockée, ni clé, ni message de l'erreur
// (le navigateur peut y citer la clé ou la valeur).

const JOB_ID = '6f1c2b0a-3d4e-4f5a-8b9c-0d1e2f3a4b5c'
const SESSION = { jobId: JOB_ID, stopWaitingAt: 1_764_000_000_000 }
const CANARY = 'canary-storage-message'

let warnCalls: unknown[][]

function storageError(): DOMException {
  return new DOMException(`${CANARY} shipkeeper:hoist:1:7 ${JOB_ID}`, 'QuotaExceededError')
}

function expectSafeWarning(operation: string) {
  expect(warnCalls).toHaveLength(1)
  const dump = JSON.stringify(warnCalls)
  for (const secret of [JOB_ID, CANARY, 'shipkeeper:hoist', String(SESSION.stopWaitingAt)]) expect(dump).not.toContain(secret)
  expect(dump).toContain(operation)
  expect(dump).toContain('QuotaExceededError')
}

beforeEach(() => {
  warnCalls = []
  vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { warnCalls.push(args) })
  window.sessionStorage.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('hoistSession : stockage indisponible', () => {
  it('lecture : pas de reprise, un avertissement sans donnée du suivi', () => {
    window.sessionStorage.setItem('shipkeeper:hoist:1:7', JSON.stringify(SESSION))
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw storageError() })

    expect(readHoistSession(1, 7)).toBeNull()
    expectSafeWarning('read')
  })

  it('écriture : le suivi continue, un avertissement sans donnée du suivi', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw storageError() })

    expect(() => { writeHoistSession(1, 7, SESSION) }).not.toThrow()
    expectSafeWarning('write')
  })

  it('effacement : sans effet, un avertissement sans donnée du suivi', () => {
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw storageError() })

    expect(() => { clearHoistSession(1, 7) }).not.toThrow()
    expectSafeWarning('clear')
  })

  it('stockage disponible : lecture, écriture et effacement sans avertissement', () => {
    writeHoistSession(1, 7, SESSION)
    expect(readHoistSession(1, 7)).toEqual(SESSION)
    clearHoistSession(1, 7)
    expect(readHoistSession(1, 7)).toBeNull()
    expect(warnCalls).toEqual([])
  })
})
