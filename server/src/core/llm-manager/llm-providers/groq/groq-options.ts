import type { CompletionParams } from '../../types'
import type { AISDKProviderOptionsContext } from '../ai-sdk-remote-llm-provider'

/**
 * Groq Responses lacks seed and hidden reasoning controls. Use Chat for those calls.
 */
export function useGroqResponses(params: CompletionParams): boolean {
  return params.seed === undefined && !params.disableThinking &&
    params.reasoningMode !== 'off' && params.reasoningEffort !== 'none'
}

/**
 * Hide reasoning without inventing unsupported effort values for unknown models.
 */
export function buildGroqOptions({
  completionParams, reasoningMode, catalogEntry
}: AISDKProviderOptionsContext): Record<string, unknown> {
  if (catalogEntry?.reasoning.length === 1) {
    return {}
  }

  if (reasoningMode === 'off' || completionParams.disableThinking) {
    const efforts = catalogEntry?.reasoning
    return {
      groq: {
        ...(efforts?.includes('none')
          ? { reasoningEffort: 'none' }
          : efforts?.includes('low') ? { reasoningEffort: 'low' } : {}),
        reasoningFormat: 'hidden'
      }
    }
  }

  return {
    groq: {
      reasoningEffort: completionParams.reasoningEffort || (reasoningMode === 'guarded' ? 'low' : 'medium'),
      reasoningFormat: 'parsed'
    }
  }
}
