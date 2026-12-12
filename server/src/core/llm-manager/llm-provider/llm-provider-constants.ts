import { LLMProviders } from '@/core/llm-manager/types'

export const LOCAL_SERVER_PROVIDERS = new Set<LLMProviders>([
  LLMProviders.LlamaCPP,
  LLMProviders.SGLang
])

export const SHOULD_RETRY_HEADER = 'x-should-retry'
export const RETRY_AFTER_HEADER = 'retry-after'
export const RETRY_AFTER_MS_HEADER = 'retry-after-ms'
export const MAX_PROVIDER_ERROR_BODY_BYTES = 16 * 1_024

export const STREAM_IDLE_TIMEOUT_ERROR_NAME = 'LLMStreamIdleTimeout'
export const REQUEST_ACCEPTANCE_TIMEOUT_ERROR_NAME = 'LLMRequestAcceptanceTimeout'
