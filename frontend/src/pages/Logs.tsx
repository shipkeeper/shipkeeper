import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Trash2 } from 'lucide-react'
import { useLogs, useLogActors, usePurgeLogs } from '../hooks/useLogs'
import { useEnvironments } from '../hooks/useEnvironments'
import { useHasMinRole } from '../hooks/useHasMinRole'
import { LogFilters } from '../components/logs/LogFilters'
import { LogList } from '../components/logs/LogList'
import { Modal } from '../components/ui/Modal'

export function Logs() {
  const { t } = useTranslation()
  const isAdmin = useHasMinRole('admin')

  const [typeFilter, setTypeFilter] = useState<'all' | 'scan' | 'deploy'>('all')
  const [envFilter, setEnvFilter] = useState<number | null>(null)
  const [stackFilter, setStackFilter] = useState('')
  const [actorFilter, setActorFilter] = useState('')
  const [showPurgeModal, setShowPurgeModal] = useState(false)

  const logsParams = {
    type: typeFilter === 'all' ? undefined : typeFilter,
    environmentId: envFilter ?? undefined,
    stackName: stackFilter || undefined,
    actor: actorFilter || undefined,
  }

  const { data: logs, isPending, isError } = useLogs(logsParams)
  const { data: environments } = useEnvironments()
  const { data: actors } = useLogActors()
  const { mutate: purge, isPending: purging, data: purgeResult } = usePurgeLogs()

  const availableStacks = [...new Set((logs ?? []).map(l => l.environment))].sort()

  return (
    <div className="px-6 py-6 min-h-screen bg-[#EBF2F8] dark:bg-surface-deep">
      <div className="flex items-center justify-between mb-4 gap-3 flex-wrap">
        <LogFilters
          typeFilter={typeFilter}
          onTypeChange={setTypeFilter}
          envFilter={envFilter}
          onEnvChange={setEnvFilter}
          stackFilter={stackFilter}
          onStackChange={setStackFilter}
          actorFilter={actorFilter}
          onActorChange={setActorFilter}
          environments={environments ?? []}
          availableStacks={availableStacks}
          availableActors={actors ?? []}
        />

        {isAdmin && (
          <button
            type="button"
            onClick={() => { setShowPurgeModal(true) }}
            className="flex items-center gap-2 rounded-lg border border-badge-error-fg/40 px-3 py-1.5 text-xs font-rajdhani font-semibold text-badge-error-fg hover:bg-badge-error transition-colors"
          >
            <Trash2 size={12} />
            {t('logs.purge')}
          </button>
        )}
      </div>

      {purgeResult !== undefined && (
        <p className="mb-4 text-sm text-badge-ok-fg font-rajdhani">
          {t('logs.purgeResult', { deleted: purgeResult.deleted, before: new Date(purgeResult.before).toLocaleDateString() })}
        </p>
      )}

      {isPending && (
        <div className="flex items-center gap-2 text-ship-secondary text-sm py-6">
          <span className="h-4 w-4 animate-spin rounded-full border-2 border-border-subtle border-t-amber" />
          {t('app.loading')}
        </div>
      )}
      {!isPending && isError && (
        <p className="text-sm text-badge-error-fg py-6">{t('errors.generic')}</p>
      )}
      {!isPending && !isError && (
        <LogList logs={logs ?? []} />
      )}

      <Modal
        isOpen={showPurgeModal}
        onClose={() => { setShowPurgeModal(false) }}
        title={t('logs.purgeConfirmTitle')}
      >
        <p className="text-sm text-ship-secondary mb-6">{t('logs.purgeConfirmBody')}</p>
        <div className="flex gap-3 justify-end">
          <button
            type="button"
            onClick={() => { setShowPurgeModal(false) }}
            className="px-4 py-2 rounded-lg border border-border-subtle text-ship-secondary font-rajdhani text-sm hover:text-ship-primary transition-colors"
          >
            {t('actions.cancel')}
          </button>
          <button
            type="button"
            disabled={purging}
            onClick={() => {
              purge()
              setShowPurgeModal(false)
            }}
            className="px-4 py-2 rounded-lg bg-badge-error border border-badge-error-fg/40 text-badge-error-fg font-rajdhani font-semibold text-sm hover:opacity-80 disabled:opacity-50 transition-opacity"
          >
            {purging ? t('logs.purging') : t('logs.purge')}
          </button>
        </div>
      </Modal>
    </div>
  )
}
