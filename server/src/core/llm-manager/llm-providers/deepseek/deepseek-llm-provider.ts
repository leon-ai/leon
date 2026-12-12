import { LLMProviders } from '@/core/llm-manager/types'
import { getRequiredLLMProviderAccountConfig } from '@/core/llm-manager/llm-provider-account-configs'
import AISDKRemoteLLMProvider from '@/core/llm-manager/llm-providers/ai-sdk-remote-llm-provider'
import type { ResolvedLLMTarget } from '@/core/llm-manager/llm-routing'
import type { CompletionParams, LLMReasoningMode } from '@/core/llm-manager/types'

const PROVIDER_CONFIG = getRequiredLLMProviderAccountConfig(LLMProviders.DeepSeek)
const DEEPSEEK_MESSAGES_BASE_URL = 'https://api.deepseek.com/anthropic/v1'

/**
 * DeepSeek enables thinking by default; explicit off and guarded calls keep
 * short workflow completions from consuming a reasoning budget. Forced tool
 * selection requires non-thinking mode, including agent recovery requests.
 */
function isThinkingDisabled(
  params: CompletionParams,
  mode: LLMReasoningMode | null = params.reasoningMode || null
): boolean {
  return params.disableThinking === true || params.reasoningEffort === 'none' ||
    mode === 'off' || mode === 'guarded' || params.toolChoice === 'required' ||
    typeof params.toolChoice === 'object'
}

/**
 * Uses the native SDK, retaining Responses for schema-constrained completions.
 * @see https://api-docs.deepseek.com/guides/responses_api/
 */
export default class DeepSeekLLMProvider extends AISDKRemoteLLMProvider {
  constructor(target: ResolvedLLMTarget) {
    const baseURL = AISDKRemoteLLMProvider.resolveBaseURL(PROVIDER_CONFIG, target.accountCredentials)

    super({
      credentials: target.accountCredentials,
      name: `${PROVIDER_CONFIG.label} LLM Provider`,
      providerName: PROVIDER_CONFIG.value,
      apiKeyEnv: PROVIDER_CONFIG.apiKeyEnv,
      model: target.model,
      baseURL,
      ...(baseURL.replace(/\/$/, '') === PROVIDER_CONFIG.baseURL
        ? { messagesBaseURL: DEEPSEEK_MESSAGES_BASE_URL } : {}),
      flavor: 'deepseek',
      // The native Chat endpoint downgrades JSON schemas. Responses preserves them.
      useResponses: (params) => Boolean(params.data),
      supportsToolResultFiles: true,
      shouldOmitTemperature: (params) => !isThinkingDisabled(params),
      buildProviderOptions: ({ completionParams, reasoningMode }) => {
        const disabled = isThinkingDisabled(completionParams, reasoningMode)
        return {
          deepseek: {
            ...(completionParams.data
              ? { reasoningEffort: disabled ? 'none' : completionParams.reasoningEffort || 'high' }
              : {
                  thinking: { type: disabled ? 'disabled' : 'enabled' },
                  ...(!disabled
                    ? { reasoningEffort: completionParams.reasoningEffort || 'high' }
                    : {})
                })
          }
        }
      }
    })
  }
}
