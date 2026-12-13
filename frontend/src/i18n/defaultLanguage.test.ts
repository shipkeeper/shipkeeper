import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// Anglais par défaut (V1, T12) : sans langue choisie sur ce navigateur, l'interface est en anglais. Un choix
// local prime toujours. test-setup.ts fixe le français pour les autres tests : chaque cas repart d'un module neuf.
// Limite connue (V1, « Après V1 ») : i18next écrit la langue de repli dans localStorage dès son
// initialisation, avant la lecture de /api/config/public ; un DEFAULT_LANGUAGE=fr du serveur n'atteint donc pas
// l'interface. La langue de repli décide seule.

const STORAGE_KEY = 'shipkeeper.language'

async function freshI18n() {
  vi.resetModules()
  return (await import('./index')).default
}

describe('langue de l\'interface au premier affichage (T12)', () => {
  beforeEach(() => {
    localStorage.removeItem(STORAGE_KEY)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.setItem(STORAGE_KEY, 'fr')
  })

  it('aucun choix local : anglais', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))))

    const i18n = await freshI18n()

    expect(i18n.language).toBe('en')
    expect(i18n.t('status.upToDate')).toBe('Up to date')
    expect(i18n.t('status.untracked')).toBe('Untracked')
  })

  it('choix local : prime', async () => {
    localStorage.setItem(STORAGE_KEY, 'fr')
    vi.stubGlobal('fetch', vi.fn())

    const i18n = await freshI18n()

    expect(i18n.language).toBe('fr')
    expect(i18n.t('status.upToDate')).toBe('À jour')
  })
})
