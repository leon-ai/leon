import type { AxiosResponse } from 'axios'

import { modelFailureMessage } from './model-messages'
import { classifySetupFailure } from './failure'
import type { FellowConnection } from '../llm-manager/fellows/fellow-discovery'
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
 * Keep inference diagnostics when available and handle wrapped transport errors.
 */
function classifyModelFailure(error: unknown): OnboardingFailure {
  const failure = classifyInferenceFailure(error)
  switch (failure) {
    case 'connection_refused':
      return 'connection'
    case 'authorization':
    case 'rate_limit':
    case 'timeout':
    case 'connection':
      return failure
    default:
      return classifySetupFailure(error, 'model')
  }
}

/**
 * Check the selected credentials without history, tools, saved credentials or retries.
 */
export async function checkModelKey(
  provider: LLMProviders,
  model: string,
  apiKey: string,
  signal?: AbortSignal,
  source?: FellowConnection
): Promise<{ reason: OnboardingFailure, message: string } | null> {
  const entry = getLLMModelCatalogEntry(provider, model)
  // Discovered connections can name a custom model on their own endpoint.
  // Only the server can supply a discovery result. Manual choices must be in the catalog.
  if (!model.trim() || (!entry && !source)) {
    return { reason: 'model_unavailable', message: 'I couldn’t find this model. Choose another model.' }
  }
  if (!apiKey.trim() || /[\r\n]/.test(apiKey)) {
    return { reason: 'authorization', message: 'I need a valid API key.' }
  }

  const timeout = AbortSignal.timeout(CHECK_TIMEOUT_MS)
  const cancellation = signal ? AbortSignal.any([signal, timeout]) : timeout
  const effort = entry && getLowestSupportedReasoningEffort(entry.reasoning)
  const baseURL = source?.baseURL
  let adapter: Awaited<ReturnType<typeof loadProvider>> | undefined
  let capacity: number | undefined

  try {
    adapter = await loadProvider({
      provider, model, label: entry?.label ?? model, isLocal: false, isEnabled: true, isResolved: true,
      accountCredentials: { api_key: apiKey.trim(), ...(baseURL ? { base_url: baseURL } : {}) }
    })
    cancellation.throwIfAborted()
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
      ? null : { reason: 'unexpected_reply', message: modelFailureMessage('unexpected_reply', 'key') }
  } catch (error) {
    const reason = timeout.aborted ? 'timeout' : classifyModelFailure(error)
    return { reason, message: modelFailureMessage(reason, 'key') }
  } finally {
    adapter?.dispose?.()
  }
}
