import { useTranslation } from 'react-i18next'
import { Anchor, Search } from 'lucide-react'

interface FirstRunStateProps {
  onScan: () => void
  isScanning: boolean
}

export function FirstRunState({ onScan, isScanning }: FirstRunStateProps) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-col items-center justify-center py-20 gap-6 text-center">
      <div className="relative">
        <Anchor size={52} className="text-amber opacity-80" />
        <Search size={20} className="text-sky absolute -bottom-1 -right-2" />
      </div>
      <div className="flex flex-col items-center gap-2">
        <h2 className="font-rajdhani font-bold text-ship-primary text-2xl uppercase tracking-wide">
          {t('dashboard.firstRun')}
        </h2>
        <p className="text-sm text-ship-secondary max-w-sm">{t('dashboard.firstRunCta')}</p>
      </div>
      <button
        type="button"
        disabled={isScanning}
        onClick={onScan}
        className={[
          'flex items-center gap-2 px-8 py-3 rounded-xl',
          'font-rajdhani font-semibold uppercase tracking-wider text-base',
          'transition-all duration-150 focus:outline-hidden focus:ring-2 focus:ring-amber focus:ring-offset-2 focus:ring-offset-surface-deep',
          isScanning
            ? 'bg-surface-card text-ship-tertiary cursor-not-allowed border border-border-subtle'
            : 'bg-amber text-surface-deep hover:bg-amber-dark active:scale-[0.98]',
        ].join(' ')}
      >
        <Search size={16} />
        {isScanning ? t('scan.inProgress') : t('actions.scout')}
      </button>
    </div>
  )
}
