import { useQuery } from '@tanstack/react-query'
import type { HealthStatusResponse } from '../../../shared/types'
import { apiFetch } from '../lib/api'
import { useHasMinRole } from './useHasMinRole'

// /api/health/status est Operator+ (il déclenche des requêtes sortantes) : un rôle inférieur
// n'appelle pas l'endpoint, plutôt que de recevoir un 403 affiché comme « Non configuré ».
export function useHealthStatus() {
  const canViewStatus = useHasMinRole('operator')
  const query = useQuery<HealthStatusResponse>({
    queryKey: ['health-status'],
    queryFn: async () => {
      const res = await apiFetch('/api/health/status')
      if (!res.ok) throw new Error('Failed to fetch health status')
      return res.json() as Promise<HealthStatusResponse>
    },
    refetchInterval: 30_000,
    enabled: canViewStatus,
  })
  return { data: query.data, canViewStatus }
}
