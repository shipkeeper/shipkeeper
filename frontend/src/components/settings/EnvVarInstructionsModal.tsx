import { useTranslation } from 'react-i18next'
import { Modal } from '../ui/Modal'
import { CopyButton } from '../ui/CopyButton'
import { ENV_VAR_INSTRUCTIONS, type IntegrationKey } from './envVarInstructions'

interface EnvVarInstructionsModalProps {
  isOpen: boolean
  onClose: () => void
  integration: IntegrationKey | null
}

export function EnvVarInstructionsModal({ isOpen, onClose, integration }: EnvVarInstructionsModalProps) {
  const { t } = useTranslation()

  if (integration === null) return null

  const config = ENV_VAR_INSTRUCTIONS[integration]
  const varsBlock = Object.entries(config.vars)
    .map(([key, value]) => `${key}=${value}`)
    .join('\n')

  return (
    <Modal isOpen={isOpen} onClose={onClose} title={t(config.titleKey)}>
      <div className="flex flex-col gap-4">
        <p className="text-sm text-ship-secondary">
          {t('settings.connection.setupModal.instructions')}
        </p>
        {config.noteKey && (
          <p className="text-xs text-ship-tertiary">{t(config.noteKey)}</p>
        )}
        <div className="relative rounded-lg bg-[#D8E8F4] dark:bg-surface-card border border-[#B8D0E4] dark:border-border-subtle p-3">
          <pre className="text-xs font-mono text-ship-primary whitespace-pre-wrap break-all">{varsBlock}</pre>
          <div className="flex justify-end mt-2">
            <CopyButton text={varsBlock} />
          </div>
        </div>
        <a
          href={config.docsAnchor}
          target="_blank"
          rel="noopener noreferrer"
          className="text-xs font-rajdhani text-amber hover:underline"
        >
          {t('settings.connection.setupModal.docsLink')}
        </a>
        <div className="flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-lg bg-amber text-ship-bg font-rajdhani font-semibold text-sm hover:bg-amber-dark transition-colors focus:outline-hidden focus:ring-2 focus:ring-amber"
          >
            {t('settings.connection.setupModal.ok')}
          </button>
        </div>
      </div>
    </Modal>
  )
}
