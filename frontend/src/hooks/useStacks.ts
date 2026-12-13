import { useQuery, useQueries, useMutation, useQueryClient } from '@tanstack/react-query'
import type { Stack, PortainerEnvironment, DeployInProgressResponse, HoistBlockedResponse, LocalBuildResponse, NothingToHoistResponse, RedeployAcceptedResponse, StackExcludedResponse, StackReadFailedResponse, StacksReadFailedResponse } from '../../../shared/types'
import { apiFetch } from '../lib/api'
import { PORTAINER_STATUS_QUERY_KEY } from './usePortainerStatus'

// Portainer n'a pas pu lister les conteneurs ou les stacks de l'environnement (E022) : affiché comme
// tel, jamais comme un environnement vide.
export class StacksReadFailedError extends Error {
  constructor() {
    super('STACKS_READ_FAILED')
    this.name = 'StacksReadFailedError'
  }
}

async function fetchStacks(environmentId: number): Promise<Stack[]> {
  const res = await apiFetch(`/api/stacks?environmentId=${environmentId.toString()}`)
  if (res.status === 502) {
    const data = (await res.json()) as Partial<StacksReadFailedResponse>
    if (data.error === 'STACKS_READ_FAILED') throw new StacksReadFailedError()
  }
  if (!res.ok) throw new Error('Failed to fetch stacks')
  return res.json() as Promise<Stack[]>
}

export function useStacks(environmentId: number | null) {
  return useQuery<Stack[]>({
    queryKey: ['stacks', environmentId],
    queryFn: () => fetchStacks(environmentId!),
    enabled: environmentId !== null,
    refetchInterval: 30_000,
  })
}

export function useAllStacks(
  environments: PortainerEnvironment[] | undefined,
  enabled: boolean,
) {
  return useQueries({
    queries: (environments ?? []).map(env => ({
      queryKey: ['stacks', env.id] as const,
      queryFn: () => fetchStacks(env.id),
      enabled,
      refetchInterval: 30_000,
    })),
  })
}

export function useImageRecheck() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({
      imageName,
      environmentId,
    }: {
      imageName: string
      environmentId: number
    }) => {
      const res = await apiFetch('/api/images/recheck', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ imageName, environmentId }),
      })
      if (res.status === 409) {
        throw new Error('RECHECK_IN_PROGRESS')
      }
      if (!res.ok) throw new Error('Recheck failed')
      return res.json() as Promise<{ status: string }>
    },
    onSuccess: (_data, variables) => {
      void queryClient.invalidateQueries({ queryKey: ['stacks', variables.environmentId] })
    },
  })
}

export class HoistBlockedError extends Error {
  constructor() {
    super('HOIST_BLOCKED')
  }
}

// Clé du refus « aucune mise à jour à appliquer » (E029) : l'état affiché était périmé, la liste des stacks est relue.
const NOTHING_TO_HOIST_TOAST = 'portainer.hoistNothingToHoistToast'

// Hissage refusé ou impossible à lancer : toastKey est la clé i18n du message à afficher.
export class HoistRequestError extends Error {
  constructor(readonly toastKey: string) {
    super(toastKey)
  }
}

export function useRedeploy() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({
      stackId,
    }: {
      stackId: number
      // Clé du cache à rafraîchir après le hissage, jamais envoyée : le backend relit
      // l'environnement dans Portainer.
      environmentId: number
    }) => {
      const res = await apiFetch(`/api/stacks/${stackId.toString()}/redeploy`, { method: 'POST' })
      if (res.status === 502) {
        const data = (await res.json()) as Partial<StackReadFailedResponse>
        if (data.error === 'STACK_READ_FAILED') throw new HoistRequestError('portainer.hoistReadFailedToast')
      }
      if (res.status === 409) {
        const data = (await res.json()) as HoistBlockedResponse | StackExcludedResponse | LocalBuildResponse | NothingToHoistResponse | DeployInProgressResponse
        // Refus du backend : état Portainer non « ok » (E001/E002/E003), aucun job créé.
        if (data.error === 'HOIST_BLOCKED') throw new HoistBlockedError()
        // Refus du backend : stack exclue (E020), aucun job créé.
        if (data.error === 'STACK_EXCLUDED') throw new HoistRequestError('portainer.hoistExcludedToast')
        // Refus du backend : image construite localement (E021), aucun job créé.
        if (data.error === 'LOCAL_BUILD') throw new HoistRequestError('portainer.hoistLocalBuildToast')
        // Refus du backend : aucune mise à jour à appliquer d'après sa vue (E029), aucun job créé.
        if (data.error === 'NOTHING_TO_HOIST') throw new HoistRequestError(NOTHING_TO_HOIST_TOAST)
        // Not a failure - a job for this stack is already in flight (mid-redeploy or its
        // background digest verification still running). Attach to it instead of erroring.
        return { jobId: data.jobId, waitSeconds: data.waitSeconds, alreadyExists: true as const }
      }
      if (!res.ok) throw new HoistRequestError('portainer.hoistFailedToast')
      const data = (await res.json()) as RedeployAcceptedResponse
      return { jobId: data.jobId, waitSeconds: data.waitSeconds, alreadyExists: false as const }
    },
    onSuccess: (_data, variables) => {
      void queryClient.invalidateQueries({ queryKey: ['stacks', variables.environmentId] })
    },
    onError: (err, variables) => {
      // L'état affiché était périmé : le recharger fait apparaître le bandeau et désactive HISSER.
      if (err instanceof HoistBlockedError) void queryClient.invalidateQueries({ queryKey: PORTAINER_STATUS_QUERY_KEY })
      // Aucune mise à jour d'après le serveur : la liste relue retire HISSER.
      if (err instanceof HoistRequestError && err.toastKey === NOTHING_TO_HOIST_TOAST) {
        void queryClient.invalidateQueries({ queryKey: ['stacks', variables.environmentId] })
      }
    },
  })
}
