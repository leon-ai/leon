import type { AxiosResponse } from 'axios'

import { classifySetupFailure } from './failure'
import { loadProvider } from '../llm-manager/load-provider'
import { LLMDuties, LLMProviders } from '../llm-manager/types'
import {
  getLLMModelCatalogEntry, getLowestSupportedReasoningEffort
} from '../llm-manager/llm-model-catalog'
import { normalizeCompletionResultForOpenAICompatibleProvider } from '../llm-manager/llm-provider/llm-provider-response'
import type { OnboardingFailure } from '../telemetry/onboarding-reasons'
import { classifyInferenceFailure } from '../turn-lifecycle/observability/failure'

// A first agent turn needs room for the initial instructions and tool schemas.
const MIN_AGENT_TOKENS_PER_MINUTE = 12_000
const CHECK_TIMEOUT_MS = 12_000
const CHECK_TOKEN_LIMIT = 64
const EXPECTED_REPLY = 'pong'

/**
 * Check the selected credentials without history, tools, saved credentials or retries.
 */
export async function checkModelKey(
  provider: LLMProviders,
  model: string,
  apiKey: string,
  signal?: AbortSignal,
  baseURL?: string
): Promise<{ reason: OnboardingFailure, message: string } | null> {
  const entry = getLLMModelCatalogEntry(provider, model)
  if (!entry) {
    return { reason: 'model_unavailable', message: 'I couldn’t find this model. Choose another model.' }
  }
  if (!apiKey.trim() || /[\r\n]/.test(apiKey)) {
    return { reason: 'authorization', message: 'I need a valid API key.' }
  }

  const timeout = AbortSignal.timeout(CHECK_TIMEOUT_MS)
  const cancellation = signal ? AbortSignal.any([signal, timeout]) : timeout
  const effort = getLowestSupportedReasoningEffort(entry.reasoning)
  const adapter = await loadProvider({
    provider, model, label: entry.label, isLocal: false, isEnabled: true, isResolved: true,
    accountCredentials: { api_key: apiKey.trim(), ...(baseURL ? { base_url: baseURL } : {}) }
  })

  let capacity: number | undefined

  try {
    const response = await adapter.runChatCompletion(`Ping. Reply only with "${EXPECTED_REPLY}".`, {
      dutyType: LLMDuties.Inference, systemPrompt: '', maxTokens: CHECK_TOKEN_LIMIT,
      onStreamEvent(event) {
        if (event.type === 'response-headers') {
          capacity = event.tokensPerMinute
        }
      },
      maxRetries: 0, signal: cancellation, shouldStream: false,
      ...(effort ? { reasoningEffort: effort } : {}),
      ...(effort === 'none' ? { disableThinking: true, reasoningMode: 'off' } : {})
    })
    cancellation.throwIfAborted()

    if (provider === LLMProviders.Groq) {
      if (capacity === undefined) {
        return {
          reason: 'unexpected_reply',
          message: 'I couldn’t verify the token limit for this Groq key. Try another key or provider.'
        }
      }
      if (capacity < MIN_AGENT_TOKENS_PER_MINUTE) {
        return {
          reason: 'rate_limit',
          message: 'I need more tokens per minute than this key allows. Use a paid Groq plan or choose another provider.'
        }
      }
    }

    const { rawResult } = normalizeCompletionResultForOpenAICompatibleProvider(response as AxiosResponse)
    return rawResult.trim().toLowerCase().replace(/[.!]$/, '') === EXPECTED_REPLY
      ? null : { reason: 'unexpected_reply', message: 'I didn’t get the expected reply. Try again or choose another model.' }
  } catch (error) {
    // Provider exceptions may include the entire request. Only return fixed messages.
    const status = (error as { statusCode?: number } | null)?.statusCode
    if (status === 402) {
      return { reason: 'insufficient_credits', message: 'I need available credits on this account. Check your balance or choose another connection.' }
    }
    if (status === 404) {
      return { reason: 'model_unavailable', message: 'I couldn’t reach this model. Check model access or choose another model.' }
    }
    const failure = timeout.aborted ? 'timeout' : classifyInferenceFailure(error)
    switch (failure) {
      case 'authorization':
        return { reason: 'authorization', message: 'I couldn’t access this model. Check your API key and model permissions.' }
      case 'rate_limit':
        return { reason: 'rate_limit', message: 'I hit a usage limit. Check your quota or try again later.' }
      case 'timeout':
        return { reason: 'timeout', message: 'I waited too long for the model to reply. Please try again.' }
      default:
        return {
          reason: failure === 'connection_refused' || failure === 'connection' ? 'connection' : classifySetupFailure(error),
          message: 'I couldn’t reach the model. Check your connection and try again.'
        }
    }
  } finally {
    adapter.dispose?.()
  }
}
