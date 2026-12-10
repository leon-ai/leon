import { LLMProviders } from '@/core/llm-manager/types'
import { InferenceAuthMode, type TurnInference } from '@/core/llm-manager/inference-metadata'
import type { ContextUsageMetrics } from '@/core/llm-manager/llm-usage/context-usage'
import { getLLMModelCatalogEntry } from '@/core/llm-manager/llm-model-catalog'

export const LOCAL_LLM_CONTEXT_WINDOW_TOKENS = 16_384
const UNKNOWN_REMOTE_CONTEXT_WINDOW_TOKENS = 128_000
const CONTEXT_COMPACTION_RATIO = 0.9
const OPENAI_MINIMUM_COMPACTION_THRESHOLD_TOKENS = 1_000

/**
 * Older Codex replies recorded the API catalog limit. Use the model and
 * connection saved with that request to distinguish it from an endpoint limit.
 */
export function projectHistoricalContextWindow<T extends Partial<ContextUsageMetrics>>(
  metrics: T, inference: TurnInference | undefined, target = metrics.contextTarget
): T {
  if (!inference || metrics.sessionContextTokens !== undefined || metrics.codexDefaultContextWindowTokens !== undefined) {
    return metrics
  }

  const requests = Array.isArray(inference) ? inference : [inference]
  const matches = target
    ? requests.filter(({ provider, model }) => provider === target.provider && model === target.model)
    : requests
  const first = matches[0]
  if (!first || first.provider !== LLMProviders.OpenAI || !matches.every(({ provider, model, authMode }) =>
    provider === first.provider && model === first.model && authMode === InferenceAuthMode.ChatGPTOAuth)) {
    return metrics
  }

  const model = getLLMModelCatalogEntry(LLMProviders.OpenAI, first.model)
  if (metrics.contextWindowTokens !== undefined && metrics.contextWindowTokens !== model?.contextWindowTokens) {
    return metrics
  }

  const projected = { ...metrics }
  delete projected.contextWindowTokens
  delete projected.contextUsagePercent
  if (model?.codexDefaultContextWindowTokens !== undefined) {
    projected.codexDefaultContextWindowTokens = model.codexDefaultContextWindowTokens
  }

  return projected
}

/**
 * Resolves a known endpoint capacity without fetching model metadata. Leon owns
 * llama.cpp's window; independently hosted servers need verified metadata.
 */
export function resolveModelContextWindowTokens(
  provider: LLMProviders | null,
  model: string
): number | undefined {
  if (provider === LLMProviders.LlamaCPP) {
    return LOCAL_LLM_CONTEXT_WINDOW_TOKENS
  }

  return getLLMModelCatalogEntry(provider, model)?.contextWindowTokens
}

/**
 * Returns whether Leon runs the provider through a local inference server.
 */
export function isLocalLLMProvider(provider: LLMProviders): boolean {
  return provider === LLMProviders.LlamaCPP || provider === LLMProviders.SGLang
}

/**
 * Keeps a conservative input budget when an endpoint has no capacity metadata.
 */
export function resolveAgentBudgetContextWindowTokens(
  provider: LLMProviders,
  contextWindowTokens?: number
): number {
  return contextWindowTokens ?? (isLocalLLMProvider(provider)
    ? LOCAL_LLM_CONTEXT_WINDOW_TOKENS
    : UNKNOWN_REMOTE_CONTEXT_WINDOW_TOKENS)
}

/**
 * Keeps room for the next turn and respects any separate endpoint input limit.
 */
export function resolveContextCompactionTriggerTokens(
  provider: LLMProviders,
  model: string,
  nativeContextWindowTokens?: number
): number {
  const entry = getLLMModelCatalogEntry(provider, model)
  const context = resolveAgentBudgetContextWindowTokens(
    provider, nativeContextWindowTokens ?? entry?.contextWindowTokens
  )

  return Math.min(
    Math.floor(context * CONTEXT_COMPACTION_RATIO),
    entry?.maxInputTokens ?? context
  )
}

/**
 * Follows Codex's 90% ceiling, respecting separate input and output limits.
 * Returns unknown when we cannot set a valid threshold for the endpoint.
 */
export function resolveOpenAINativeCompactionTriggerTokens(
  model: string,
  requestedOutputTokens = 0,
  usesChatGPTSubscription = false
): number | undefined {
  const entry = getLLMModelCatalogEntry(LLMProviders.OpenAI, model)
  const capacity = usesChatGPTSubscription
    ? entry?.codexDefaultContextWindowTokens
    : entry?.contextWindowTokens
  if (capacity === undefined) {
    return undefined
  }

  const threshold = Math.min(
    resolveContextCompactionTriggerTokens(LLMProviders.OpenAI, model, capacity),
    capacity - requestedOutputTokens
  )
  return threshold >= OPENAI_MINIMUM_COMPACTION_THRESHOLD_TOKENS
    ? threshold
    : undefined
}
