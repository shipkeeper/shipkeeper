import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { dateLocale } from '../../lib/format'
import { Sun, Moon, Search, Anchor, RefreshCw, AlertTriangle, CheckCircle2 } from 'lucide-react'
import { useAuthStore } from '../../stores/auth'
import { useThemeStore } from '../../stores/theme'
import { useDashboardStore } from '../../stores/dashboard'
import { useScan } from '../../hooks/useScan'
import { useEnvironments } from '../../hooks/useEnvironments'
import { usePortainerStatus } from '../../hooks/usePortainerStatus'
import { ScanProgressBar } from './ScanProgressBar'
import { ToastContainer } from '../ui/Toast'

export type LogoState = 'normal' | 'scanning' | 'fleet-at-anchor' | 'updates-available' | 'error'

interface TopbarProps {
  title: string
  logoState: LogoState
  stacksToHoist: number
}

function TopbarAnchorBadge({ state }: { state: LogoState }) {
  const badgeBase = 'absolute bottom-[-3px] right-[-3px] rounded-full'
  const borderStyle = { border: '1.5px solid #0D1B2A' }

  if (state === 'fleet-at-anchor') {
    return (
      <span className={`${badgeBase} animate-badge-pop`} style={borderStyle}>
        <CheckCircle2 size={9} color="#4FC464" fill="#4FC464" />
      </span>
    )
  }
  if (state === 'updates-available') {
    return (
      <span className={`${badgeBase} animate-badge-pop`} style={borderStyle}>
        <RefreshCw size={9} color="#EF9F27" />
      </span>
    )
  }
  if (state === 'error') {
    return (
      <span className={`${badgeBase} animate-badge-pop`} style={borderStyle}>
        <AlertTriangle size={9} color="#C94040" />
      </span>
    )
  }
  return null
}

const FLEET_STATE_KEYS: Record<Exclude<LogoState, 'normal'>, string> = {
  scanning: 'fleetState.scanning',
  error: 'fleetState.error',
  'updates-available': 'fleetState.updatesAvailable',
  'fleet-at-anchor': 'fleetState.fleetAtAnchor',
}

function TopbarAnchor({ state, stacksToHoist }: { state: LogoState; stacksToHoist: number }) {
  const { t } = useTranslation()
  const [isTooltipOpen, setIsTooltipOpen] = useState(false)

  // Échap ferme l'infobulle (WCAG 1.4.13), au survol comme au focus : d'où l'écoute sur document,
  // un indicateur simplement survolé ne recevant pas les touches.
  useEffect(() => {
    if (!isTooltipOpen) return
    const closeOnEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIsTooltipOpen(false)
    }
    document.addEventListener('keydown', closeOnEscape)
    return () => { document.removeEventListener('keydown', closeOnEscape) }
  }, [isTooltipOpen])

  if (state === 'normal') return null

  const label = t(FLEET_STATE_KEYS[state], { count: stacksToHoist })
  const isScanning = state === 'scanning'
  const anchorColor =
    state === 'scanning' ? '#5CB8E6' :
    state === 'fleet-at-anchor' ? '#4FC464' :
    state === 'error' ? '#C94040' :
    '#EF9F27'

  return (
    // Infobulle Tailwind plutôt que l'attribut title : title ne s'affiche ni au focus clavier ni au
    // toucher. L'indicateur est donc focusable, et aria-label porte le texte pour les lecteurs
    // d'écran : l'infobulle visible est masquée pour eux afin de ne pas l'annoncer deux fois.
    <div
      role="img"
      aria-label={label}
      tabIndex={0}
      onMouseEnter={() => { setIsTooltipOpen(true) }}
      onMouseLeave={e => { if (document.activeElement !== e.currentTarget) setIsTooltipOpen(false) }}
      onFocus={() => { setIsTooltipOpen(true) }}
      onBlur={() => { setIsTooltipOpen(false) }}
      className="relative inline-flex items-center justify-center ml-2 rounded-full focus:outline-hidden focus-visible:ring-2 focus-visible:ring-amber focus-visible:ring-offset-2 focus-visible:ring-offset-surface-primary"
    >
      {isScanning && (
        <div className="absolute inset-0 rounded-full border-2 border-sky animate-pulse-ring" />
      )}
      <Anchor size={16} color={anchorColor} className="relative z-10" />
      <TopbarAnchorBadge state={state} />
      {isTooltipOpen && (
        // pt-2 plutôt qu'une marge : sans vide à franchir, l'infobulle reste ouverte quand le
        // pointeur passe de l'icône au texte (WCAG 1.4.13).
        <span aria-hidden="true" className="absolute left-0 top-full z-50 w-max max-w-xs pt-2">
          <span className="block rounded border border-border-medium bg-surface-card px-2 py-1 text-xs text-ship-primary">
            {label}
          </span>
        </span>
      )}
    </div>
  )
}

function formatLastScan(iso: string, lng: string): string {
  return new Date(iso).toLocaleString(dateLocale(lng), {
    day: '2-digit', month: 'long', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
  })
}

export function Topbar({ title, logoState, stacksToHoist }: TopbarProps) {
  const { t, i18n } = useTranslation()
  const user = useAuthStore(s => s.user)
  const { theme, toggleTheme } = useThemeStore()
  const { scan, isRunning, lastScanAt } = useScan()
  const { data: environments } = useEnvironments()
  const { isDegraded: portainerDegraded } = usePortainerStatus()
  const selectedEnvId = useDashboardStore(s => s.selectedEnvId)

  const canScan = user?.role === 'admin' || user?.role === 'operator'

  const selectedEnvName = environments?.find(e => e.id === selectedEnvId)?.name
  const scoutScope = selectedEnvId === null ? t('actions.scoutAll') : (selectedEnvName ?? '')
  const scoutLabel = `${t('actions.scout')} (${scoutScope})`

  return (
    <>
      {/* Au moins h-16, comme le bloc logo de la sidebar (bordures alignées) ; plus haute si le contenu passe sur
          plusieurs lignes (largeur téléphone), jamais coupée. */}
      <header className="relative flex min-h-16 flex-col justify-center border-b border-border-subtle bg-[#D6E4EF] dark:bg-surface-primary">
        <ScanProgressBar isScanning={isRunning} hasError={!isRunning && portainerDegraded} />

        {/* flex-wrap : quand la place manque (390 px, sidebar dépliée), le groupe de droite passe sous le titre au lieu
            de déborder de la colonne, dont l'overflow-hidden coupait le bouton SONDER. */}
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 py-3 sm:px-6">
          <div className="flex min-w-0 items-center">
            <h1 className="text-lg font-semibold font-rajdhani text-surface-primary dark:text-ship-primary uppercase tracking-wide">
              {title}
            </h1>
            <TopbarAnchor state={logoState} stacksToHoist={stacksToHoist} />
          </div>

          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-3">
            {lastScanAt !== null && !isRunning && (
              <span className="text-xs text-ship-tertiary">
                {t('dashboard.lastScan', { date: formatLastScan(lastScanAt, i18n.language) })}
              </span>
            )}
            {lastScanAt === null && !isRunning && (
              <span className="text-xs text-ship-tertiary">{t('dashboard.noLastScan')}</span>
            )}

            {isRunning && (
              <div className="flex items-center gap-2 text-xs text-ship-secondary">
                <span className="h-3 w-3 animate-spin rounded-full border-2 border-border-subtle border-t-amber" />
                {t('actions.scouting')}
              </div>
            )}

            {/* Theme toggle */}
            <button
              type="button"
              onClick={toggleTheme}
              className="hidden p-1.5 rounded-sm text-ship-tertiary hover:text-ship-primary transition-colors focus:outline-hidden focus:ring-2 focus:ring-amber"
              aria-label={theme === 'dark' ? t('theme.toggleLight') : t('theme.toggleDark')}
            >
              {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
            </button>

            {canScan && (
              <button
                type="button"
                onClick={() => { scan() }}
                disabled={isRunning}
                title={scoutLabel}
                className="flex min-w-0 max-w-full items-center gap-1.5 rounded border border-border-medium px-3 py-1.5 text-xs font-rajdhani font-semibold
                  text-ship-secondary hover:border-amber hover:text-amber
                  disabled:cursor-not-allowed disabled:opacity-50 transition-colors uppercase tracking-wide"
              >
                <Search size={12} className="shrink-0" />
                <span className="truncate">{scoutLabel}</span>
              </button>
            )}
          </div>
        </div>
      </header>
      <ToastContainer />
    </>
  )
}
