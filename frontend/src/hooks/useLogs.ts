import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import type { LogEntry } from '../../../shared/types'
import { apiFetch } from '../lib/api'

interface LogsParams {
  type?: 'scan' | 'deploy'
  limit?: number
  environmentId?: number
  stackName?: string
  actor?: string
}

interface PurgeResult {
  deleted: number
  before: string
}

async function fetchLogs(params: LogsParams): Promise<LogEntry[]> {
  const qs = new URLSearchParams()
  if (params.type) qs.set('type', params.type)
  if (params.limit) qs.set('limit', String(params.limit))
  if (params.environmentId !== undefined) qs.set('environmentId', String(params.environmentId))
  if (params.stackName) qs.set('stackName', params.stackName)
  if (params.actor) qs.set('actor', params.actor)
  const res = await apiFetch(`/api/logs?${qs.toString()}`)
  if (!res.ok) throw new Error('Failed to fetch logs')
  return res.json() as Promise<LogEntry[]>
}

async function fetchLogActors(): Promise<string[]> {
  const res = await apiFetch('/api/logs/actors')
  if (!res.ok) throw new Error('Failed to fetch log actors')
  return res.json() as Promise<string[]>
}

async function purgeLogs(): Promise<PurgeResult> {
  const res = await apiFetch('/api/logs', { method: 'DELETE' })
  if (!res.ok) throw new Error('Failed to purge logs')
  return res.json() as Promise<PurgeResult>
}

export function useLogs(params: LogsParams = {}) {
  return useQuery<LogEntry[]>({
    queryKey: ['logs', params],
    queryFn: () => fetchLogs(params),
  })
}

export function useLogActors() {
  return useQuery<string[]>({
    queryKey: ['logs', 'actors'],
    queryFn: fetchLogActors,
  })
}

export function usePurgeLogs() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: purgeLogs,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['logs'] })
    },
  })
}
