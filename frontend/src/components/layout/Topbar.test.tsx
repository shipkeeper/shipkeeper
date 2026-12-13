import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from '../../i18n'

let mockSelectedEnvId: number | null = null

vi.mock('../../stores/auth', () => ({
  useAuthStore: (selector: (s: { user: { role: string } }) => unknown) =>
    selector({ user: { role: 'operator' } }),
}))

vi.mock('../../stores/theme', () => ({
  useThemeStore: () => ({ theme: 'light', toggleTheme: vi.fn() }),
}))

vi.mock('../../stores/dashboard', () => ({
  useDashboardStore: (selector: (s: { selectedEnvId: number | null }) => unknown) =>
    selector({ selectedEnvId: mockSelectedEnvId }),
}))

vi.mock('../../hooks/useScan', () => ({
  useScan: () => ({ scan: vi.fn(), isRunning: false, lastScanAt: null }),
}))

vi.mock('../../hooks/usePortainerStatus', () => ({
  usePortainerStatus: () => ({ status: 'ok', checkedAt: null, isDegraded: false }),
}))

vi.mock('../../hooks/useEnvironments', () => ({
  useEnvironments: () => ({
    data: [
      { id: 1, name: 'staging', status: 1, url: '', stackCount: 0 },
      { id: 2, name: 'production', status: 1, url: '', stackCount: 0 },
    ],
    isError: false,
  }),
}))

import { Topbar } from './Topbar'

describe('Topbar - SONDER button label', () => {
  beforeEach(() => {
    mockSelectedEnvId = null
  })

  it('shows "(Tous)" when no environment is selected (default)', () => {
    render(<Topbar title="Dashboard" logoState="normal" stacksToHoist={0} />)

    expect(screen.getByRole('button', { name: /Sonder \(Tous\)/ })).toBeInTheDocument()
  })

  it('shows the environment name when a specific environment is selected', () => {
    mockSelectedEnvId = 2

    render(<Topbar title="Dashboard" logoState="normal" stacksToHoist={0} />)

    expect(screen.getByRole('button', { name: /Sonder \(production\)/ })).toBeInTheDocument()
  })
})

describe('Topbar : indicateur d\'état de la flotte', () => {
  afterEach(async () => {
    await i18n.changeLanguage('fr')
  })

  it.each([
    ['scanning', 0, 'Sondage en cours'],
    ['error', 0, 'Erreur : Portainer inaccessible ou stack en erreur'],
    ['updates-available', 1, '1 stack à hisser'],
    ['updates-available', 3, '3 stacks à hisser'],
    ['fleet-at-anchor', 0, 'Flotte à quai : toutes les stacks sont à jour'],
  ] as const)('%s (%i) : aria-label FR et infobulle identiques', async (state, count, label) => {
    render(<Topbar title="Dashboard" logoState={state} stacksToHoist={count} />)

    const indicator = screen.getByRole('img', { name: label })
    await userEvent.hover(indicator)
    expect(indicator).toHaveTextContent(label)
    expect(indicator).toHaveAttribute('tabindex', '0')
    expect(indicator).not.toHaveAttribute('title')
  })

  it.each([
    ['scanning', 0, 'Scouting in progress'],
    ['error', 0, 'Error: Portainer unavailable or a stack in error'],
    ['updates-available', 1, '1 stack to hoist'],
    ['updates-available', 3, '3 stacks to hoist'],
    ['fleet-at-anchor', 0, 'Fleet at anchor: all stacks are up to date'],
  ] as const)('%s (%i) : aria-label EN', async (state, count, label) => {
    await i18n.changeLanguage('en')

    render(<Topbar title="Dashboard" logoState={state} stacksToHoist={count} />)

    expect(screen.getByRole('img', { name: label })).toBeInTheDocument()
  })

  it("n'affiche rien à l'état normal", () => {
    render(<Topbar title="Dashboard" logoState="normal" stacksToHoist={0} />)

    expect(screen.queryByRole('img')).not.toBeInTheDocument()
  })

  it('est atteignable au clavier', async () => {
    render(<Topbar title="Dashboard" logoState="fleet-at-anchor" stacksToHoist={0} />)

    await userEvent.tab()

    expect(screen.getByRole('img')).toHaveFocus()
  })

  describe('infobulle', () => {
    const LABEL = 'Flotte à quai : toutes les stacks sont à jour'

    it('clavier : focus → visible, Échap → masquée, le focus reste sur l\'indicateur', async () => {
      render(<Topbar title="Dashboard" logoState="fleet-at-anchor" stacksToHoist={0} />)
      const indicator = screen.getByRole('img', { name: LABEL })
      expect(indicator).not.toHaveTextContent(LABEL)

      await userEvent.tab()
      expect(indicator).toHaveTextContent(LABEL)

      await userEvent.keyboard('{Escape}')
      expect(indicator).not.toHaveTextContent(LABEL)
      expect(indicator).toHaveFocus()
      expect(indicator).toHaveAccessibleName(LABEL)
    })

    it('clavier : se rouvre au focus suivant après Échap', async () => {
      render(<Topbar title="Dashboard" logoState="fleet-at-anchor" stacksToHoist={0} />)
      const indicator = screen.getByRole('img', { name: LABEL })

      await userEvent.tab()
      await userEvent.keyboard('{Escape}')
      await userEvent.tab()
      expect(indicator).not.toHaveFocus()
      expect(indicator).not.toHaveTextContent(LABEL)

      await userEvent.tab({ shift: true })
      expect(indicator).toHaveFocus()
      expect(indicator).toHaveTextContent(LABEL)
    })

    it('survol : Échap masque sans que l\'indicateur ait le focus', async () => {
      render(<Topbar title="Dashboard" logoState="fleet-at-anchor" stacksToHoist={0} />)
      const indicator = screen.getByRole('img', { name: LABEL })

      await userEvent.hover(indicator)
      expect(indicator).toHaveTextContent(LABEL)

      await userEvent.keyboard('{Escape}')
      expect(indicator).not.toHaveTextContent(LABEL)
    })

    it('reste visible quand le pointeur quitte un indicateur qui a le focus', async () => {
      render(<Topbar title="Dashboard" logoState="fleet-at-anchor" stacksToHoist={0} />)
      const indicator = screen.getByRole('img', { name: LABEL })

      await userEvent.tab()
      await userEvent.hover(indicator)
      await userEvent.unhover(indicator)

      expect(indicator).toHaveTextContent(LABEL)
    })
  })
})
