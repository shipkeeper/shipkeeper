import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'

vi.mock('../lib/api', () => ({ apiFetch: vi.fn() }))

import { apiFetch } from '../lib/api'
import { useAbout } from './useAbout'

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

describe('useAbout', () => {
  beforeEach(() => { vi.mocked(apiFetch).mockReset() })

  it('lit la version sur GET /api/about (route authentifiée, via apiFetch)', async () => {
    vi.mocked(apiFetch).mockResolvedValue(new Response(JSON.stringify({ version: '1.0.2' }), { status: 200 }))
    const { result } = renderHook(() => useAbout(), { wrapper })
    await waitFor(() => { expect(result.current.data).toEqual({ version: '1.0.2' }) })
    expect(apiFetch).toHaveBeenCalledWith('/api/about')
  })

  it('réponse sans version texte → erreur, rien affiché', async () => {
    vi.mocked(apiFetch).mockResolvedValue(new Response(JSON.stringify({ version: 102 }), { status: 200 }))
    const { result } = renderHook(() => useAbout(), { wrapper })
    await waitFor(() => { expect(result.current.isError).toBe(true) })
    expect(result.current.data).toBeUndefined()
  })
})
