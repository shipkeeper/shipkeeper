import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import '../../i18n'

let mockAbout: { version: string } | undefined
vi.mock('../../hooks/useAbout', () => ({ useAbout: () => ({ data: mockAbout }) }))
vi.mock('../../stores/auth', () => ({
  useAuthStore: (selector: (s: { user: { username: string; role: string } }) => unknown) =>
    selector({ user: { username: 'alice', role: 'viewer' } }),
}))
vi.mock('../../lib/api', () => ({ apiFetch: vi.fn() }))

import { Sidebar } from './Sidebar'

function renderSidebar(collapsed: boolean) {
  return render(<MemoryRouter><Sidebar collapsed={collapsed} onToggle={() => {}} onDismiss={() => {}} /></MemoryRouter>)
}

describe('Sidebar - version sous le logo', () => {
  beforeEach(() => { mockAbout = undefined })

  it('dépliée, version publiée → lien vers la release, nouvel onglet, rel="noopener noreferrer"', () => {
    mockAbout = { version: '1.0.2' }
    renderSidebar(false)
    const link = screen.getByRole('link', { name: 'v1.0.2' })
    expect(link).toHaveAttribute('href', 'https://github.com/shipkeeper/shipkeeper/releases/tag/v1.0.2')
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noopener noreferrer')
  })

  it('dépliée, dev → texte simple, aucun lien de release', () => {
    mockAbout = { version: 'dev' }
    renderSidebar(false)
    expect(screen.getByText('dev')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /dev/ })).not.toBeInTheDocument()
  })

  it('repliée → version absente du texte, lisible dans le title et le nom accessible de l’ancre', () => {
    mockAbout = { version: '1.0.2' }
    renderSidebar(true)
    expect(screen.queryByText('v1.0.2')).not.toBeInTheDocument()
    const anchor = screen.getByRole('img', { name: 'ShipKeeper v1.0.2' })
    expect(anchor).toHaveAttribute('title', 'ShipKeeper v1.0.2')
  })

  it('version indisponible → logo seul, sans version', () => {
    renderSidebar(false)
    expect(screen.getByText('ShipKeeper')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /^v\d/ })).not.toBeInTheDocument()
  })
})

describe('Sidebar - fermeture du menu superposé (écran étroit)', () => {
  function stubNarrowScreen(matches: boolean) {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches })))
  }
  function renderOpen(onDismiss: () => void) {
    render(<MemoryRouter><Sidebar collapsed={false} onToggle={() => {}} onDismiss={onDismiss} /></MemoryRouter>)
  }

  beforeEach(() => { mockAbout = undefined })
  afterEach(() => { vi.unstubAllGlobals() })

  it('écran étroit, clic sur le fond : fermeture, focus rendu au bouton de la sidebar', () => {
    stubNarrowScreen(true)
    const onDismiss = vi.fn()
    renderOpen(onDismiss)

    fireEvent.click(screen.getByRole('button', { name: 'Fermer le menu' }))

    expect(onDismiss).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Réduire la sidebar' })).toHaveFocus()
  })

  it('écran étroit, Échap : fermeture, focus rendu au bouton de la sidebar', () => {
    stubNarrowScreen(true)
    const onDismiss = vi.fn()
    renderOpen(onDismiss)

    fireEvent.keyDown(document, { key: 'Escape' })

    expect(onDismiss).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Réduire la sidebar' })).toHaveFocus()
  })

  it('grand écran, Échap : aucun effet', () => {
    stubNarrowScreen(false)
    const onDismiss = vi.fn()
    renderOpen(onDismiss)

    fireEvent.keyDown(document, { key: 'Escape' })

    expect(onDismiss).not.toHaveBeenCalled()
  })

  it('repliée : ni fond, ni écoute d\'Échap', () => {
    stubNarrowScreen(true)
    const onDismiss = vi.fn()
    render(<MemoryRouter><Sidebar collapsed onToggle={() => {}} onDismiss={onDismiss} /></MemoryRouter>)

    fireEvent.keyDown(document, { key: 'Escape' })

    expect(screen.queryByRole('button', { name: 'Fermer le menu' })).not.toBeInTheDocument()
    expect(onDismiss).not.toHaveBeenCalled()
  })
})
