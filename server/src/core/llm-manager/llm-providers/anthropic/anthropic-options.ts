import { getLowestSupportedReasoningEffort } from '../../llm-model-catalog'
import type { AISDKProviderOptionsContext } from '../ai-sdk-remote-llm-provider'

/**
 * Messages-compatible gateways support a subset of Claude's reasoning controls.
 */
export function buildMessagesOptions({
  catalogEntry, completionParams, reasoningMode
}: AISDKProviderOptionsContext): Record<string, unknown> {
  const requestedOff = completionParams.disableThinking || reasoningMode === 'off' ||
    reasoningMode === 'guarded' || completionParams.reasoningEffort === 'none'
  // A Messages gateway can still reject disabled thinking on the underlying model.
  const minimumEffort = catalogEntry?.reasoning.includes('none') === false
    ? getLowestSupportedReasoningEffort(catalogEntry.reasoning)
    : undefined
  const disabled = requestedOff && !minimumEffort
  const effort = requestedOff ? minimumEffort : completionParams.reasoningEffort

  return {
    anthropic: {
      thinking: { type: disabled ? 'disabled' : 'adaptive' },
      ...(!disabled && (effort === 'low' || effort === 'medium' || effort === 'high' || effort === 'max' ||
          (effort === 'xhigh' && catalogEntry?.reasoning.includes(effort)))
        ? { effort } : {})
    }
  }
}
