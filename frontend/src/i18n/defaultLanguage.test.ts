import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// Langue de l'interface au premier affichage : un choix local (Paramètres) prime toujours ; sans lui,
// DEFAULT_LANGUAGE du serveur (GET /api/config/public) s'applique, et l'anglais si la lecture échoue.
// Ni la langue de repli ni le défaut serveur ne sont écrits dans localStorage : seul setUserLanguage l'est.
// Chaque échec (serveur, stockage) laisse un console.warn avec la raison seule, jamais le message de l'erreur.
// test-setup.ts fixe le français pour les autres tests : chaque cas repart d'un module neuf.

const STORAGE_KEY = 'shipkeeper.language'
const CANARY = 'canari-language-message'

let warnCalls: unknown[][]

async function freshI18n() {
  vi.resetModules()
  return import('./index')
}

function serverDefault(lng: 'fr' | 'en') {
  return vi.fn(() => Promise.resolve(new Response(JSON.stringify({ defaultLanguage: lng }), { status: 200 })))
}

function serverDown() {
  return vi.fn(() => Promise.reject(new TypeError(`${CANARY} Failed to fetch`)))
}

function storageError(name: 'SecurityError' | 'QuotaExceededError'): DOMException {
  return new DOMException(`${CANARY} ${STORAGE_KEY}`, name)
}

function expectSafeWarnings(reason: string) {
  const dump = JSON.stringify(warnCalls)
  expect(dump).toContain(reason)
  expect(dump).not.toContain(CANARY)
}

describe('langue de l\'interface au premier affichage', () => {
  beforeEach(() => {
    localStorage.removeItem(STORAGE_KEY)
    warnCalls = []
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { warnCalls.push(args) })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    localStorage.setItem(STORAGE_KEY, 'fr')
  })

  it('aucun choix local, serveur injoignable : anglais, rien n\'est mémorisé, un avertissement', async () => {
    vi.stubGlobal('fetch', serverDown())

    const { default: i18n } = await freshI18n()

    expect(i18n.language).toBe('en')
    expect(i18n.t('status.upToDate')).toBe('Up to date')
    expect(i18n.t('status.untracked')).toBe('Untracked')
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
    await vi.waitFor(() => { expect(warnCalls).toHaveLength(1) })
    expectSafeWarnings('TypeError')
  })

  it('aucun choix local, serveur en erreur HTTP : anglais, un avertissement avec le statut', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(CANARY, { status: 500 }))))

    const { default: i18n } = await freshI18n()

    await vi.waitFor(() => { expect(warnCalls).toHaveLength(1) })
    expect(i18n.language).toBe('en')
    expectSafeWarnings('HTTP 500')
  })

  it('aucun choix local, DEFAULT_LANGUAGE=fr : français, sans le mémoriser ni avertir', async () => {
    const fetchMock = serverDefault('fr')
    vi.stubGlobal('fetch', fetchMock)

    const { default: i18n } = await freshI18n()

    await vi.waitFor(() => { expect(i18n.language).toBe('fr') })
    expect(fetchMock).toHaveBeenCalledWith('/api/config/public', { credentials: 'include' })
    expect(i18n.t('status.upToDate')).toBe('À jour')
    // Non mémorisé : un changement ultérieur de DEFAULT_LANGUAGE sur le serveur s'applique encore.
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
    expect(warnCalls).toHaveLength(0)
  })

  it('choix local : prime, le défaut serveur n\'est pas lu', async () => {
    localStorage.setItem(STORAGE_KEY, 'en')
    const fetchMock = serverDefault('fr')
    vi.stubGlobal('fetch', fetchMock)

    const { default: i18n } = await freshI18n()

    expect(i18n.language).toBe('en')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  // Stockage bloqué par le navigateur : l'accès à window.localStorage lui-même lève une SecurityError.
  it('stockage illisible : l\'interface se charge, traité comme « aucun choix », défaut serveur appliqué', async () => {
    vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => { throw storageError('SecurityError') })
    vi.stubGlobal('fetch', serverDefault('fr'))

    const { default: i18n } = await freshI18n()

    await vi.waitFor(() => { expect(i18n.language).toBe('fr') })
    expect(warnCalls.length).toBeGreaterThan(0)
    expectSafeWarnings('SecurityError')
  })

  it('setUserLanguage : mémorise le choix puis change la langue', async () => {
    vi.stubGlobal('fetch', serverDown())
    const { default: i18n, setUserLanguage } = await freshI18n()

    await setUserLanguage('fr')

    expect(localStorage.getItem(STORAGE_KEY)).toBe('fr')
    expect(i18n.language).toBe('fr')
  })

  it('setUserLanguage, stockage indisponible : langue changée pour la session, avertissement avec la raison seule', async () => {
    vi.stubGlobal('fetch', serverDefault('en'))
    const { default: i18n, setUserLanguage } = await freshI18n()
    await vi.waitFor(() => { expect(i18n.language).toBe('en') })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw storageError('QuotaExceededError') })

    await setUserLanguage('fr')

    expect(i18n.language).toBe('fr')
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
    expect(warnCalls).toHaveLength(1)
    expectSafeWarnings('QuotaExceededError')
  })
})
