import { getActiveConversationSessionId } from '@/core/session-manager/session-context'
import type { AISDKProviderOptionsContext } from '../ai-sdk-remote-llm-provider'

/**
 * Scope cache routing to one conversation and honor model-specific effort limits.
 */
export function buildCerebrasOptions({
  completionParams: params, reasoningMode, catalogEntry
}: AISDKProviderOptionsContext): Record<string, unknown> {
  const sessionId = params.promptCacheKey && getActiveConversationSessionId()
  const disabled = params.disableThinking || reasoningMode === 'off' || params.reasoningEffort === 'none'
  const defaultEffort = reasoningMode === null ? 'high' : reasoningMode === 'on' ? 'medium' : 'low'
  const reasoningEffort = disabled
    ? catalogEntry?.reasoning.includes('none') ? 'none' : 'low'
    : params.reasoningEffort || defaultEffort

  return {
    cerebras: {
      ...(catalogEntry?.reasoning.length === 1 ? {} : { reasoningEffort }),
      ...(sessionId ? { promptCacheKey: sessionId } : {})
    }
  }
}
