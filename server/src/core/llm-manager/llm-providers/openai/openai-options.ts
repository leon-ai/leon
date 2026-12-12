import { LLMDuties, LLMProviders, type LLMReasoningEffort } from '../../types'
import { canDisableLLMModelReasoning, resolveMinimalReasoningEffort } from '../../llm-model-catalog'
import { resolveOpenAINativeCompactionTriggerTokens } from '../../model-context-windows'
import type { AISDKProviderOptionsContext } from '../ai-sdk-remote-llm-provider'

/**
 * Respect the minimum effort of models with mandatory reasoning.
 */
function getReasoningEffort({
  model, completionParams, reasoningMode, catalogEntry
}: AISDKProviderOptionsContext): LLMReasoningEffort | undefined {
  if (!reasoningMode && !completionParams.disableThinking && !completionParams.reasoningEffort) {
    return undefined
  }

  const disabled = reasoningMode === 'off' || completionParams.disableThinking
  if ((disabled || completionParams.reasoningEffort === 'none') &&
    !canDisableLLMModelReasoning(LLMProviders.OpenAI, model)) {
    return 'low'
  }

  return resolveMinimalReasoningEffort(completionParams.reasoningEffort, catalogEntry?.reasoning)
    ?? (disabled ? 'none' : reasoningMode === 'guarded' ? 'low' : 'medium')
}

/**
 * Keep API and subscription compaction thresholds aligned with their context budgets.
 */
export function buildOpenAIOptions(context: AISDKProviderOptionsContext): Record<string, unknown> {
  if (context.catalogEntry?.reasoning.length === 1) {
    return {}
  }

  const { completionParams: params, model, reasoningMode, usesChatGPTSubscription } = context
  const compactThreshold = resolveOpenAINativeCompactionTriggerTokens(
    model, params.maxTokens, usesChatGPTSubscription
  )
  const effort = getReasoningEffort(context)
  const summary = reasoningMode ? reasoningMode !== 'off' : !effort

  return {
    openai: {
      // Configure storage before SDK serialization so encrypted reasoning is included.
      store: false,
      ...(params.dutyType === LLMDuties.ReAct && !params.disableContextCompaction &&
        compactThreshold !== undefined
        ? { contextManagement: [{ type: 'compaction', compactThreshold }] }
        : {}),
      ...(params.promptCacheKey ? { promptCacheKey: params.promptCacheKey } : {}),
      ...(params.promptCacheRetention ? { promptCacheRetention: params.promptCacheRetention } : {}),
      ...(params.textVerbosity ? { textVerbosity: params.textVerbosity } : {}),
      ...(params.serviceTier ? { serviceTier: params.serviceTier } : {}),
      ...(effort ? { reasoningEffort: effort } : {}),
      ...(summary && params.reasoningSummary ? { reasoningSummary: params.reasoningSummary } : {})
    }
  }
}
