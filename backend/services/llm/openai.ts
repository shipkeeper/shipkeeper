import { env } from '../../config/env'
import { logger } from '../../logger'
import { errorRef } from '../../errors/catalog'
import type { LLMClient } from './types'
import type { ServiceStatus } from '../../../shared/types'

const OPENAI_API_BASE = 'https://api.openai.com/v1'
const DEFAULT_MODEL = 'gpt-4o-mini'
const TIMEOUT_MS = 30_000

interface OpenAIChatResponse {
  choices: Array<{ message: { content: string } }>
}

interface OpenAIModelsResponse {
  data: unknown[]
}

export class OpenAIClient implements LLMClient {
  private readonly apiKey: string
  private readonly model: string

  constructor() {
    this.apiKey = env.LLM_API_KEY ?? ''
    this.model = env.LLM_MODEL ?? DEFAULT_MODEL
  }

  async generateSummary(prompt: string): Promise<string> {
    const signal = AbortSignal.timeout(TIMEOUT_MS)
    const response = await fetch(`${OPENAI_API_BASE}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: this.model,
        messages: [{ role: 'user', content: prompt }],
      }),
      signal,
    })

    if (!response.ok) {
      throw new Error(`OpenAI chat failed: ${response.status.toString()}`)
    }

    const data = (await response.json()) as OpenAIChatResponse
    return data.choices[0]?.message.content ?? ''
  }

  async checkConnectivity(): Promise<ServiceStatus> {
    try {
      const signal = AbortSignal.timeout(5_000)
      const response = await fetch(`${OPENAI_API_BASE}/models`, {
        headers: { Authorization: `Bearer ${this.apiKey}` },
        signal,
      })
      if (!response.ok) return 'error'
      ;(await response.json()) as OpenAIModelsResponse
      return 'connected'
    } catch (err: unknown) {
      logger.warn({ err: (err as Error).message }, `OpenAI connectivity check failed ${errorRef('E010')}`)
      return 'error'
    }
  }
}
