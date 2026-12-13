import { describe, it, expect, vi, beforeEach } from 'vitest'
import { AnthropicClient } from '../../../services/llm/anthropic'

vi.mock('../../../config/env', () => ({
  env: {
    LLM_PLATFORM: 'anthropic',
    LLM_API_KEY: 'sk-ant-test',
    LLM_MODEL: 'claude-haiku-4-5-20251001',
  },
}))

vi.mock('../../../logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}))

const mockFetch = vi.fn()
vi.stubGlobal('fetch', mockFetch)

describe('AnthropicClient', () => {
  let client: AnthropicClient

  beforeEach(() => {
    client = new AnthropicClient()
    vi.clearAllMocks()
  })

  describe('generateSummary', () => {
    it('returns text content on success', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve({
            content: [{ type: 'text', text: '- Security patches\n- Performance improvements' }],
          }),
      })

      const result = await client.generateSummary('Summarize nginx update')

      expect(result).toBe('- Security patches\n- Performance improvements')
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.anthropic.com/v1/messages',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({
            'x-api-key': 'sk-ant-test',
            'anthropic-version': '2023-06-01',
          }) as Record<string, string>,
        })
      )
    })

    it('throws on non-ok response', async () => {
      mockFetch.mockResolvedValueOnce({ ok: false, status: 401 })

      await expect(client.generateSummary('prompt')).rejects.toThrow(
        'Anthropic messages failed: 401'
      )
    })

    it('returns empty string when content has no text block', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ content: [{ type: 'tool_use', text: undefined }] }),
      })

      const result = await client.generateSummary('prompt')
      expect(result).toBe('')
    })
  })

  describe('checkConnectivity', () => {
    it('returns connected on 200 response', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
      })

      const status = await client.checkConnectivity()
      expect(status).toBe('connected')
    })

    it('interroge GET /v1/models (non facturé), jamais POST /messages', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, status: 200 })

      await client.checkConnectivity()

      expect(mockFetch).toHaveBeenCalledTimes(1)
      const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit]
      expect(url).toBe('https://api.anthropic.com/v1/models?limit=1')
      expect(init.method).toBeUndefined()
      expect(init.body).toBeUndefined()
      expect(init.headers).toEqual(expect.objectContaining({
        'x-api-key': 'sk-ant-test',
        'anthropic-version': '2023-06-01',
      }))
    })

    it('returns error on 400 (no longer treated as connected)', async () => {
      mockFetch.mockResolvedValueOnce({ ok: false, status: 400 })

      const status = await client.checkConnectivity()
      expect(status).toBe('error')
    })

    it('returns error on 403 (auth failure)', async () => {
      mockFetch.mockResolvedValueOnce({ ok: false, status: 403 })

      const status = await client.checkConnectivity()
      expect(status).toBe('error')
    })

    it('returns error on network failure', async () => {
      mockFetch.mockRejectedValueOnce(new Error('Connection refused'))

      const status = await client.checkConnectivity()
      expect(status).toBe('error')
    })

    it('logue un warn avec référence E010 sur échec réseau', async () => {
      mockFetch.mockRejectedValueOnce(new Error('Connection refused'))

      await client.checkConnectivity()

      const { logger } = await import('../../../logger')
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ err: 'Connection refused' }),
        expect.stringContaining('(see docs/errors.md#e010)')
      )
    })
  })
})
