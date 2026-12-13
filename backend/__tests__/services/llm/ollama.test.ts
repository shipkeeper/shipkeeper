import { describe, it, expect, vi, beforeEach } from 'vitest'
import { OllamaClient } from '../../../services/llm/ollama'

vi.mock('../../../config/env', () => ({
  env: {
    LLM_PLATFORM: 'ollama',
    LLM_URL: 'http://ollama.test:11434',
    LLM_MODEL: 'llama3',
  },
}))

vi.mock('../../../logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}))

const mockFetch = vi.fn()
vi.stubGlobal('fetch', mockFetch)

describe('OllamaClient', () => {
  let client: OllamaClient

  beforeEach(() => {
    client = new OllamaClient()
    vi.clearAllMocks()
  })

  describe('generateSummary', () => {
    it('returns response text on success', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ response: 'Changelog: bug fixes' }),
      })

      const result = await client.generateSummary('Describe changes for nginx:latest')

      expect(result).toBe('Changelog: bug fixes')
      expect(mockFetch).toHaveBeenCalledWith(
        'http://ollama.test:11434/api/generate',
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('"stream":false') as string,
        })
      )
    })

    it('throws on non-ok response', async () => {
      mockFetch.mockResolvedValueOnce({ ok: false, status: 500 })

      await expect(client.generateSummary('prompt')).rejects.toThrow('Ollama generate failed: 500')
    })
  })

  describe('checkConnectivity', () => {
    it('returns connected when tags endpoint responds ok', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ models: [] }),
      })

      const status = await client.checkConnectivity()
      expect(status).toBe('connected')
    })

    it('returns error on non-ok response', async () => {
      mockFetch.mockResolvedValueOnce({ ok: false, status: 503 })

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
