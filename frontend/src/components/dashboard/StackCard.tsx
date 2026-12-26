import { useState, useEffect, useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { useQueryClient } from '@tanstack/react-query'
import { ChevronDown, ChevronUp, Anchor, Shield, AlertTriangle } from 'lucide-react'
import type { DeployStatus, HoistBlocker, Stack } from '../../../../shared/types'
import { useRedeploy, HoistBlockedError, HoistRequestError } from '../../hooks/useStacks'
import { useJobStatus } from '../../hooks/useJobStatus'
import { useToastStore } from '../ui/Toast'
import { clearHoistSession, readHoistSession, writeHoistSession, type HoistSession } from '../../lib/hoistSession'
import { StatusBadge } from './StatusBadge'
import { isPinnedTag } from '../../../../shared/imageTag'
import { HoistButton } from './HoistButton'
import { ImageStatusNote, StackCardDetail } from './StackCardDetail'
import { DeployAnimation, type DeployState } from './DeployAnimation'

interface StackCardProps {
  stack: Stack
  canDeploy: boolean
}

// Motif affiché par HISSER pour chaque blocage structurel renvoyé par le backend.
const HOIST_BLOCKER_KEYS: Record<HoistBlocker, string> = {
  'unmanaged': 'portainer.hoistDisabled.unmanaged',
  'excluded': 'portainer.hoistDisabled.excluded',
  'git-managed': 'portainer.hoistDisabled.gitManaged',
  'deploying': 'portainer.hoistDisabled.deploying',
  'local-build': 'portainer.hoistDisabled.localBuild',
}

const CRANE_DURATION_MS = 8_000
const IN_PROGRESS_DURATION_MS = 4_000
// Le toast du succès reste 6 s, fermable (conception B, §3.6).
const SUCCESS_TOAST_MS = 6_000

const TERMINAL_STATUSES: readonly DeployStatus[] = ['success', 'error', 'unknown', 'interrupted']

function isTerminal(status: DeployStatus | undefined): boolean {
  return status !== undefined && TERMINAL_STATUSES.includes(status)
}

export function StackCard({ stack, canDeploy }: StackCardProps) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const addToast = useToastStore(s => s.addToast)
  const redeploy = useRedeploy()

  // Hissage suivi avant un rechargement de la page (sessionStorage) : le sondage et l'attente reprennent.
  const [restored] = useState<HoistSession | null>(() => (stack.id === null ? null : readHoistSession(stack.environmentId, stack.id)))
  const [detailOpen, setDetailOpen] = useState(false)
  const [deployState, setDeployState] = useState<DeployState>(restored === null ? 'idle' : 'in-progress-message')
  const [jobId, setJobId] = useState<string | null>(restored?.jobId ?? null)
  const [stopWaitingAt, setStopWaitingAt] = useState<number | null>(restored?.stopWaitingAt ?? null)
  const [successPulse, setSuccessPulse] = useState(false)

  const jobStatus = useJobStatus(jobId)
  const { refetch: refetchJobStatus } = jobStatus

  // Fin du suivi par la carte : plus de sondage, plus de reprise après rechargement.
  const stopTracking = useCallback(() => {
    if (stack.id !== null) clearHoistSession(stack.environmentId, stack.id)
    setJobId(null)
    setStopWaitingAt(null)
  }, [stack.id, stack.environmentId])

  // Advance state machine based on job status
  useEffect(() => {
    if (jobStatus.isError) {
      if (stack.id !== null) clearHoistSession(stack.environmentId, stack.id)
      setDeployState('statusUnknown')
      addToast(t('deploy.statusUnknownToast', { name: stack.name }), 'error', 0)
      const id = setTimeout(() => {
        setDeployState('idle')
        stopTracking()
      }, 500)
      return () => { clearTimeout(id) }
    }

    const status = jobStatus.data?.status
    if (status === undefined) return

    if (status === 'success') {
      if (stack.id !== null) clearHoistSession(stack.environmentId, stack.id)
      setDeployState('success')
      setSuccessPulse(true)
      addToast(t('deploy.successToast', { name: stack.name }), 'success', SUCCESS_TOAST_MS)
      const id = setTimeout(() => {
        void queryClient.invalidateQueries({ queryKey: ['stacks', stack.environmentId] })
        setDeployState('idle')
        stopTracking()
        setSuccessPulse(false)
      }, 3000)
      return () => { clearTimeout(id) }
    }

    if (status === 'error' || status === 'interrupted' || status === 'unknown') {
      if (stack.id !== null) clearHoistSession(stack.environmentId, stack.id)
      setDeployState('error')
      // Toast nommé par le code du résultat (refus E018 à E021, E009, E024, E025, E027, E028) ; sans code, toast
      // de l'état. Tous nomment la stack.
      const code = jobStatus.data?.code ?? null
      const message = code !== null
        ? t(`deploy.resultToast.${code}`, { name: stack.name })
        : status === 'unknown'
          ? t('deploy.statusUnknownToast', { name: stack.name })
          : status === 'interrupted'
            ? t('deploy.interruptedToast', { name: stack.name })
            : t('deploy.errorToast', { name: stack.name })
      addToast(message, 'error', 0)
      // HISSER ne revient qu'avec la vue serveur relue : après un E024 la mise à jour reste proposée (nouvel essai
      // possible), après un E028 ou une image changée elle ne l'est plus.
      let cancelled = false
      const id = setTimeout(() => {
        void queryClient.invalidateQueries({ queryKey: ['stacks', stack.environmentId] }).then(() => {
          if (cancelled) return
          setDeployState('idle')
          stopTracking()
        })
      }, 500)
      return () => {
        cancelled = true
        clearTimeout(id)
      }
    }
  }, [jobStatus.isError, jobStatus.data?.status, jobStatus.data?.code, stack.id, stack.name, stack.environmentId, queryClient, addToast, stopTracking, t])

  // Fin de l'attente (§3.6) : waitSeconds après le clic, le statut est relu sur le serveur. Terminal : l'effet
  // précédent affiche le toast du résultat. Encore en cours : toast neutre nommant la stack, la carte cesse
  // d'attendre et garde le blocage « deploying » de la vue serveur (liste des stacks relue) jusqu'à la fin réelle.
  const jobFinished = isTerminal(jobStatus.data?.status)
  useEffect(() => {
    if (jobId === null || stopWaitingAt === null || jobFinished) return

    let cancelled = false
    const stopWaiting = async () => {
      const result = await refetchJobStatus()
      const status = result.data?.status
      // Relecture en échec (isError) ou statut terminal : traités par l'effet du statut.
      if (cancelled || result.isError || status === undefined || isTerminal(status)) return
      // Vue serveur relue d'abord (blocage « deploying ») ; fin du suivi ensuite, d'un bloc : arrêter le suivi
      // relance cet effet, dont le nettoyage annulerait toute suite.
      await queryClient.invalidateQueries({ queryKey: ['stacks', stack.environmentId] })
      if (cancelled) return
      addToast(t('deploy.stillRunningToast', { name: stack.name }), 'info', 0)
      stopTracking()
      setDeployState('idle')
    }

    const id = setTimeout(() => { void stopWaiting() }, Math.max(0, stopWaitingAt - Date.now()))
    return () => {
      cancelled = true
      clearTimeout(id)
    }
  }, [jobId, stopWaitingAt, jobFinished, refetchJobStatus, stopTracking, queryClient, stack.name, stack.environmentId, addToast, t])

  const handleHoist = useCallback(() => {
    const stackId = stack.id
    if (stackId === null) return
    setDeployState('launching')

    // After launching animation (~0.8s), switch to crane
    const launchTimer = setTimeout(() => {
      setDeployState(prev => prev === 'launching' ? 'crane' : prev)

      // After crane duration, switch to in-progress-message if not yet succeeded
      const craneTimer = setTimeout(() => {
        setDeployState(prev => prev === 'crane' ? 'in-progress-message' : prev)

        const lateTimer = setTimeout(() => {
          setDeployState(prev => prev === 'in-progress-message' ? 'late-running' : prev)
        }, IN_PROGRESS_DURATION_MS)

        return () => { clearTimeout(lateTimer) }
      }, CRANE_DURATION_MS)

      return () => { clearTimeout(craneTimer) }
    }, 800)

    const clickedAt = Date.now()
    void (async () => {
      try {
        const result = await redeploy.mutateAsync({
          stackId,
          environmentId: stack.environmentId,
        })
        const session = { jobId: result.jobId, stopWaitingAt: clickedAt + result.waitSeconds * 1000 }
        writeHoistSession(stack.environmentId, stackId, session)
        setStopWaitingAt(session.stopWaitingAt)
        setJobId(session.jobId)
      } catch (err: unknown) {
        clearTimeout(launchTimer)
        setDeployState('idle')
        const message = err instanceof HoistBlockedError
          ? t('portainer.hoistBlockedToast', { name: stack.name })
          : err instanceof HoistRequestError
            ? t(err.toastKey, { name: stack.name })
            : t('portainer.hoistFailedToast', { name: stack.name })
        addToast(message, 'error', 0)
      }
    })()
  }, [stack.id, stack.name, stack.environmentId, redeploy, addToast, t])

  const isDeploying = deployState !== 'idle' && deployState !== 'success' && deployState !== 'error'
  // Le bouton apparaît dès qu'un service a une mise à jour, quel que soit le statut agrégé du badge.
  const hasUpdate = stack.images.some(img => img.hasUpdate)
  const showHoist = canDeploy && hasUpdate && stack.id !== null
  // Motif d'un HISSER désactivé : un blocage structurel implique stack.hoistable false (isHoistable).
  const notHoistableReason = stack.hoistBlocker === null ? null : t(HOIST_BLOCKER_KEYS[stack.hoistBlocker])
  const isMultiService = stack.images.length > 1
  // Image absente du registre ou privée : ne bloque pas HISSER (Portainer peut avoir des identifiants
  // que ShipKeeper n'a pas), mais le pull échouera s'il n'y a pas accès - averti sous le bouton.
  const showRegistryAbsentWarning = stack.hoistable && stack.images.some(img => img.untrackedReason === 'absent')

  return (
    <div
      className={[
        'flex flex-col rounded-xl border bg-[#D8E8F4] dark:bg-surface-card transition-shadow duration-300',
        successPulse
          ? 'border-badge-ok-fg/40 animate-success-pulse-border'
          : 'border-[#B0C8DC] dark:border-border-subtle hover:border-[#8AAFC8] dark:hover:border-border-medium',
        deployState === 'success' ? 'border-badge-ok-fg/40' : '',
      ].join(' ')}
    >
      {/* Header */}
      <div className="flex items-center justify-between px-4 pt-4 pb-3 gap-2">
        <div className="flex items-center gap-2 min-w-0 flex-1">
          {stack.isShipKeeper && (
            <span title={t('stack.thisStack')}>
              <Anchor size={14} className="text-amber shrink-0" />
            </span>
          )}
          {stack.isExcluded && (
            <span title={t('stack.excluded')}>
              <Shield size={14} className="text-ship-tertiary shrink-0" />
            </span>
          )}
          <h3 className="min-w-0 font-rajdhani font-semibold text-surface-primary dark:text-ship-primary wrap-break-word text-base">
            {stack.name}
          </h3>
        </div>
        <StatusBadge status={stack.status} pinnedTag={stack.images.some(img => !img.isUntracked && isPinnedTag(img.currentTag))} />
      </div>

      {/* Image name */}
      {stack.images.length > 0 && deployState === 'idle' && (
        <div className="px-4 pb-1">
          <span className="font-source-code text-xs text-ship-tertiary wrap-break-word">
            {stack.images[0].name}
          </span>
          {/* Une stack à un service n'a pas de détail dépliable : la cause d'erreur s'affiche ici. */}
          {stack.images.length === 1 && <ImageStatusNote img={stack.images[0]} />}
        </div>
      )}

      {/* Deploy animation overlay */}
      {deployState !== 'idle' && (
        <div className="px-4 pb-3">
          <DeployAnimation state={deployState} stackName={stack.name} />
        </div>
      )}

      {/* Excluded stack notice */}
      {stack.isExcluded && hasUpdate && deployState === 'idle' && (
        <div className="mx-4 mb-3 rounded-lg border border-badge-update-fg/30 bg-badge-update px-3 py-2">
          <div className="flex items-start gap-2">
            <AlertTriangle size={14} className="text-badge-update-fg shrink-0 mt-0.5" />
            <p className="text-xs text-badge-update-fg font-rajdhani">
              {t('stack.excludedUpdateNotice')}
            </p>
          </div>
        </div>
      )}

      {/* Detail toggle + hoist */}
      {deployState === 'idle' && (
        <div className="px-4 pb-4 flex flex-col gap-3 mt-auto">
          {stack.images.length > 1 && (
            <button
              type="button"
              onClick={() => { setDetailOpen(o => !o) }}
              className="flex items-center gap-1 text-xs text-ship-secondary hover:text-ship-primary transition-colors focus:outline-hidden"
            >
              {detailOpen ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
              <span className="font-rajdhani">{t('stack.servicesCount', { count: stack.images.length })}</span>
            </button>
          )}

          {detailOpen && <StackCardDetail images={stack.images} environmentId={stack.environmentId} />}

          {showHoist && (
            <HoistButton
              onHoist={handleHoist}
              isHoisting={isDeploying}
              isMultiService={isMultiService}
              isShipKeeper={stack.isShipKeeper}
              notHoistableReason={notHoistableReason}
            />
          )}
          {showHoist && showRegistryAbsentWarning && (
            <div className="flex items-start gap-2">
              <AlertTriangle size={14} className="text-badge-update-fg shrink-0 mt-0.5" />
              <p className="text-xs text-badge-update-fg font-rajdhani">{t('portainer.hoistRegistryAbsentWarning')}</p>
            </div>
          )}
        </div>
      )}

    </div>
  )
}
