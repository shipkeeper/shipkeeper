import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useHealthStatus } from '../../hooks/useHealthStatus'
import { EnvVarInstructionsModal } from './EnvVarInstructionsModal'

export function LLMBlock() {
  const { t } = useTranslation()
  const { data, canViewStatus } = useHealthStatus()
  const [isModalOpen, setIsModalOpen] = useState(false)

  const showSetupButton = canViewStatus && (data?.llm ?? 'not_configured') === 'not_configured'

  return (
    <section className="flex flex-col gap-4">
      <h2 className="font-rajdhani font-semibold text-base text-ship-primary uppercase tracking-wide">
        {t('settings.llm.title')}
      </h2>
      <p className="text-sm text-ship-secondary">
        {t('settings.llm.configuredViaEnv')}
      </p>
      {showSetupButton && (
        <button
          type="button"
          onClick={() => { setIsModalOpen(true) }}
          className="self-start text-xs font-rajdhani text-amber hover:underline focus:outline-hidden focus:ring-2 focus:ring-amber rounded-sm"
        >
          {t('settings.connection.setupModal.trigger')}
        </button>
      )}
      <EnvVarInstructionsModal
        isOpen={isModalOpen}
        onClose={() => { setIsModalOpen(false) }}
        integration={isModalOpen ? 'llm' : null}
      />
    </section>
  )
}
