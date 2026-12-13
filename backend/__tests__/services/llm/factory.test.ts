import { describe, it, expect, vi, afterEach } from 'vitest'
import type { LLMClient } from '../../../services/llm/types'

// Drapeau V2 (shared/features.ts) : faux en production. Les tests de sélection de client le
// forcent à vrai pour continuer à couvrir le code conservé pour la V2.
const flag = vi.hoisted(() => ({ enabled: true }))
vi.mock('../../../../shared/features', () => ({
  get LLM_SUMMARIES_ENABLED() { return flag.enabled },
}))

vi.mock('../../../services/llm/ollama', () => ({
  OllamaClient: vi.fn().mockImplementation(function () { return { type: 'ollama' } }),
}))
vi.mock('../../../services/llm/openai', () => ({
  OpenAIClient: vi.fn().mockImplementation(function () { return { type: 'openai' } }),
}))
vi.mock('../../../services/llm/anthropic', () => ({
  AnthropicClient: vi.fn().mockImplementation(function () { return { type: 'anthropic' } }),
}))
vi.mock('../../../logger', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
}))

describe('getLLMClient', () => {
  it('returns null when LLM_PLATFORM is undefined', async () => {
    vi.doMock('../../../config/env', () => ({ env: {} }))
    const { getLLMClient } = await import('../../../services/llm/factory')
    const client = getLLMClient()
    expect(client).toBeNull()
  })

  it('returns OllamaClient for ollama platform', async () => {
    vi.doMock('../../../config/env', () => ({ env: { LLM_PLATFORM: 'ollama' } }))
    vi.resetModules()
    const { getLLMClient } = await import('../../../services/llm/factory')
    const client = getLLMClient()
    expect(client).toMatchObject({ type: 'ollama' })
  })

  it('returns OpenAIClient for openai platform', async () => {
    vi.doMock('../../../config/env', () => ({ env: { LLM_PLATFORM: 'openai' } }))
    vi.resetModules()
    const { getLLMClient } = await import('../../../services/llm/factory')
    const client = getLLMClient()
    expect(client).toMatchObject({ type: 'openai' })
  })

  it('returns AnthropicClient for anthropic platform', async () => {
    vi.doMock('../../../config/env', () => ({ env: { LLM_PLATFORM: 'anthropic' } }))
    vi.resetModules()
    const { getLLMClient } = await import('../../../services/llm/factory')
    const client = getLLMClient()
    expect(client).toMatchObject({ type: 'anthropic' })
  })
})

describe('generateChangelogSummary', () => {
  it('returns null when no LLM client configured', async () => {
    vi.doMock('../../../config/env', () => ({ env: {} }))
    vi.resetModules()
    const { generateChangelogSummary } = await import('../../../services/llm/factory')
    const result = await generateChangelogSummary('nginx:latest', null, null, 'en')
    expect(result).toBeNull()
  })

  it('returns truncated summary from LLM client', async () => {
    const mockClient: LLMClient = {
      generateSummary: vi.fn().mockResolvedValue('- Bug fixes\n- Perf'),
      checkConnectivity: vi.fn(),
    }
    vi.doMock('../../../config/env', () => ({ env: { LLM_PLATFORM: 'ollama' } }))
    vi.doMock('../../../services/llm/ollama', () => ({
      OllamaClient: vi.fn().mockImplementation(function () { return mockClient }),
    }))
    vi.resetModules()
    const { generateChangelogSummary } = await import('../../../services/llm/factory')
    const result = await generateChangelogSummary('nginx:latest', '1.24', '1.25', 'en')
    expect(result).toBe('- Bug fixes\n- Perf')
  })

  it('returns null and logs warning when LLM throws', async () => {
    const mockClient: LLMClient = {
      generateSummary: vi.fn().mockRejectedValue(new Error('LLM timeout')),
      checkConnectivity: vi.fn(),
    }
    vi.doMock('../../../config/env', () => ({ env: { LLM_PLATFORM: 'ollama' } }))
    vi.doMock('../../../services/llm/ollama', () => ({
      OllamaClient: vi.fn().mockImplementation(function () { return mockClient }),
    }))
    vi.resetModules()
    const { generateChangelogSummary } = await import('../../../services/llm/factory')
    const result = await generateChangelogSummary('nginx:latest', null, null, 'fr')
    expect(result).toBeNull()
  })

  it('truncates summary longer than 2000 chars', async () => {
    const longText = 'x'.repeat(3000)
    const mockClient: LLMClient = {
      generateSummary: vi.fn().mockResolvedValue(longText),
      checkConnectivity: vi.fn(),
    }
    vi.doMock('../../../config/env', () => ({ env: { LLM_PLATFORM: 'openai' } }))
    vi.doMock('../../../services/llm/openai', () => ({
      OpenAIClient: vi.fn().mockImplementation(function () { return mockClient }),
    }))
    vi.resetModules()
    const { generateChangelogSummary } = await import('../../../services/llm/factory')
    const result = await generateChangelogSummary('redis:latest', null, null, 'en')
    expect(result).toHaveLength(2000)
  })
})

describe('résumés LLM désactivés jusqu\'à la V2 (LLM_SUMMARIES_ENABLED = false)', () => {
  afterEach(() => { flag.enabled = true })

  it('variables LLM_* renseignées → aucun client, aucun résumé', async () => {
    flag.enabled = false
    vi.doMock('../../../config/env', () => ({ env: { LLM_PLATFORM: 'anthropic', LLM_API_KEY: 'sk-ant-test' } }))
    vi.resetModules()
    const { getLLMClient, generateChangelogSummary } = await import('../../../services/llm/factory')

    expect(getLLMClient()).toBeNull()
    expect(await generateChangelogSummary('nginx:latest', null, null, 'fr')).toBeNull()
  })

  it('valeur livrée : drapeau à false', async () => {
    const actual = await vi.importActual<typeof import('../../../../shared/features')>('../../../../shared/features')
    expect(actual.LLM_SUMMARIES_ENABLED).toBe(false)
  })
})
