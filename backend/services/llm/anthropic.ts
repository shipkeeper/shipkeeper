import { env } from '../../config/env'
import { logger } from '../../logger'
import { errorRef } from '../../errors/catalog'
import type { LLMClient } from './types'
import type { ServiceStatus } from '../../../shared/types'

const ANTHROPIC_API_BASE = 'https://api.anthropic.com/v1'
const ANTHROPIC_VERSION = '2023-06-01'
const DEFAULT_MODEL = 'claude-haiku-4-5-20251001'
const TIMEOUT_MS = 30_000

interface AnthropicMessagesResponse {
  content: Array<{ type: string; text: string }>
}

export class AnthropicClient implements LLMClient {
  private readonly apiKey: string
  private readonly model: string

  constructor() {
    this.apiKey = env.LLM_API_KEY ?? ''
    this.model = env.LLM_MODEL ?? DEFAULT_MODEL
  }

  async generateSummary(prompt: string): Promise<string> {
    const signal = AbortSignal.timeout(TIMEOUT_MS)
    const response = await fetch(`${ANTHROPIC_API_BASE}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': this.apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
      },
      body: JSON.stringify({
        model: this.model,
        max_tokens: 1024,
        messages: [{ role: 'user', content: prompt }],
      }),
      signal,
    })

    if (!response.ok) {
      throw new Error(`Anthropic messages failed: ${response.status.toString()}`)
    }

    const data = (await response.json()) as AnthropicMessagesResponse
    const textBlock = data.content.find(b => b.type === 'text')
    return textBlock?.text ?? ''
  }

  // GET /v1/models : authentifié, non facturé (voir docs/dev/security-rules.md).
  async checkConnectivity(): Promise<ServiceStatus> {
    try {
      const signal = AbortSignal.timeout(5_000)
      const response = await fetch(`${ANTHROPIC_API_BASE}/models?limit=1`, {
        headers: {
          'x-api-key': this.apiKey,
          'anthropic-version': ANTHROPIC_VERSION,
        },
        signal,
      })
      if (!response.ok) return 'error'
      return 'connected'
    } catch (err: unknown) {
      logger.warn({ err: (err as Error).message }, `Anthropic connectivity check failed ${errorRef('E010')}`)
      return 'error'
    }
  }
}
