import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useEnvironments } from '../hooks/useEnvironments'
import { useStacks, useAllStacks, StacksReadFailedError } from '../hooks/useStacks'
import { useScan } from '../hooks/useScan'
import { StackCard } from '../components/dashboard/StackCard'
import { SummaryBar } from '../components/dashboard/SummaryBar'
import { EmptyState } from '../components/dashboard/EmptyState'
import { FirstRunState } from '../components/dashboard/FirstRunState'
import { ScanResultModal } from '../components/dashboard/ScanResultModal'
import { useHasMinRole } from '../hooks/useHasMinRole'
import { useDashboardStore } from '../stores/dashboard'
import type { ScanResult } from '../../../shared/types'

export function Dashboard() {
  const { t } = useTranslation()
  const selectedEnvId = useDashboardStore(s => s.selectedEnvId)
  const setSelectedEnvId = useDashboardStore(s => s.setSelectedEnvId)
  const { data: environments, isPending: envsLoading, isError: envsError } = useEnvironments()
  const { data: stacks, isPending: stacksLoading, error: stacksError } = useStacks(selectedEnvId)
  const allStacksResults = useAllStacks(environments, selectedEnvId === null)
  const { scan, isRunning, lastScanAt, isScanStatusLoading } = useScan()

  const [scanResult, setScanResult] = useState<ScanResult | null>(null)
  const [showScanModal, setShowScanModal] = useState(false)

  const canDeploy = useHasMinRole('operator')

  const allStacks = allStacksResults.flatMap(r => r.data ?? [])
  const allStacksLoading =
    (selectedEnvId === null && environments === undefined) ||
    allStacksResults.some(r => r.isPending)
  // Un environnement illisible n'empêche pas d'afficher les autres : son erreur s'affiche à sa place.
  const errorByEnvId = new Map((environments ?? []).flatMap((env, i) => {
    const err = allStacksResults[i]?.error
    return err ? [[env.id, err] as const] : []
  }))
  const stacksErrorText = (err: Error) =>
    err instanceof StacksReadFailedError ? t('dashboard.stacksReadFailed') : t('errors.generic')

  const displayedStacks = selectedEnvId !== null ? (stacks ?? []) : allStacks

  const isFirstRun = lastScanAt === null && !isRunning && !envsLoading && !isScanStatusLoading

  if (envsLoading) {
    return (
      <div className="flex min-h-[200px] items-center justify-center">
        <p className="text-ship-secondary">{t('app.loading')}</p>
      </div>
    )
  }

  // La cause Portainer (injoignable, clé refusée) est expliquée par le bandeau de mode dégradé,
  // alimenté par l'état du backend : ici, seulement l'échec du chargement.
  if (envsError) {
    return (
      <div className="flex min-h-[200px] items-center justify-center">
        <p className="text-badge-error-fg">{t('errors.generic')}</p>
      </div>
    )
  }

  return (
    <div className="px-4 py-6 sm:px-6">
      {/* Environment selector */}
      <div className="mb-5 flex flex-wrap items-center gap-3">
        <label htmlFor="env-select" className="text-xs font-rajdhani font-semibold uppercase tracking-wide text-ship-secondary">
          {t('dashboard.environments')}
        </label>
        <select
          id="env-select"
          value={selectedEnvId ?? ''}
          onChange={e => {
            const val = e.target.value
            setSelectedEnvId(val === '' ? null : parseInt(val, 10))
          }}
          className="w-auto min-w-0 max-w-full truncate rounded-lg border border-border-subtle bg-surface-primary pl-3 pr-8 py-1.5 text-sm text-ship-primary font-rajdhani focus:border-amber focus:outline-hidden"
        >
          <option value="">{t('dashboard.allEnvironments')}</option>
          {environments?.map(env => (
            <option key={env.id} value={env.id}>
              {env.name} ({t('dashboard.stacksCount', { count: env.stackCount })})
            </option>
          ))}
        </select>
      </div>

      {/* First run state */}
      {isFirstRun && displayedStacks.length === 0 && (
        <FirstRunState
          onScan={() => {
            scan(undefined, {
              onSuccess: (result: ScanResult) => {
                setScanResult(result)
                setShowScanModal(true)
              },
            })
          }}
          isScanning={isRunning}
        />
      )}

      {/* Summary bar - shown when stacks loaded */}
      {!isFirstRun && displayedStacks.length > 0 && (
        <div className="mb-5">
          <SummaryBar stacks={displayedStacks} />
        </div>
      )}

      {/* All environments view */}
      {selectedEnvId === null && (!isFirstRun || allStacks.length > 0) && (
        <>
          {allStacksLoading && (
            <div className="flex items-center gap-2 text-sm text-ship-secondary">
              <span className="h-4 w-4 animate-spin rounded-full border-2 border-border-subtle border-t-amber" />
              {t('app.loading')}
            </div>
          )}
          {!allStacksLoading && errorByEnvId.size === 0 && allStacks.length === 0 && (
            <EmptyState />
          )}
          {!allStacksLoading && environments?.map(env => {
            const envError = errorByEnvId.get(env.id)
            if (envError) {
              return (
                <section key={env.id} className="mb-8">
                  <h2 className="mb-3 text-xs font-rajdhani font-semibold text-ship-secondary uppercase tracking-wide">
                    {env.name}
                  </h2>
                  <p role="alert" className="text-sm text-badge-error-fg">{stacksErrorText(envError)}</p>
                </section>
              )
            }
            const envStacks = allStacks.filter(s => s.environmentId === env.id)
            if (envStacks.length === 0) return null
            return (
              <section key={env.id} className="mb-8">
                <h2 className="mb-3 text-xs font-rajdhani font-semibold text-ship-secondary uppercase tracking-wide">
                  {env.name}
                </h2>
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 items-start">
                  {envStacks.map(stack => (
                    <StackCard
                      key={stack.id ?? stack.name}
                      stack={stack}
                      canDeploy={canDeploy}
                    />
                  ))}
                </div>
              </section>
            )
          })}
        </>
      )}

      {/* Single environment view */}
      {selectedEnvId !== null && stacksLoading && (
        <div className="flex items-center gap-2 text-sm text-ship-secondary">
          <span className="h-4 w-4 animate-spin rounded-full border-2 border-border-subtle border-t-amber" />
          {t('app.loading')}
        </div>
      )}
      {selectedEnvId !== null && !stacksLoading && stacksError !== null && (
        <p role="alert" className="text-sm text-badge-error-fg">{stacksErrorText(stacksError)}</p>
      )}
      {selectedEnvId !== null && !stacksLoading && stacksError === null && (stacks ?? []).length === 0 && (
        <EmptyState />
      )}
      {selectedEnvId !== null && !stacksLoading && stacks !== undefined && stacks.length > 0 && (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 items-start">
          {stacks.map(stack => (
            <StackCard
              key={stack.id ?? stack.name}
              stack={stack}
              canDeploy={canDeploy}
            />
          ))}
        </div>
      )}

      {/* Post-scan modal */}
      {scanResult !== null && (
        <ScanResultModal
          isOpen={showScanModal}
          onClose={() => { setShowScanModal(false) }}
          result={scanResult}
        />
      )}
    </div>
  )
}
