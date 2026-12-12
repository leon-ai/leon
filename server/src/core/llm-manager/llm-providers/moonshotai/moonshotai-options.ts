import type { AISDKProviderOptionsContext } from '../ai-sdk-remote-llm-provider'

/**
 * Moonshot's supported models always reason, including short recovery calls.
 */
export function buildMoonshotOptions({
  completionParams, reasoningMode, catalogEntry
}: AISDKProviderOptionsContext): Record<string, unknown> {
  if (catalogEntry?.reasoning.length === 1) {
    return {}
  }

  const reasoningEffort = completionParams.disableThinking || reasoningMode === 'off' ||
    reasoningMode === 'guarded' || completionParams.reasoningEffort === 'none'
    ? 'low'
    : completionParams.reasoningEffort

  return reasoningEffort ? { moonshotai: { reasoningEffort } } : {}
}
