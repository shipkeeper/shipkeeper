import type { ServiceStatus } from '../../../shared/types'

export interface LLMClient {
  generateSummary(prompt: string): Promise<string>
  checkConnectivity(): Promise<ServiceStatus>
}
