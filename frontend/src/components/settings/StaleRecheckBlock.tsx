import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { Settings } from '../../../../shared/types'

interface StaleRecheckBlockProps {
  settings: Settings
  onUpdate: (partial: { staleRetryMaxAttempts: number }) => void
  isSaving: boolean
  readOnly: boolean
}

export function StaleRecheckBlock({ settings, onUpdate, isSaving, readOnly }: StaleRecheckBlockProps) {
  const { t } = useTranslation()
  const [attempts, setAttempts] = useState(String(settings.staleRetryMaxAttempts))

  return (
    <section className="flex flex-col gap-4">
      <h2 className="font-rajdhani font-semibold text-base text-ship-primary uppercase tracking-wide">
        {t('settings.staleRecheck.title')}
      </h2>
      {readOnly && (
        <p className="text-xs text-ship-tertiary">{t('settings.readOnlyOperator')}</p>
      )}
      <div className="flex items-center gap-3">
        <label className="text-sm text-[#2F5470] dark:text-ship-secondary font-rajdhani shrink-0">
          {t('settings.staleRecheck.maxAttemptsLabel')}
        </label>
        <input
          type="number"
          min={1}
          max={1000}
          value={attempts}
          disabled={readOnly}
          onChange={e => { setAttempts(e.target.value) }}
          className="w-24 rounded-lg border border-[#B8D0E4] dark:border-border-subtle bg-[#EBF2F8] dark:bg-surface-deep px-3 py-2 font-source-code text-sm text-ship-primary focus:outline-hidden focus:ring-2 focus:ring-amber text-center disabled:opacity-50 disabled:cursor-not-allowed"
        />
        <button
          type="button"
          disabled={readOnly || isSaving || attempts === String(settings.staleRetryMaxAttempts)}
          onClick={() => {
            const parsed = parseInt(attempts, 10)
            if (!isNaN(parsed) && parsed > 0) onUpdate({ staleRetryMaxAttempts: parsed })
          }}
          className="px-4 py-2 rounded-lg bg-amber text-surface-deep font-rajdhani font-semibold text-sm uppercase tracking-wide disabled:opacity-50 disabled:cursor-not-allowed hover:bg-amber-dark transition-colors"
        >
          {t('actions.save')}
        </button>
      </div>
      <p className="text-xs text-ship-tertiary">{t('settings.staleRecheck.hint')}</p>
    </section>
  )
}
