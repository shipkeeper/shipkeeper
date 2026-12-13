import { useState } from 'react'
import type { ReactNode } from 'react'
import { useLocation } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { useEnvironments } from '../hooks/useEnvironments'
import { usePortainerStatus } from '../hooks/usePortainerStatus'
import { useAllStacks } from '../hooks/useStacks'
import { useScan } from '../hooks/useScan'
import { countStacksToHoist } from '../lib/stackCounts'
import { Sidebar } from './layout/Sidebar'
import { Topbar, type LogoState } from './layout/Topbar'
import { PortainerBanner } from './layout/PortainerBanner'
import type { Stack } from '../../../shared/types'

interface Props {
  children: ReactNode
}

const ROUTE_TITLE_KEYS: Record<string, string> = {
  '/':         'nav.dashboard',
  '/logs':     'nav.logs',
  '/settings': 'settings.title',
  '/admin':    'admin.title',
}

function computeLogoState(
  isRunning: boolean,
  allStacks: Stack[],
  portainerDegraded: boolean,
  isLoadingStacks: boolean,
): LogoState {
  if (isRunning) return 'scanning'
  if (portainerDegraded) return 'error'
  if (isLoadingStacks) return 'normal'
  if (allStacks.some(s => s.status === 'error')) return 'error'
  // Sur hoistable et non sur le statut : jamais « 0 stack à hisser » si seules des stacks Git ou
  // exclues ont une mise à jour.
  if (allStacks.some(s => s.hoistable)) return 'updates-available'
  if (allStacks.length > 0 && allStacks.every(s => s.status === 'up-to-date')) return 'fleet-at-anchor'
  return 'normal'
}

export function Layout({ children }: Props) {
  const { t } = useTranslation()
  const { pathname } = useLocation()
  const { data: environments } = useEnvironments()
  const { isDegraded: portainerDegraded } = usePortainerStatus()
  const allStacksResults = useAllStacks(environments, true)
  const { isRunning } = useScan()

  const [collapsed, setCollapsed] = useState(
    () => localStorage.getItem('sidebar-collapsed') === 'true',
  )

  const toggle = () => {
    const next = !collapsed
    setCollapsed(next)
    localStorage.setItem('sidebar-collapsed', String(next))
  }

  const allStacks = allStacksResults.flatMap(r => r.data ?? [])
  const isLoadingStacks = allStacksResults.some(r => r.isPending)
  const logoState = computeLogoState(isRunning, allStacks, portainerDegraded, isLoadingStacks)
  const pageTitle = t(ROUTE_TITLE_KEYS[pathname] ?? 'nav.dashboard')

  return (
    <div className="flex h-screen bg-[#EBF2F8] dark:bg-surface-deep">
      <Sidebar collapsed={collapsed} onToggle={toggle} />
      <div className="flex flex-1 flex-col overflow-hidden">
        <Topbar title={pageTitle} logoState={logoState} stacksToHoist={countStacksToHoist(allStacks)} />
        <PortainerBanner />
        <main className="flex-1 overflow-auto bg-[#EBF2F8] dark:bg-surface-deep">
          {children}
        </main>
      </div>
    </div>
  )
}
