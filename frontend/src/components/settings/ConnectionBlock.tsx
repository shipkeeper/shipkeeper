import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useHealthStatus } from '../../hooks/useHealthStatus'
import type { ServiceStatus } from '../../../../shared/types'
import { LLM_SUMMARIES_ENABLED } from '../../../../shared/features'
import { EnvVarInstructionsModal } from './EnvVarInstructionsModal'
import type { IntegrationKey } from './envVarInstructions'

function StatusDot({ status }: { status: ServiceStatus }) {
  const colors: Record<ServiceStatus, string> = {
    connected:     'bg-badge-ok-fg',
    error:         'bg-badge-error-fg',
    not_configured: 'bg-badge-muted-fg',
  }
  return <span className={`h-2 w-2 rounded-full shrink-0 ${colors[status]}`} />
}

export function ConnectionBlock() {
  const { t } = useTranslation()
  const { data, canViewStatus } = useHealthStatus()
  const [openIntegration, setOpenIntegration] = useState<IntegrationKey | null>(null)

  const services = ([
    { key: 'portainer' as const, label: t('settings.connection.portainer'), configurable: false },
    { key: 'ntfy'      as const, label: t('settings.connection.ntfy'), configurable: true },
    { key: 'dockerhub' as const, label: t('settings.connection.dockerhub'), configurable: true },
    { key: 'llm'       as const, label: t('settings.connection.llm'), configurable: true },
    // Airflow retiré de la V1 (V1, T11) : code d'intégration dormant, plus de ligne dans l'interface.
  ] as const).filter(s => LLM_SUMMARIES_ENABLED || s.key !== 'llm')

  const statusLabel: Record<ServiceStatus, string> = {
    connected:     t('settings.connection.connected'),
    error:         t('settings.connection.error'),
    not_configured: t('settings.connection.notConfigured'),
  }

  return (
    <section className="flex flex-col gap-4">
      <h2 className="font-rajdhani font-semibold text-base text-ship-primary uppercase tracking-wide">
        {t('settings.connection.title')}
      </h2>
      {!canViewStatus && (
        <p className="text-xs text-ship-tertiary">{t('settings.connection.statusRequiresOperator')}</p>
      )}
      <div className="grid grid-cols-2 gap-3">
        {services.map(({ key, label, configurable }) => {
          const status: ServiceStatus = data?.[key] ?? 'not_configured'
          const showSetupButton = canViewStatus && configurable && status === 'not_configured'
          return (
            <div key={key} className="flex items-center justify-between px-4 py-3 rounded-lg bg-[#D8E8F4] dark:bg-surface-card border border-[#B8D0E4] dark:border-border-subtle">
              <span className="font-rajdhani text-sm text-ship-primary">{label}</span>
              <div className="flex items-center gap-2">
                {showSetupButton && (
                  <button
                    type="button"
                    onClick={() => { setOpenIntegration(key) }}
                    className="text-xs font-rajdhani text-amber hover:underline focus:outline-hidden focus:ring-2 focus:ring-amber rounded-sm"
                  >
                    {t('settings.connection.setupModal.trigger')}
                  </button>
                )}
                {canViewStatus && (
                  <>
                    <StatusDot status={status} />
                    <span className="text-xs text-[#2F5470] dark:text-ship-secondary font-rajdhani">{statusLabel[status]}</span>
                  </>
                )}
              </div>
            </div>
          )
        })}
      </div>
      <EnvVarInstructionsModal
        isOpen={openIntegration !== null}
        onClose={() => { setOpenIntegration(null) }}
        integration={openIntegration}
      />
    </section>
  )
}
