import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { useJobStatus } from './useJobStatus'
import type { DeployStatus } from '../../../shared/types'

vi.mock('../lib/api', () => ({
  apiFetch: vi.fn(),
}))

import { apiFetch } from '../lib/api'

// Sondage du statut d'un job : arrêté sur un statut terminal (unknown compris), poursuivi tant que le hissage est
// en cours côté serveur (queued, running, deploying, verifying).

function respondWith(status: DeployStatus) {
  vi.mocked(apiFetch).mockResolvedValue({
    ok: true,
    status: 200,
    json: () => Promise.resolve({ status, code: null, updatedAt: '2026-11-16T10:00:00.000Z', deadlineAt: '2026-11-16T10:23:00.000Z' }),
  } as unknown as Response)
}

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

describe('useJobStatus', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  it.each<DeployStatus>(['success', 'error', 'unknown', 'interrupted'])('%s : terminal, le sondage s\'arrête', async status => {
    respondWith(status)
    renderHook(() => useJobStatus('job-1'), { wrapper })

    await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })

    expect(apiFetch).toHaveBeenCalledTimes(1)
  })

  it.each<DeployStatus>(['queued', 'running', 'deploying', 'verifying'])('%s : en cours, le sondage continue toutes les 2 s', async status => {
    respondWith(status)
    renderHook(() => useJobStatus('job-1'), { wrapper })

    await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })

    expect(vi.mocked(apiFetch).mock.calls.length).toBeGreaterThanOrEqual(4)
  })
})
