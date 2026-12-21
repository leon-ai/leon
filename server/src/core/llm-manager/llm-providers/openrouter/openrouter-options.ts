import { getActiveConversationSessionId } from '@/core/session-manager/session-context'
import { LLMProviders } from '../../types'
import {
  canDisableLLMModelReasoning,
  DeferredToolLoading,
  getLLMModelCatalogEntry,
  getLowestSupportedReasoningEffort,
  resolveMinimalReasoningEffort
} from '../../llm-model-catalog'
import type { AISDKProviderOptionsContext } from '../ai-sdk-remote-llm-provider'

const ANTHROPIC_PREFIX = 'anthropic/'

/**
 * OpenRouter passes tool references through its Claude Messages route.
 */
export function getOpenRouterToolLoading(model: string): DeferredToolLoading | undefined {
  if (!model.startsWith(ANTHROPIC_PREFIX)) {
    return undefined
  }

  const nativeModel = model.slice(ANTHROPIC_PREFIX.length).replaceAll('.', '-')
  return getLLMModelCatalogEntry(LLMProviders.Anthropic, nativeModel)?.deferredToolLoading
    ? DeferredToolLoading.ToolReferences : undefined
}

/**
 * Keep a conversation on a consistent route for prompt caching. Fast mode
 * asks the gateway to favor throughput on both Chat and Messages requests.
 */
export function openRouterRouting(serviceTier?: string): Record<string, unknown> {
  const sessionId = getActiveConversationSessionId()

  return {
    ...(sessionId ? { session_id: sessionId } : {}),
    ...(serviceTier === 'priority' ? { provider: { sort: 'throughput' } } : {})
  }
}

/**
 * Translate effort and token budgets according to the routed model's controls.
 */
function getReasoning({
  completionParams: params, reasoningMode, catalogEntry, model
}: AISDKProviderOptionsContext): Record<string, unknown> | undefined {
  if (catalogEntry?.reasoning.length === 1 ||
    (!reasoningMode && !params.disableThinking && !params.reasoningEffort)) {
    return undefined
  }

  const enabled = !params.disableThinking && reasoningMode !== 'off' && params.reasoningEffort !== 'none'
  const tokens = params.thoughtTokensBudget
  const budget = typeof tokens === 'number' && Number.isFinite(tokens)
    ? Math.max(0, Math.floor(tokens))
    : undefined
  const effort = resolveMinimalReasoningEffort(params.reasoningEffort, catalogEntry?.reasoning)

  if (catalogEntry?.reasoning.includes('on')) {
    return {
      enabled,
      ...(!enabled ? { exclude: true } : {}),
      ...(enabled && budget !== undefined ? { max_tokens: budget } : {})
    }
  }

  const minimumEffort = getLowestSupportedReasoningEffort(catalogEntry?.reasoning) ?? 'low'

  if (!enabled) {
    return canDisableLLMModelReasoning(LLMProviders.OpenRouter, model)
      ? { enabled: false, effort: 'none', exclude: true }
      : { effort: minimumEffort }
  }
  if (reasoningMode === 'guarded') {
    return { effort: effort || minimumEffort }
  }
  if (params.reasoningUseDefaultEffort) {
    return { enabled: true }
  }
  if (budget !== undefined) {
    return { max_tokens: budget }
  }

  return effort ? { effort } : { enabled: true }
}

/**
 * Keep explicit text-only requests intact when the SDK omits an empty tool list.
 */
export function buildOpenRouterOptions(context: AISDKProviderOptionsContext): Record<string, unknown> {
  const { completionParams: params, textOnly } = context
  const reasoning = getReasoning(context)
  const openrouter = {
    ...openRouterRouting(params.serviceTier),
    ...(reasoning ? { reasoning } : {}),
    ...(textOnly ? { tool_choice: 'none' } : {}),
    ...(params.promptCacheKey ? { cacheControl: { type: 'ephemeral' } } : {})
  }

  return Object.keys(openrouter).length ? { openrouter } : {}
}
