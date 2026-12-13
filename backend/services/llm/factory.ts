import { env } from '../../config/env'
import { logger } from '../../logger'
import { OllamaClient } from './ollama'
import { OpenAIClient } from './openai'
import { AnthropicClient } from './anthropic'
import type { LLMClient } from './types'
import { LLM_SUMMARIES_ENABLED } from '../../../shared/features'

export function getLLMClient(): LLMClient | null {
  // Désactivé jusqu'à la V2 : variables LLM_* ignorées (shared/features.ts).
  if (!LLM_SUMMARIES_ENABLED || !env.LLM_PLATFORM) return null
  switch (env.LLM_PLATFORM) {
    case 'ollama':
      return new OllamaClient()
    case 'openai':
      return new OpenAIClient()
    case 'anthropic':
      return new AnthropicClient()
  }
}

export async function generateChangelogSummary(
  imageName: string,
  tagBefore: string | null,
  tagAfter: string | null,
  language: string
): Promise<string | null> {
  const client = getLLMClient()
  if (!client) return null

  const lang = language === 'fr' ? 'français' : 'English'
  const versionPart =
    tagBefore !== null && tagAfter !== null ? ` from ${tagBefore} to ${tagAfter}` : ''
  const prompt =
    `Docker image "${imageName}" has been updated${versionPart}. ` +
    `Generate a concise changelog summary (2-3 bullet points, in ${lang}) ` +
    `based on typical changes for this image. Be factual and brief.`

  try {
    const result = await client.generateSummary(prompt)
    return result.slice(0, 2000)
  } catch (err: unknown) {
    logger.warn({ err: (err as Error).message, imageName }, 'LLM summary generation failed')
    return null
  }
}
