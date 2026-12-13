import { env } from '../../config/env'
import { logger } from '../../logger'
import { errorRef } from '../../errors/catalog'
import type { LLMClient } from './types'
import type { ServiceStatus } from '../../../shared/types'

const DEFAULT_MODEL = 'llama3'
const TIMEOUT_MS = 30_000

interface OllamaGenerateResponse {
  response: string
}

interface OllamaTagsResponse {
  models: unknown[]
}

export class OllamaClient implements LLMClient {
  private readonly url: string
  private readonly model: string

  constructor() {
    this.url = env.LLM_URL ?? 'http://localhost:11434'
    this.model = env.LLM_MODEL ?? DEFAULT_MODEL
  }

  async generateSummary(prompt: string): Promise<string> {
    const signal = AbortSignal.timeout(TIMEOUT_MS)
    const response = await fetch(`${this.url}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: this.model, prompt, stream: false }),
      signal,
    })

    if (!response.ok) {
      throw new Error(`Ollama generate failed: ${response.status.toString()}`)
    }

    const data = (await response.json()) as OllamaGenerateResponse
    return data.response
  }

  async checkConnectivity(): Promise<ServiceStatus> {
    try {
      const signal = AbortSignal.timeout(5_000)
      const response = await fetch(`${this.url}/api/tags`, { signal })
      if (!response.ok) return 'error'
      ;(await response.json()) as OllamaTagsResponse
      return 'connected'
    } catch (err: unknown) {
      logger.warn({ err: (err as Error).message }, `Ollama connectivity check failed ${errorRef('E010')}`)
      return 'error'
    }
  }
}
