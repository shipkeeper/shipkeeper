import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { MemoryRouter, useNavigate } from 'react-router-dom'
import '../i18n'
import type { Stack } from '../../../shared/types'
import { useDashboardStore } from '../stores/dashboard'
import { SummaryBar } from './dashboard/SummaryBar'

function stack(id: number, environmentId: number, status: Stack['status'], overrides: Partial<Stack> = {}): Stack {
  return {
    id,
    name: `stack-${id.toString()}`,
    environmentId,
    environmentName: '',
    status,
    images: [],
    isShipKeeper: false,
    isExcluded: false,
    isManaged: true,
    gitManaged: false,
    hoistable: status === 'update-available',
    hoistBlocker: null,
    checkedAt: null,
    ...overrides,
  }
}

const ENV_1 = [stack(1, 1, 'update-available'), stack(2, 1, 'up-to-date')]
const ENV_2 = [stack(3, 2, 'update-available'), stack(4, 2, 'update-available')]
const ENV_3 = [stack(5, 3, 'up-to-date')]
const GIT_WITH_UPDATE = stack(6, 1, 'update-available', { gitManaged: true, hoistable: false, hoistBlocker: 'git-managed' })
const EXCLUDED_WITH_UPDATE = stack(7, 1, 'update-available', { isExcluded: true, hoistable: false, hoistBlocker: 'excluded' })

let mockEnvironmentStacks: Stack[][] = []

vi.mock('../hooks/useEnvironments', () => ({ useEnvironments: () => ({ data: [] }) }))
vi.mock('../hooks/usePortainerStatus', () => ({ usePortainerStatus: () => ({ isDegraded: false }) }))
vi.mock('../hooks/useScan', () => ({ useScan: () => ({ isRunning: false }) }))
vi.mock('../hooks/useStacks', () => ({
  useAllStacks: () => mockEnvironmentStacks.map(data => ({ data, isPending: false })),
}))
vi.mock('./layout/Sidebar', () => ({
  Sidebar: ({ collapsed, onToggle }: { collapsed: boolean; onToggle: () => void }) => (
    <button type="button" data-testid="sidebar" data-collapsed={String(collapsed)} onClick={onToggle}>toggle</button>
  ),
}))
vi.mock('./layout/PortainerBanner', () => ({ PortainerBanner: () => null }))
vi.mock('./layout/Topbar', () => ({
  Topbar: ({ logoState, stacksToHoist }: { logoState: string; stacksToHoist: number }) => (
    <div data-testid="topbar" data-state={logoState} data-count={stacksToHoist} />
  ),
}))

import { Layout, initialSidebarCollapsed } from './Layout'

function renderLayout() {
  render(<MemoryRouter><Layout><div /></Layout></MemoryRouter>)
  return screen.getByTestId('topbar')
}

function summaryBarUpdates(stacks: Stack[]): string | null | undefined {
  const { container } = render(<SummaryBar stacks={stacks} />)
  return container.querySelector('.text-badge-update-fg')?.textContent
}

describe('Layout : indicateur de flotte global', () => {
  beforeEach(() => {
    mockEnvironmentStacks = [ENV_1, ENV_2, ENV_3]
    useDashboardStore.setState({ selectedEnvId: null })
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() })
  })

  it('aucun environnement sélectionné : porte sur tous les environnements', () => {
    const topbar = renderLayout()

    expect(topbar).toHaveAttribute('data-state', 'updates-available')
    expect(topbar).toHaveAttribute('data-count', '3')
  })

  it.each([1, 2, 3])("environnement %i sélectionné : l'état et le nombre restent globaux", envId => {
    useDashboardStore.setState({ selectedEnvId: envId })

    const topbar = renderLayout()

    expect(topbar).toHaveAttribute('data-state', 'updates-available')
    expect(topbar).toHaveAttribute('data-count', '3')
  })

  it('stack Git et stack exclue avec mise à jour : non comptées, stack normale : comptée', () => {
    mockEnvironmentStacks = [[...ENV_1, GIT_WITH_UPDATE, EXCLUDED_WITH_UPDATE]]

    const topbar = renderLayout()

    expect(topbar).toHaveAttribute('data-count', '1')
    expect(topbar).toHaveAttribute('data-state', 'updates-available')
  })

  it('seules des stacks non hissables ont une mise à jour : jamais « 0 stack à hisser »', () => {
    mockEnvironmentStacks = [[GIT_WITH_UPDATE, EXCLUDED_WITH_UPDATE]]

    const topbar = renderLayout()

    expect(topbar).toHaveAttribute('data-count', '0')
    expect(topbar).toHaveAttribute('data-state', 'normal')
  })
})

describe('SummaryBar : compteur du tableau de bord', () => {
  it('même règle que l\'indicateur : stacks Git et exclues non comptées', () => {
    expect(summaryBarUpdates([...ENV_1, GIT_WITH_UPDATE, EXCLUDED_WITH_UPDATE])).toBe('1')
  })
})

describe('initialSidebarCollapsed : état initial de la sidebar', () => {
  function stubStorage(stored: string | null) {
    vi.stubGlobal('localStorage', { getItem: () => stored, setItem: vi.fn() })
  }
  function stubNarrowScreen(matches: boolean) {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches })))
  }

  afterEach(() => { vi.unstubAllGlobals() })

  it.each([['false'], ['true'], [null]])('écran étroit (390 px), choix mémorisé %s : repliée', stored => {
    stubStorage(stored)
    stubNarrowScreen(true)

    expect(initialSidebarCollapsed()).toBe(true)
  })

  it.each([['false', false], ['true', true], [null, false]])('grand écran (1280 px), choix mémorisé %s : repliée %s', (stored, expected) => {
    stubStorage(stored)
    stubNarrowScreen(false)

    expect(initialSidebarCollapsed()).toBe(expected)
  })

  it('matchMedia absent : le choix mémorisé s\'applique', () => {
    stubStorage('true')
    vi.stubGlobal('matchMedia', undefined)

    expect(initialSidebarCollapsed()).toBe(true)
  })
})

describe('Layout : fermeture du menu superposé au changement de page', () => {
  const setItem = vi.fn()

  function GoToLogs() {
    const navigate = useNavigate()
    return <button type="button" onClick={() => { void navigate('/logs') }}>go</button>
  }

  function renderOpenThenNavigate(narrow: boolean) {
    mockEnvironmentStacks = []
    vi.stubGlobal('localStorage', { getItem: () => 'false', setItem })
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: narrow })))
    render(<MemoryRouter initialEntries={['/']}><Layout><GoToLogs /></Layout></MemoryRouter>)
    // Écran étroit : repliée au chargement, ouverte avec le bouton de la sidebar (qui, lui, mémorise son choix).
    if (narrow) fireEvent.click(screen.getByTestId('sidebar'))
    expect(screen.getByTestId('sidebar')).toHaveAttribute('data-collapsed', 'false')
    setItem.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'go' }))
    return screen.getByTestId('sidebar')
  }

  beforeEach(() => { setItem.mockClear() })
  afterEach(() => { vi.unstubAllGlobals() })

  it('écran étroit : le menu se ferme, sans écraser le choix mémorisé', () => {
    expect(renderOpenThenNavigate(true)).toHaveAttribute('data-collapsed', 'true')
    expect(setItem).not.toHaveBeenCalled()
  })

  it('grand écran : la sidebar reste dépliée', () => {
    expect(renderOpenThenNavigate(false)).toHaveAttribute('data-collapsed', 'false')
  })
})
