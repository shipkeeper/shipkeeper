import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '../i18n'
import { Account } from './Account'

vi.mock('../lib/api', () => ({
  apiFetch: vi.fn(),
}))

// La version (GET /api/about) a son propre hook : mocké ici pour que les compteurs d'appels à apiFetch ne
// concernent que le changement de mot de passe.
let mockAbout: { version: string } | undefined
vi.mock('../hooks/useAbout', () => ({ useAbout: () => ({ data: mockAbout }) }))

import { apiFetch } from '../lib/api'

function renderAccount() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return render(
    <QueryClientProvider client={queryClient}>
      <Account />
    </QueryClientProvider>
  )
}

function fillForm(current: string, next: string, confirm: string) {
  fireEvent.change(screen.getByLabelText(/mot de passe actuel/i), { target: { value: current } })
  fireEvent.change(screen.getByLabelText(/nouveau mot de passe/i), { target: { value: next } })
  fireEvent.change(screen.getByLabelText(/confirmer le mot de passe/i), { target: { value: confirm } })
}

describe('Account - changement de mot de passe self-service', () => {
  const assignMock = vi.fn()

  beforeEach(() => {
    vi.mocked(apiFetch).mockReset()
    assignMock.mockClear()
    mockAbout = undefined
    Object.defineProperty(window, 'location', {
      value: { assign: assignMock },
      writable: true,
      configurable: true,
    })
  })

  it('soumission déclenche la modale AVANT toute requête réseau', () => {
    renderAccount()
    fillForm('OldPassword1!', 'NewPassword1!', 'NewPassword1!')
    fireEvent.click(screen.getByRole('button', { name: /changer le mot de passe/i }))

    expect(screen.getByText(/confirmer le changement de mot de passe/i)).toBeInTheDocument()
    expect(apiFetch).not.toHaveBeenCalled()
  })

  it('confirmation → requête envoyée, succès → window.location.assign appelé avec /login', async () => {
    vi.mocked(apiFetch).mockResolvedValue(new Response(JSON.stringify({ success: true }), { status: 200 }))
    renderAccount()
    fillForm('OldPassword1!', 'NewPassword1!', 'NewPassword1!')
    fireEvent.click(screen.getByRole('button', { name: /changer le mot de passe/i }))

    fireEvent.click(screen.getByRole('button', { name: /^confirmer$/i }))

    await waitFor(() => { expect(apiFetch).toHaveBeenCalledTimes(1) })
    const [url, init] = vi.mocked(apiFetch).mock.calls[0]
    expect(url).toBe('/api/auth/password')
    expect(JSON.parse(init!.body as string)).toEqual({ currentPassword: 'OldPassword1!', newPassword: 'NewPassword1!' })

    await waitFor(() => { expect(assignMock).toHaveBeenCalledWith('/login') })
  })

  it('mismatch confirmation/nouveau mot de passe → aucune requête envoyée, pas de modale', () => {
    renderAccount()
    fillForm('OldPassword1!', 'NewPassword1!', 'Different1!')
    fireEvent.click(screen.getByRole('button', { name: /changer le mot de passe/i }))

    expect(screen.queryByText(/confirmer le changement de mot de passe/i)).not.toBeInTheDocument()
    expect(screen.getByText(/mots de passe ne correspondent pas/i)).toBeInTheDocument()
    expect(apiFetch).not.toHaveBeenCalled()
  })

  it('échec (mauvais ancien mot de passe) → message générique inline, pas de redirection', async () => {
    vi.mocked(apiFetch).mockResolvedValue(new Response(null, { status: 401 }))
    renderAccount()
    fillForm('WrongPassword!', 'NewPassword1!', 'NewPassword1!')
    fireEvent.click(screen.getByRole('button', { name: /changer le mot de passe/i }))
    fireEvent.click(screen.getByRole('button', { name: /^confirmer$/i }))

    await waitFor(() => { expect(screen.getByText(/mot de passe actuel incorrect/i)).toBeInTheDocument() })
    expect(assignMock).not.toHaveBeenCalled()
  })
})

describe('Account - version (À propos)', () => {
  beforeEach(() => { mockAbout = undefined })

  it('version publiée → lien vers la release, nouvel onglet, rel="noopener noreferrer"', () => {
    mockAbout = { version: '1.0.2' }
    renderAccount()
    expect(screen.getByRole('heading', { name: /à propos/i })).toBeInTheDocument()
    const link = screen.getByRole('link', { name: 'v1.0.2' })
    expect(link).toHaveAttribute('href', 'https://github.com/shipkeeper/shipkeeper/releases/tag/v1.0.2')
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noopener noreferrer')
  })

  it.each(['dev', 'bc36285'])('%s → texte simple, aucun lien (pas de page de release)', version => {
    mockAbout = { version }
    renderAccount()
    expect(screen.getByText(version)).toBeInTheDocument()
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
  })

  it('version indisponible → aucune section À propos', () => {
    renderAccount()
    expect(screen.queryByRole('heading', { name: /à propos/i })).not.toBeInTheDocument()
  })
})
