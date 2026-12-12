import { LLMProviders, type CompletionParams, type CompletionFailureKind } from '../types'
import { anthropicPolicy } from './anthropic/anthropic-policy'
import { llamaCPPPolicy } from './llamacpp/llamacpp-policy'
import { openAIPolicy } from './openai/openai-policy'
import { openRouterPolicy } from './openrouter/openrouter-policy'
import { zaiPolicy } from './zai/zai-policy'

export interface ProviderRejection {
  code?: string | number
  type?: string
  details?: { error_code?: string }
  metadata?: { reason?: string }
}

export interface ProviderPolicy {
  supportsResponses?: boolean
  classifyRejection?(status: number, error: ProviderRejection): CompletionFailureKind | undefined
  prepareTools?(params: CompletionParams): void
  cleanOutput?(text: string, params: CompletionParams): string
}

// Keep policies independent of provider clients so normalization and recovery
// can run without initializing SDKs or resolving credentials.
const policies: Partial<Record<LLMProviders, ProviderPolicy>> = {
  [LLMProviders.Anthropic]: anthropicPolicy,
  [LLMProviders.LlamaCPP]: llamaCPPPolicy,
  [LLMProviders.OpenAI]: openAIPolicy,
  [LLMProviders.OpenRouter]: openRouterPolicy,
  [LLMProviders.ZAI]: zaiPolicy
}

/**
 * Returns the provider's exceptions to standard HTTP and Chat Completions behavior.
 */
export function getProviderPolicy(provider: LLMProviders): ProviderPolicy {
  return policies[provider] ?? {}
}
