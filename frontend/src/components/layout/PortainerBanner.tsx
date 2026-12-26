import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { dateLocale, formatTime } from '../../lib/format'
import { AlertTriangle, RefreshCw, X } from 'lucide-react'
import { usePortainerRecheck, usePortainerStatus } from '../../hooks/usePortainerStatus'
import { useHasMinRole } from '../../hooks/useHasMinRole'
import type { PortainerStatusResponse } from '../../../../shared/types'

// Fermeture du bandeau « non maintenue » pour la session du navigateur, par version : une
// nouvelle version non maintenue le fait réapparaître.
const DISMISS_STORAGE_KEY = 'shipkeeper.portainerUnmaintainedDismissed'

function readDismissedVersion(): string | null {
  try {
    return sessionStorage.getItem(DISMISS_STORAGE_KEY)
  } catch {
    return null
  }
}

function storeDismissedVersion(version: string): void {
  try {
    sessionStorage.setItem(DISMISS_STORAGE_KEY, version)
  } catch {
    // Stockage indisponible (navigation privée, données bloquées) : fermé pour cet affichage seulement.
  }
}

interface I18nMessage {
  key: string
  params?: Record<string, string | null>
}

type Banner =
  | { tone: 'error'; message: I18nMessage }
  | { tone: 'warning'; message: I18nMessage; version: string }

// Un seul bandeau à la fois, le plus bloquant d'abord :
// 1. clé refusée (401) puis 2. injoignable : plus rien ne fonctionne, sondages compris, et la
//    version affichée ne serait que la dernière connue ;
// 3. version trop ancienne : seul le hissage est bloqué ;
// 4. version non maintenue : aucun blocage, simple avertissement, fermable.
// Résoudre le problème affiché fait apparaître le suivant s'il existe.
function pickBanner(portainer: PortainerStatusResponse | undefined): Banner | null {
  if (portainer === undefined) return null
  const { status, version, maintained, minimumRequired, maintainedLines } = portainer
  if (status === 'auth_failed') return { tone: 'error', message: { key: 'portainer.banner.authFailed' } }
  if (status === 'unreachable') return { tone: 'error', message: { key: 'portainer.banner.unreachable' } }
  if (status === 'too_old') {
    return { tone: 'error', message: { key: 'portainer.banner.tooOld', params: { version, minimum: minimumRequired } } }
  }
  if (status === 'ok' && version !== null && maintained === false) {
    return {
      tone: 'warning',
      version,
      message: {
        key: 'portainer.banner.unmaintained',
        params: { version, lines: maintainedLines.map(l => l.line).join(', ') },
      },
    }
  }
  return null
}

// Mode dégradé unique, au démarrage comme en cours d'utilisation : même bandeau, alimenté par
// l'état Portainer du backend (jamais déduit d'une liste vide ou d'une requête en échec).
export function PortainerBanner() {
  const { t, i18n } = useTranslation()
  const { portainer, checkedAt } = usePortainerStatus()
  const { recheck, isRechecking } = usePortainerRecheck()
  // POST /api/portainer/status/recheck est réservé à l'Operator : un Viewer voit l'état, sans « Réessayer ».
  const canRecheck = useHasMinRole('operator')
  const [dismissedVersion, setDismissedVersion] = useState(readDismissedVersion)

  const banner = pickBanner(portainer)
  if (!banner) return null

  if (banner.tone === 'warning') {
    if (dismissedVersion === banner.version) return null
    return (
      <div
        role="status"
        className="flex items-center gap-4 border-b border-badge-update-fg/30 bg-badge-update px-6 py-2 text-sm text-badge-update-fg"
      >
        <AlertTriangle size={16} className="shrink-0" />
        <p className="flex-1 min-w-0">{t(banner.message.key, banner.message.params)}</p>
        <button
          type="button"
          onClick={() => {
            storeDismissedVersion(banner.version)
            setDismissedVersion(banner.version)
          }}
          aria-label={t('actions.close')}
          className="rounded-sm p-1 hover:bg-badge-update-fg/20 focus:outline-hidden focus:ring-2 focus:ring-amber"
        >
          <X size={14} />
        </button>
      </div>
    )
  }

  return (
    <div
      role="alert"
      className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-badge-error-fg/30 bg-badge-error px-6 py-2 text-sm text-badge-error-fg"
    >
      <AlertTriangle size={16} className="shrink-0" />
      <p className="flex-1 min-w-0">{t(banner.message.key, banner.message.params)}</p>
      {checkedAt !== null && (
        <span className="text-xs">{t('portainer.banner.lastCheck', { time: formatTime(checkedAt, dateLocale(i18n.language)) })}</span>
      )}
      {canRecheck && (
        <button
          type="button"
          onClick={recheck}
          disabled={isRechecking}
          className="flex items-center gap-1.5 rounded border border-badge-error-fg px-3 py-1 text-xs font-rajdhani font-semibold uppercase tracking-wide
            hover:bg-badge-error-fg hover:text-surface-deep disabled:cursor-not-allowed disabled:opacity-50 transition-colors"
        >
          <RefreshCw size={12} className={isRechecking ? 'animate-spin' : undefined} />
          {t('actions.retry')}
        </button>
      )}
    </div>
  )
}
