import { useState, useEffect } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useLogs } from './useLogs'
import { useDashboardStore } from '../stores/dashboard'
import type { ScanResult } from '../../../shared/types'
import { apiFetch } from '../lib/api'

export const SCAN_IN_PROGRESS = 'SCAN_IN_PROGRESS' as const

async function triggerScan(environmentId: number | null): Promise<ScanResult> {
  const res = await apiFetch('/api/scan', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(environmentId === null ? {} : { environmentId }),
  })
  if (res.status === 409) throw new Error(SCAN_IN_PROGRESS)
  if (!res.ok) throw new Error('SCAN_FAILED')
  return res.json() as Promise<ScanResult>
}

export function useScan() {
  const queryClient = useQueryClient()
  const selectedEnvId = useDashboardStore(s => s.selectedEnvId)
  const { data: lastLogs, isPending: isScanStatusLoading } = useLogs({ type: 'scan', limit: 1 })

  // Timestamp captured at scan start - non-null while scan is running in background
  const [scanStartRef, setScanStartRef] = useState<string | null>(null)

  // Poll logs every 3s while scan is in progress
  useEffect(() => {
    if (!scanStartRef) return
    const interval = setInterval(() => {
      void queryClient.invalidateQueries({ queryKey: ['logs'] })
    }, 3000)
    return () => clearInterval(interval)
  }, [scanStartRef, queryClient])

  // Detect scan completion: new log entry finished after scan was triggered
  useEffect(() => {
    if (!scanStartRef || !lastLogs?.[0]?.finished_at) return
    if (lastLogs[0].finished_at > scanStartRef) {
      setScanStartRef(null)
      void queryClient.invalidateQueries({ queryKey: ['stacks'] })
    }
  }, [lastLogs, scanStartRef, queryClient])

  const mutation = useMutation({
    mutationFn: () => triggerScan(selectedEnvId),
    onMutate: () => {
      setScanStartRef(new Date().toISOString())
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['stacks'] })
      void queryClient.invalidateQueries({ queryKey: ['logs'] })
    },
    onError: (error: Error) => {
      if (error.message !== SCAN_IN_PROGRESS) {
        setScanStartRef(null)
      }
    },
  })

  const lastScanAt = mutation.data?.finishedAt ?? lastLogs?.[0]?.finished_at ?? null
  const isRunning =
    mutation.isPending ||
    scanStartRef !== null ||
    (mutation.isError && mutation.error.message === SCAN_IN_PROGRESS)

  return {
    scan: mutation.mutate,
    isRunning,
    lastScanAt,
    isScanStatusLoading,
  }
}
