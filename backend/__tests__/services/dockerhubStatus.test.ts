import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}))

vi.mock('../../config/env', () => ({
  env: { DOCKERHUB_USERNAME: undefined, DOCKERHUB_TOKEN: undefined },
  isDockerhubConfigured: (e: { DOCKERHUB_USERNAME?: string; DOCKERHUB_TOKEN?: string }) =>
    Boolean(e.DOCKERHUB_USERNAME && e.DOCKERHUB_TOKEN),
}))

const mockFetch = vi.fn()
vi.stubGlobal('fetch', mockFetch)

import { env } from '../../config/env'
import { logger } from '../../logger'
import { checkDockerhubStatus, resetDockerhubStatusCache } from '../../services/dockerhubStatus'

const mockEnv = env as unknown as { DOCKERHUB_USERNAME: string | undefined; DOCKERHUB_TOKEN: string | undefined }

const USERNAME = 'shipkeeper-user'
const TOKEN = 'dckr_pat_super-secret-token-value'

beforeEach(() => {
  vi.clearAllMocks()
  resetDockerhubStatusCache()
  mockEnv.DOCKERHUB_USERNAME = USERNAME
  mockEnv.DOCKERHUB_TOKEN = TOKEN
})

describe('checkDockerhubStatus', () => {
  it.each([
    { username: undefined, token: undefined },
    { username: USERNAME, token: undefined },
    { username: undefined, token: TOKEN },
  ])('returns not_configured without any request when credentials are incomplete ($username, $token)', async ({ username, token }) => {
    mockEnv.DOCKERHUB_USERNAME = username
    mockEnv.DOCKERHUB_TOKEN = token

    expect(await checkDockerhubStatus()).toBe('not_configured')
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('returns connected when the token endpoint accepts the credentials (200)', async () => {
    mockFetch.mockResolvedValue({ ok: true, status: 200 })

    expect(await checkDockerhubStatus()).toBe('connected')
  })

  it.each([401, 403, 429, 500])('returns error when the token endpoint answers %i', async status => {
    mockFetch.mockResolvedValue({ ok: false, status })

    expect(await checkDockerhubStatus()).toBe('error')
  })

  it('returns error on network failure or timeout', async () => {
    mockFetch.mockRejectedValue(new Error('The operation was aborted due to timeout'))

    expect(await checkDockerhubStatus()).toBe('error')
  })

  it('requests a pull token on auth.docker.io only - never a manifest (no pull consumed)', async () => {
    mockFetch.mockResolvedValue({ ok: true, status: 200 })

    await checkDockerhubStatus()

    expect(mockFetch).toHaveBeenCalledTimes(1)
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit]
    const parsed = new URL(url)
    expect(parsed.origin).toBe('https://auth.docker.io')
    expect(parsed.pathname).toBe('/token')
    expect(parsed.searchParams.get('scope')).toMatch(/^repository:[^:]+:pull$/)
    expect(url).not.toContain('/manifests/')
    expect(init.redirect).toBe('error')
    expect(init.signal).toBeInstanceOf(AbortSignal)
  })

  it('sends the credentials as Basic auth', async () => {
    mockFetch.mockResolvedValue({ ok: true, status: 200 })

    await checkDockerhubStatus()

    const [, init] = mockFetch.mock.calls[0] as [string, { headers: Record<string, string> }]
    const expected = Buffer.from(`${USERNAME}:${TOKEN}`).toString('base64')
    expect(init.headers.Authorization).toBe(`Basic ${expected}`)
  })

  it('caches the result instead of probing Docker Hub on every call', async () => {
    mockFetch.mockResolvedValue({ ok: true, status: 200 })

    await checkDockerhubStatus()
    await checkDockerhubStatus()
    await checkDockerhubStatus()

    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  describe('non-fuite de DOCKERHUB_TOKEN', () => {
    it('never logs the token (rejection and network failure paths)', async () => {
      mockFetch.mockResolvedValueOnce({ ok: false, status: 401 })
      await checkDockerhubStatus()
      resetDockerhubStatusCache()
      mockFetch.mockRejectedValueOnce(new Error('ECONNREFUSED'))
      await checkDockerhubStatus()

      const warn = logger.warn as ReturnType<typeof vi.fn>
      expect(warn).toHaveBeenCalledTimes(2)
      const logged = JSON.stringify(warn.mock.calls)
      expect(logged).not.toContain(TOKEN)
      expect(logged).not.toContain(Buffer.from(`${USERNAME}:${TOKEN}`).toString('base64'))
    })

    it('never returns the token in the status value', async () => {
      mockFetch.mockResolvedValue({ ok: true, status: 200 })

      const status = await checkDockerhubStatus()

      expect(JSON.stringify(status)).not.toContain(TOKEN)
    })
  })
})
