import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import type { Settings } from '../../../shared/types'
import { apiFetch } from '../lib/api'

async function fetchSettings(): Promise<Settings> {
  const res = await apiFetch('/api/settings')
  if (!res.ok) throw new Error('Failed to fetch settings')
  return res.json() as Promise<Settings>
}

export function useSettings() {
  return useQuery<Settings>({
    queryKey: ['settings'],
    queryFn: fetchSettings,
  })
}

async function putSettingsBlock(path: string, body: unknown): Promise<Settings> {
  const res = await apiFetch(`/api/settings/${path}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`Failed to update settings/${path}`)
  return res.json() as Promise<Settings>
}

function useSettingsBlockMutation<TBody>(path: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (body: TBody) => putSettingsBlock(path, body),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['settings'] })
    },
  })
}

export function useUpdateNotifications() {
  return useSettingsBlockMutation<{ notifications: Settings['notifications'] }>('notifications')
}

export function useUpdateScheduler() {
  return useSettingsBlockMutation<{ cron: string }>('scheduler')
}

export function useUpdateStaleRecheck() {
  return useSettingsBlockMutation<{ staleRetryMaxAttempts: number }>('stale-recheck')
}

export function useUpdateLogs() {
  return useSettingsBlockMutation<{ logRetention: number }>('logs')
}
