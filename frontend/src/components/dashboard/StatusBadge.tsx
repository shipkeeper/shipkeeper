import { useTranslation } from 'react-i18next'
import type { StackStatus } from '../../../../shared/types'

interface StatusBadgeProps {
  status: StackStatus
  // Tag épinglé (shared/imageTag.ts) : « À jour » s'affiche « Tag inchangé », avec une infobulle. Libellé seul,
  // pas un statut : couleur, priorité et compteurs restent ceux de « À jour » (V1, T5).
  pinnedTag?: boolean
}

// anchor-lost and local-unresolved share this color because they share the same nature
// of blockage - no active retry mechanism will resolve either of them (contrast with
// anchor-check, retried every 5min, and update-available, which has an available
// action). See the internal notes.
const STUCK_STYLE = { wrap: 'bg-badge-stuck text-badge-stuck-fg', dot: 'bg-badge-stuck-fg' }

const STATUS_STYLES: Record<StackStatus, { wrap: string; dot: string }> = {
  'up-to-date':       { wrap: 'bg-badge-ok text-badge-ok-fg',        dot: 'bg-badge-ok-fg' },
  'update-available': { wrap: 'bg-badge-update text-badge-update-fg', dot: 'bg-badge-update-fg' },
  error:              { wrap: 'bg-badge-error text-badge-error-fg',   dot: 'bg-badge-error-fg' },
  untracked:          { wrap: 'bg-badge-muted text-badge-muted-fg',   dot: 'bg-badge-muted-fg' },
  'anchor-check':     { wrap: 'bg-badge-muted text-badge-muted-fg',   dot: 'bg-badge-muted-fg' },
  'anchor-lost':      STUCK_STYLE,
  'local-unresolved': STUCK_STYLE,
  // Neutral 'muted' style reused as-is - resolves itself at the next scan, no dedicated
  // token designed for this status yet. Final visual treatment out of scope (see
  // notes internes, consolidation D2/D4 chantier).
  'pending-scan':     { wrap: 'bg-badge-muted text-badge-muted-fg',   dot: 'bg-badge-muted-fg' },
}

const STATUS_I18N_KEYS: Record<StackStatus, string> = {
  'up-to-date':       'status.upToDate',
  'update-available': 'status.updateAvailable',
  error:              'status.error',
  untracked:          'status.untracked',
  'anchor-check':     'status.anchorCheck',
  'anchor-lost':      'status.anchorLost',
  'local-unresolved': 'status.localUnresolved',
  'pending-scan':     'status.pendingScan',
}

export function StatusBadge({ status, pinnedTag = false }: StatusBadgeProps) {
  const { t } = useTranslation()
  const s = STATUS_STYLES[status]
  const tagUnchanged = status === 'up-to-date' && pinnedTag

  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-rajdhani font-semibold ${s.wrap}`}
      title={tagUnchanged ? t('status.tagUnchangedHint') : undefined}
    >
      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${s.dot}`} />
      {t(tagUnchanged ? 'status.tagUnchanged' : STATUS_I18N_KEYS[status])}
    </span>
  )
}
