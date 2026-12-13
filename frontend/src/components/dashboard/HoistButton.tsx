import { useId } from 'react'
import { useTranslation } from 'react-i18next'
import { Anchor } from 'lucide-react'
import { useHoistDisabledReason } from '../../hooks/usePortainerStatus'

interface HoistButtonProps {
  onHoist: () => void
  isHoisting: boolean
  isMultiService: boolean
  isShipKeeper?: boolean
  notHoistableReason?: string | null
}

export function HoistButton({ onHoist, isHoisting, isMultiService, isShipKeeper = false, notHoistableReason = null }: HoistButtonProps) {
  const { t } = useTranslation()
  const reasonId = useId()
  const portainerReason = useHoistDisabledReason()
  // Ce motif passe en premier : le retour de Portainer ne lèverait pas ce blocage-là.
  const disabledReason = notHoistableReason ?? portainerReason
  const isDisabled = isHoisting || disabledReason !== null

  return (
    <div className="flex flex-col gap-2">
      {isMultiService && (
        <p className="text-xs text-ship-secondary">
          {t('deploy.multiServiceWarning')}
        </p>
      )}
      {isShipKeeper && (
        <p className="text-xs text-badge-update-fg">
          {t('deploy.shipkeeperWarning')}
        </p>
      )}
      {/* Infobulle portée par l'enveloppe : un bouton désactivé ne reçoit pas le survol partout. */}
      <span title={disabledReason ?? undefined} className="flex">
        <button
          type="button"
          disabled={isDisabled}
          onClick={onHoist}
          aria-describedby={disabledReason !== null ? reasonId : undefined}
          className={[
            'flex items-center justify-center gap-2 w-full px-4 py-2 rounded-lg',
            'font-rajdhani font-semibold uppercase tracking-wider text-sm',
            'transition-all duration-150 focus:outline-hidden focus:ring-2 focus:ring-amber focus:ring-offset-2 focus:ring-offset-surface-card',
            isDisabled
              ? 'bg-surface-primary text-ship-tertiary cursor-not-allowed border border-border-subtle'
              : 'bg-amber text-surface-deep hover:bg-amber-dark active:scale-[0.98]',
          ].join(' ')}
        >
          <Anchor size={14} />
          {t('actions.hoist')}
        </button>
      </span>
      {disabledReason !== null && (
        <span id={reasonId} className="sr-only">{disabledReason}</span>
      )}
    </div>
  )
}
