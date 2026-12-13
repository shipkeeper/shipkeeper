import { useQuery } from '@tanstack/react-query'
import type { PortainerEnvironment } from '../../../shared/types'
import { apiFetch } from '../lib/api'

async function fetchEnvironments(): Promise<PortainerEnvironment[]> {
  const res = await apiFetch('/api/environments')
  if (!res.ok) throw new Error('Failed to fetch environments')
  return res.json() as Promise<PortainerEnvironment[]>
}

export function useEnvironments() {
  return useQuery<PortainerEnvironment[]>({
    queryKey: ['environments'],
    queryFn: fetchEnvironments,
    refetchInterval: 30_000,
  })
}
