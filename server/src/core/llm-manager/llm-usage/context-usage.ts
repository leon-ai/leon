export interface ContextTokenBreakdown {
  transcript: number
  system: number
  tools: number
  images: number
  compaction: number
}

/**
 * Prompt occupancy for one model request, independent of cumulative turn usage.
 * Missing capacity means the endpoint's context limit is unknown.
 */
export interface ContextUsageMetrics {
  // Post-turn snapshots are optional on live requests and historical records.
  sessionContextTokens?: number
  codexDefaultContextWindowTokens?: number
  contextUsedTokens: number
  contextWindowTokens?: number
  contextUsagePercent?: number
  contextUsageEstimated: boolean
  contextTokenBreakdown?: ContextTokenBreakdown
  contextTarget?: { provider: string, model: string }
}

function isTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

export interface TurnContextTokens {
  retained?: number
  atAnswer?: number
}

/**
 * Reads comparable session estimates from optional saved metrics. Earlier answers
 * may only have the input to the answer request and the size of the reply.
 */
export function readTurnContextTokens(metrics: {
  sessionContextTokens?: number
  contextUsedTokens?: number
  finalAnswerOutputTokens?: number
  finalAnswerInputTokens?: number
  inputTokens?: number
  completionCount?: number
}): TurnContextTokens {
  const tokens: TurnContextTokens = {}
  let input = metrics.contextUsedTokens

  // The final-answer count can include all requests when the provider omits
  // usage. A distinct final count or a single completion identifies one request.
  if (!isTokenCount(input)) {
    if (metrics.completionCount === 1) {
      input = isTokenCount(metrics.finalAnswerInputTokens) ? metrics.finalAnswerInputTokens : metrics.inputTokens
    } else if (
      isTokenCount(metrics.finalAnswerInputTokens) && isTokenCount(metrics.inputTokens) &&
      metrics.finalAnswerInputTokens < metrics.inputTokens
    ) {
      input = metrics.finalAnswerInputTokens
    }
  }

  if (isTokenCount(metrics.sessionContextTokens)) {
    tokens.retained = metrics.sessionContextTokens
  }
  if (isTokenCount(input) && isTokenCount(metrics.finalAnswerOutputTokens)) {
    tokens.atAnswer = input + metrics.finalAnswerOutputTokens
  }
  return tokens
}

/**
 * Expresses one request's input as a share of a known or estimated window.
 */
export function requestContextPercent(inputTokens: number, windowTokens: number): number {
  return Number(((inputTokens / windowTokens) * 100).toFixed(2))
}

/**
 * Uses provider input totals, including cached tokens, when available. Estimates
 * describe the prepared prompt until the request reports its actual usage.
 */
export function captureContextUsage(params: {
  usedInputTokens?: number | undefined
  estimatedInputTokens: number
  contextWindowTokens?: number | undefined
  contextTokenBreakdown?: ContextTokenBreakdown | undefined
  contextTarget?: ContextUsageMetrics['contextTarget']
}): ContextUsageMetrics {
  const contextUsageEstimated = !isTokenCount(params.usedInputTokens)
  const contextUsedTokens = contextUsageEstimated
    ? params.estimatedInputTokens
    : params.usedInputTokens as number
  const contextWindowTokens = params.contextWindowTokens

  return {
    contextUsedTokens,
    contextUsageEstimated,
    ...(params.contextTarget ? { contextTarget: params.contextTarget } : {}),
    ...(params.contextTokenBreakdown ? { contextTokenBreakdown: params.contextTokenBreakdown } : {}),
    ...(isTokenCount(contextWindowTokens) && contextWindowTokens > 0
      ? {
          contextWindowTokens,
          contextUsagePercent: requestContextPercent(contextUsedTokens, contextWindowTokens)
        }
      : {})
  }
}

/**
 * Preserves context snapshots across answer delivery and history without
 * interpreting absent or malformed metrics as an empty context window.
 */
export function readContextUsage(value: unknown): ContextUsageMetrics | undefined {
  if (!value || typeof value !== 'object') {
    return undefined
  }

  const record = value as Record<string, unknown>

  if (
    !isTokenCount(record['contextUsedTokens']) ||
    typeof record['contextUsageEstimated'] !== 'boolean'
  ) {
    return undefined
  }

  const target = record['contextTarget'] as Partial<NonNullable<ContextUsageMetrics['contextTarget']>> | undefined
  const contextTarget = typeof target?.provider === 'string' && typeof target.model === 'string'
    ? { provider: target.provider, model: target.model } : undefined
  const breakdown = record['contextTokenBreakdown'] as Partial<ContextTokenBreakdown> | undefined
  const contextTokenBreakdown = breakdown &&
    isTokenCount(breakdown.transcript) && isTokenCount(breakdown.system) &&
    isTokenCount(breakdown.tools) && isTokenCount(breakdown.images) && isTokenCount(breakdown.compaction)
    ? {
        transcript: breakdown.transcript, system: breakdown.system,
        tools: breakdown.tools, images: breakdown.images, compaction: breakdown.compaction
      } : undefined

  const request = captureContextUsage({
    contextTarget,
    contextTokenBreakdown,
    usedInputTokens: record['contextUsageEstimated']
      ? undefined
      : record['contextUsedTokens'],
    estimatedInputTokens: record['contextUsedTokens'],
    contextWindowTokens: isTokenCount(record['contextWindowTokens'])
      ? record['contextWindowTokens']
      : undefined
  })

  return {
    ...request,
    ...(isTokenCount(record['sessionContextTokens']) ? { sessionContextTokens: record['sessionContextTokens'] } : {}),
    ...(isTokenCount(record['codexDefaultContextWindowTokens'])
      ? { codexDefaultContextWindowTokens: record['codexDefaultContextWindowTokens'] }
      : {})
  }
}
