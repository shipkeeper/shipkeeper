import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { useLocation } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { useEnvironments } from '../hooks/useEnvironments'
import { usePortainerStatus } from '../hooks/usePortainerStatus'
import { useAllStacks } from '../hooks/useStacks'
import { useScan } from '../hooks/useScan'
import { countStacksToHoist } from '../lib/stackCounts'
import { isNarrowScreen } from '../lib/narrowScreen'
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

// Sur écran étroit, la sidebar démarre toujours repliée : dépliée, elle recouvrirait la page dès le chargement.
// Le choix mémorisé (sidebar-collapsed, écrit par le bouton de la sidebar) ne s'applique qu'à partir de sm, et n'est
// jamais réécrit ici : la préférence prise sur grand écran reste intacte.
export function initialSidebarCollapsed(): boolean {
  if (isNarrowScreen()) return true
  return localStorage.getItem('sidebar-collapsed') === 'true'
}

export function Layout({ children }: Props) {
  const { t } = useTranslation()
  const { pathname } = useLocation()
  const { data: environments } = useEnvironments()
  const { isDegraded: portainerDegraded } = usePortainerStatus()
  const allStacksResults = useAllStacks(environments, true)
  const { isRunning } = useScan()

  const [collapsed, setCollapsed] = useState(initialSidebarCollapsed)

  const toggle = () => {
    const next = !collapsed
    setCollapsed(next)
    localStorage.setItem('sidebar-collapsed', String(next))
  }

  // Fermeture de la sidebar superposée sur écran étroit (fond, Échap, changement de page). Volontairement non
  // mémorisée : c'est un geste de navigation, pas un choix de mise en page, et l'écrire dans sidebar-collapsed
  // écraserait la préférence prise sur grand écran. Seul le bouton de la sidebar (toggle) mémorise un choix.
  const dismissOverlay = useCallback(() => {
    if (isNarrowScreen()) setCollapsed(true)
  }, [])

  // Changement de page depuis le menu superposé : il se ferme pour laisser voir la nouvelle page.
  const previousPathname = useRef(pathname)
  useEffect(() => {
    if (previousPathname.current === pathname) return
    previousPathname.current = pathname
    dismissOverlay()
  }, [pathname, dismissOverlay])

  const allStacks = allStacksResults.flatMap(r => r.data ?? [])
  const isLoadingStacks = allStacksResults.some(r => r.isPending)
  const logoState = computeLogoState(isRunning, allStacks, portainerDegraded, isLoadingStacks)
  const pageTitle = t(ROUTE_TITLE_KEYS[pathname] ?? 'nav.dashboard')

  return (
    <div className="flex h-screen bg-[#EBF2F8] dark:bg-surface-deep">
      <Sidebar collapsed={collapsed} onToggle={toggle} onDismiss={dismissOverlay} />
      <div className="flex flex-1 flex-col overflow-hidden">
        <Topbar title={pageTitle} logoState={logoState} stacksToHoist={countStacksToHoist(allStacks)} />
        <PortainerBanner />
        {/* relative : <main> devient le bloc conteneur de tout élément absolute de la page (dont sr-only).
            Sans lui, un tel élément se place par rapport au document, échappe à overflow-auto et le fait
            déborder : double défilement en bas de page. Garde-fou : e2e/layout-scroll.spec.ts. */}
        <main className="relative flex-1 overflow-auto bg-[#EBF2F8] dark:bg-surface-deep">
          {children}
        </main>
      </div>
    </div>
  )
}
