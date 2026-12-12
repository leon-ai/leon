import type { AISDKProviderOptionsContext } from '../ai-sdk-remote-llm-provider'

/**
 * Messages-compatible gateways support a subset of Claude's reasoning controls.
 */
export function buildMessagesOptions({
  completionParams, reasoningMode
}: AISDKProviderOptionsContext): Record<string, unknown> {
  const disabled = completionParams.disableThinking || reasoningMode === 'off' || reasoningMode === 'guarded'
  const effort = completionParams.reasoningEffort

  return {
    anthropic: {
      thinking: { type: disabled ? 'disabled' : 'adaptive' },
      ...(!disabled && (effort === 'low' || effort === 'medium' || effort === 'high' || effort === 'max')
        ? { effort } : {})
    }
  }
}
