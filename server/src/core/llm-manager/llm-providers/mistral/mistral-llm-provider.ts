import { getRequiredLLMProviderAccountConfig } from '@/core/llm-manager/llm-provider-account-configs'
import {
  getLowestSupportedReasoningEffort,
  resolveMinimalReasoningEffort
} from '@/core/llm-manager/llm-model-catalog'
import AISDKRemoteLLMProvider, {
  type AISDKProviderOptionsContext
} from '@/core/llm-manager/llm-providers/ai-sdk-remote-llm-provider'
import type { ResolvedLLMTarget } from '@/core/llm-manager/llm-routing'
import { LLMProviders } from '@/core/llm-manager/types'
import { getActiveConversationSessionId } from '@/core/session-manager/session-context'

const PROVIDER_CONFIG = getRequiredLLMProviderAccountConfig(LLMProviders.Mistral)

/**
 * Keeps reasoning within supported levels and scopes prompt cache affinity to
 * the conversation whose messages share a prefix.
 */
function buildMistralOptions({
  catalogEntry, completionParams: params, reasoningMode
}: AISDKProviderOptionsContext): Record<string, unknown> {
  const levels = catalogEntry?.reasoning
  const requested = resolveMinimalReasoningEffort(params.reasoningEffort, levels)
  const useLowestEffort = params.disableThinking || reasoningMode === 'off' ||
    reasoningMode === 'guarded' || requested === 'none'
  const effort = useLowestEffort
    ? getLowestSupportedReasoningEffort(levels)
    : requested && levels?.includes(requested) ? requested : undefined
  const sessionId = params.promptCacheKey && getActiveConversationSessionId()

  if (!effort && !sessionId) {
    return {}
  }

  return {
    mistral: {
      ...(effort ? { reasoningEffort: effort } : {}),
      ...(sessionId ? { promptCacheKey: sessionId } : {})
    }
  }
}

/**
 * Connects the resolved model and credentials to Mistral's Chat Completions API.
 */
export default class MistralLLMProvider extends AISDKRemoteLLMProvider {
  constructor(target: ResolvedLLMTarget) {
    super({
      credentials: target.accountCredentials,
      name: `${PROVIDER_CONFIG.label} LLM Provider`,
      providerName: PROVIDER_CONFIG.value,
      apiKeyEnv: PROVIDER_CONFIG.apiKeyEnv,
      model: target.model,
      baseURL: AISDKRemoteLLMProvider.resolveBaseURL(
        PROVIDER_CONFIG,
        target.accountCredentials
      ),
      flavor: 'mistral',
      buildProviderOptions: buildMistralOptions
    })
  }
}
