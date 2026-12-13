import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import type { PortainerState, PortainerStatusResponse } from '../../../shared/types'
import { apiFetch } from '../lib/api'

export const PORTAINER_STATUS_QUERY_KEY = ['portainer-status'] as const
const STATUS_POLL_MS = 30_000

async function readStatus(path: string, init?: RequestInit): Promise<PortainerStatusResponse> {
  const res = await apiFetch(path, init)
  if (!res.ok) throw new Error('Failed to fetch Portainer status')
  return res.json() as Promise<PortainerStatusResponse>
}

// État et version de Portainer mis en cache par le backend - seule source du bandeau et de la
// désactivation des boutons HISSER. Tous rôles : la lecture ne déclenche aucun appel vers Portainer.
export function usePortainerStatus() {
  const query = useQuery<PortainerStatusResponse>({
    queryKey: PORTAINER_STATUS_QUERY_KEY,
    queryFn: () => readStatus('/api/portainer/status'),
    refetchInterval: STATUS_POLL_MS,
    staleTime: STATUS_POLL_MS,
  })
  const status = query.data?.status

  return {
    portainer: query.data,
    status,
    checkedAt: query.data?.checkedAt ?? null,
    // Connexion coupée : logo et barre d'erreur. Une version trop ancienne ne l'est pas.
    isDegraded: status === 'unreachable' || status === 'auth_failed',
  }
}

// « Réessayer » : le backend ne revérifie que si le dernier résultat a plus de
// PORTAINER_RECHECK_MIN_INTERVAL_MS, sinon il renvoie celui en cache.
export function usePortainerRecheck() {
  const queryClient = useQueryClient()
  const recheck = useMutation({
    mutationFn: () => readStatus('/api/portainer/status/recheck', { method: 'POST' }),
    onSuccess: data => {
      queryClient.setQueryData(PORTAINER_STATUS_QUERY_KEY, data)
    },
  })

  return { recheck: () => { recheck.mutate() }, isRechecking: recheck.isPending }
}

const HOIST_DISABLED_KEYS: Record<Exclude<PortainerState, 'ok'>, string> = {
  unreachable: 'portainer.hoistDisabled.unreachable',
  auth_failed: 'portainer.hoistDisabled.authFailed',
  too_old: 'portainer.hoistDisabled.tooOld',
}

// Infobulle du bouton HISSER désactivé, null si le hissage est permis. Un état pas encore
// chargé ne désactive rien : le backend refuse de toute façon (409).
export function useHoistDisabledReason(): string | null {
  const { t } = useTranslation()
  const { portainer } = usePortainerStatus()

  if (portainer === undefined || portainer.status === 'ok') return null
  return t(HOIST_DISABLED_KEYS[portainer.status], {
    version: portainer.version,
    minimum: portainer.minimumRequired,
  })
}
