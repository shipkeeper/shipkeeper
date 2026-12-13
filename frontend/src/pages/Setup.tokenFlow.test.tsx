import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, fireEvent, cleanup } from '@testing-library/react'
import i18n from '../i18n'
import App from '../App'
import { SETUP_TOKEN_PATTERN } from '../../../shared/setupTokenFormat'

// Jeton d'installation, du lien jusqu'au POST /api/auth/setup : parcours complet d'une instance vierge (App réelle,
// API simulée comme un serveur neuf : aucun utilisateur, aucune session). Régression du 2026-12-03 : le lien de la
// racine (/?token=…), redirigé vers /setup, perdait le jeton et le formulaire envoyait token ''.
// Valeurs canari : jamais présentes ailleurs que dans le corps du POST.
const TOKEN = 'cafe'.repeat(16)
const PASSWORD = 'CanaryPassw0rd-7f3a'

// Une seule définition du format (shared/setupTokenFormat.ts), lue aussi par le serveur
// (backend/__tests__/services/setupToken.format.test.ts) : la remplacer ici doit changer la décision du formulaire.
const format = vi.hoisted(() => ({ override: null as RegExp | null }))
vi.mock('../../../shared/setupTokenFormat', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../shared/setupTokenFormat')>()
  return {
    get SETUP_TOKEN_PATTERN() { return format.override ?? actual.SETUP_TOKEN_PATTERN },
  }
})

interface Captured { body: Record<string, unknown> | null; posts: number }

function stubFreshServer(captured: Captured, postStatus = 200) {
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const method = init?.method ?? 'GET'
    const json = (status: number, data: unknown) =>
      Promise.resolve(new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } }))
    if (url === '/api/auth/me') return json(401, { error: 'Unauthorized' })
    if (url === '/api/auth/refresh') return json(401, { error: 'Unauthorized' })
    if (url === '/api/auth/logout') return json(200, {})
    if (url === '/api/auth/setup' && method === 'GET') return json(200, { setupRequired: true })
    if (url === '/api/auth/setup' && method === 'POST') {
      captured.posts += 1
      captured.body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>
      // Réponse du vrai serveur (setupSchema : token z.string().min(1)) pour un jeton vide.
      if (captured.body.token === '') return json(400, { error: 'Validation failed', issues: [{ path: ['token'], message: 'String must contain at least 1 character(s)' }] })
      if (postStatus !== 200) return json(postStatus, { error: 'x' })
      return json(200, { user: { id: 'u1', username: 'admin', role: 'admin' } })
    }
    return json(404, {})
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function tokenInput(container: HTMLElement): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>('#setup-token')
  if (input === null) throw new Error('champ du jeton absent')
  return input
}

async function openForm(container: HTMLElement) {
  fireEvent.click(await screen.findByRole('button', { name: i18n.t('auth.setup.begin') }))
  fireEvent.change(container.querySelector('#username')!, { target: { value: 'admin' } })
  fireEvent.change(container.querySelector('#password')!, { target: { value: PASSWORD } })
  fireEvent.change(container.querySelector('#confirm')!, { target: { value: PASSWORD } })
}

function submit() {
  fireEvent.click(screen.getByRole('button', { name: i18n.t('auth.setup.createAdmin') }))
}

describe('Installation : jeton du lien jusqu\'au POST /api/auth/setup', () => {
  let consoleCalls: unknown[][]

  beforeEach(() => {
    consoleCalls = []
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { consoleCalls.push(args) })
    }
    window.sessionStorage.clear()
    window.localStorage.clear()
    format.override = null
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('lien de la racine (/?token=…), redirigé vers /setup : le POST envoie le jeton du lien', async () => {
    window.history.replaceState({}, '', `/?token=${TOKEN}`)
    const captured: Captured = { body: null, posts: 0 }
    stubFreshServer(captured)
    const { container } = render(<App />)

    await waitFor(() => { expect(window.location.pathname).toBe('/setup') })
    await openForm(container)
    submit()
    await waitFor(() => { expect(captured.body).not.toBeNull() })

    expect(captured.body?.token).toBe(TOKEN)
  })

  it('lien direct (/setup?token=…) : champ prérempli, jeton retiré de l\'URL, autres paramètres gardés', async () => {
    window.history.replaceState({}, '', `/setup?lang=fr&token=${TOKEN}#x`)
    const captured: Captured = { body: null, posts: 0 }
    stubFreshServer(captured)
    const { container } = render(<App />)

    await openForm(container)
    expect(tokenInput(container).value).toBe(TOKEN)
    expect(window.location.href).not.toContain(TOKEN)
    expect(window.location.pathname + window.location.search + window.location.hash).toBe('/setup?lang=fr#x')
    submit()
    await waitFor(() => { expect(captured.body).not.toBeNull() })
    expect(captured.body?.token).toBe(TOKEN)
  })

  it('sans jeton dans le lien : jeton collé dans le champ (espaces retirés), envoyé tel quel', async () => {
    window.history.replaceState({}, '', '/setup')
    const captured: Captured = { body: null, posts: 0 }
    stubFreshServer(captured)
    const { container } = render(<App />)

    await openForm(container)
    expect(tokenInput(container).value).toBe('')
    fireEvent.change(tokenInput(container), { target: { value: `  ${TOKEN}\n` } })
    submit()
    await waitFor(() => { expect(captured.body).not.toBeNull() })
    expect(captured.body?.token).toBe(TOKEN)
  })

  it('jeton absent : aucun POST, message explicite', async () => {
    window.history.replaceState({}, '', '/setup')
    const captured: Captured = { body: null, posts: 0 }
    stubFreshServer(captured)
    const { container } = render(<App />)

    await openForm(container)
    submit()
    expect(await screen.findByText(i18n.t('auth.setup.error.tokenMissing'))).toBeInTheDocument()
    expect(captured.posts).toBe(0)
  })

  it('jeton de mauvais format (pas 64 caractères hexadécimaux) : aucun POST, message explicite', async () => {
    window.history.replaceState({}, '', '/setup')
    const captured: Captured = { body: null, posts: 0 }
    stubFreshServer(captured)
    const { container } = render(<App />)

    await openForm(container)
    fireEvent.change(tokenInput(container), { target: { value: TOKEN.slice(0, 63) + 'z' } })
    submit()
    expect(await screen.findByText(i18n.t('auth.setup.error.tokenFormat'))).toBeInTheDocument()
    expect(captured.posts).toBe(0)
  })

  it('champ du jeton obligatoire pour les technologies d\'assistance (aria-required), sans blocage natif (required)', async () => {
    window.history.replaceState({}, '', '/setup')
    stubFreshServer({ body: null, posts: 0 })
    const { container } = render(<App />)

    await openForm(container)
    expect(tokenInput(container).getAttribute('aria-required')).toBe('true')
    expect(tokenInput(container).required).toBe(false)
  })

  it.each([
    ['0123456789abcdef'.repeat(4), true],
    ['0123456789ABCDEF'.repeat(4), true],
    [`  ${TOKEN}\n`, true],
    [TOKEN.slice(0, 63), false],
    [TOKEN + 'a', false],
    [TOKEN.slice(0, 32) + ' ' + TOKEN.slice(33), false],
  ])('jeton %j : envoyé si et seulement si le format partagé l\'accepte (attendu : %s)', async (candidate, accepted) => {
    expect(SETUP_TOKEN_PATTERN.test(candidate.trim())).toBe(accepted)
    window.history.replaceState({}, '', '/setup')
    const captured: Captured = { body: null, posts: 0 }
    stubFreshServer(captured)
    const { container } = render(<App />)

    await openForm(container)
    fireEvent.change(tokenInput(container), { target: { value: candidate } })
    submit()
    if (accepted) {
      await waitFor(() => { expect(captured.posts).toBe(1) })
      expect(captured.body?.token).toBe(candidate.trim())
    } else {
      expect(await screen.findByText(i18n.t('auth.setup.error.tokenFormat'))).toBeInTheDocument()
      expect(captured.posts).toBe(0)
    }
  })

  it('le formulaire lit la définition partagée : la remplacer change sa décision', async () => {
    format.override = /^$/
    window.history.replaceState({}, '', `/setup?token=${TOKEN}`)
    const captured: Captured = { body: null, posts: 0 }
    stubFreshServer(captured)
    const { container } = render(<App />)

    await openForm(container)
    submit()
    expect(await screen.findByText(i18n.t('auth.setup.error.tokenFormat'))).toBeInTheDocument()
    expect(captured.posts).toBe(0)
  })

  it.each([
    [400, 'auth.setup.error.validation'],
    [401, 'auth.setup.error.tokenRejected'],
    [409, 'auth.setup.error.alreadyCompleted'],
    [429, 'auth.setup.error.rateLimited'],
    [500, 'auth.setup.error.generic'],
  ])('réponse %i du serveur : message distinct (%s)', async (status, key) => {
    window.history.replaceState({}, '', `/setup?token=${TOKEN}`)
    const captured: Captured = { body: null, posts: 0 }
    stubFreshServer(captured, status)
    const { container } = render(<App />)

    await openForm(container)
    submit()
    expect(await screen.findByText(i18n.t(key))).toBeInTheDocument()
    expect(captured.posts).toBe(1)
  })

  it('messages des réponses du serveur tous différents, en français et en anglais', () => {
    const keys = ['validation', 'tokenRejected', 'alreadyCompleted', 'rateLimited', 'generic', 'tokenMissing', 'tokenFormat']
    for (const lng of ['fr', 'en']) {
      const texts = keys.map(k => i18n.getFixedT(lng)(`auth.setup.error.${k}`))
      expect(new Set(texts).size).toBe(keys.length)
      for (const text of texts) expect(text).not.toMatch(/^auth\./)
    }
  })

  it('canari : mot de passe jamais dans l\'URL, la console ni le stockage du navigateur ; jeton jamais en console ni en stockage', async () => {
    window.history.replaceState({}, '', `/setup?token=${TOKEN}`)
    const captured: Captured = { body: null, posts: 0 }
    const fetchMock = stubFreshServer(captured)
    const { container } = render(<App />)

    await openForm(container)
    submit()
    await waitFor(() => { expect(captured.body).not.toBeNull() })

    expect(window.location.href).not.toContain(PASSWORD)
    // Seul le POST porte le mot de passe ou le jeton, et jamais dans son URL.
    for (const [input, init] of fetchMock.mock.calls) {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      expect(url).not.toContain(PASSWORD)
      expect(url).not.toContain(TOKEN)
      if (!(url === '/api/auth/setup' && init?.method === 'POST')) {
        expect(JSON.stringify(init ?? {})).not.toContain(PASSWORD)
        expect(JSON.stringify(init ?? {})).not.toContain(TOKEN)
      }
    }
    const consoleDump = JSON.stringify(consoleCalls)
    expect(consoleDump).not.toContain(PASSWORD)
    expect(consoleDump).not.toContain(TOKEN)
    const storageDump = JSON.stringify({ ...window.sessionStorage }) + JSON.stringify({ ...window.localStorage })
    expect(storageDump).not.toContain(PASSWORD)
    expect(storageDump).not.toContain(TOKEN)
  })
})
