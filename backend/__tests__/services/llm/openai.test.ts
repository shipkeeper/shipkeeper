import { describe, it, expect, vi, beforeEach } from 'vitest'
import { OpenAIClient } from '../../../services/llm/openai'

vi.mock('../../../config/env', () => ({
  env: {
    LLM_PLATFORM: 'openai',
    LLM_API_KEY: 'sk-test-key',
    LLM_MODEL: 'gpt-4o-mini',
  },
}))

vi.mock('../../../logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}))

const mockFetch = vi.fn()
vi.stubGlobal('fetch', mockFetch)

describe('OpenAIClient', () => {
  let client: OpenAIClient

  beforeEach(() => {
    client = new OpenAIClient()
    vi.clearAllMocks()
  })

  describe('generateSummary', () => {
    it('returns message content on success', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve({
            choices: [{ message: { content: '- Bug fixes\n- Performance improvements' } }],
          }),
      })

      const result = await client.generateSummary('Summarize nginx update')

      expect(result).toBe('- Bug fixes\n- Performance improvements')
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.openai.com/v1/chat/completions',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({
            Authorization: 'Bearer sk-test-key',
          }) as Record<string, string>,
        })
      )
    })

    it('throws on non-ok response', async () => {
      mockFetch.mockResolvedValueOnce({ ok: false, status: 401 })

      await expect(client.generateSummary('prompt')).rejects.toThrow('OpenAI chat failed: 401')
    })

    it('returns empty string when choices are empty', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ choices: [] }),
      })

      const result = await client.generateSummary('prompt')
      expect(result).toBe('')
    })
  })

  describe('checkConnectivity', () => {
    it('returns connected on ok response', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ data: [] }),
      })

      const status = await client.checkConnectivity()
      expect(status).toBe('connected')
    })

    it('returns error on non-ok response', async () => {
      mockFetch.mockResolvedValueOnce({ ok: false, status: 403 })

      const status = await client.checkConnectivity()
      expect(status).toBe('error')
    })

    it('returns error on network failure', async () => {
      mockFetch.mockRejectedValueOnce(new Error('Network error'))

      const status = await client.checkConnectivity()
      expect(status).toBe('error')
    })

    it('logue un warn avec référence E010 sur échec réseau', async () => {
      mockFetch.mockRejectedValueOnce(new Error('Network error'))

      await client.checkConnectivity()

      const { logger } = await import('../../../logger')
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ err: 'Network error' }),
        expect.stringContaining('(see docs/errors.md#e010)')
      )
    })
  })
})
