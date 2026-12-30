import assert from 'node:assert/strict'

import { TurnStage } from '@/core/turn-lifecycle/observability/timing-contract'
import type { InferenceUsageRecord } from '@/core/llm-manager/llm-usage/usage-ledger'
import type { EvaluationMetrics as Metrics } from '@/core/insights/insights-contract'

/**
 * Measures every recorded request, including maintenance and failed attempts.
 * A missing cache counter must never appear as a measured miss.
 */
export function summarizeEvaluationUsage(
  provider: string,
  model: string,
  rows: InferenceUsageRecord[],
  turnLatencyMs: number
): Metrics {
  assert(rows.length > 0, 'No provider usage was recorded')
  let inputTokens = 0
  let cachedInputTokens = 0
  let outputTokens = 0
  let peakInputTokens = 0
  let failedCalls = 0
  let maintenanceInputTokens = 0

  for (const row of rows) {
    assert.equal(row.provider, provider, 'Unexpected provider')
    assert.equal(row.model, model, 'Unexpected model')
    const { inputTokens: input, cachedInputTokens: cached, outputTokens: output } = row.usage
    if (row.outcome === 'completed') {
      assert(Number.isSafeInteger(input) && input! > 0, 'Missing provider input usage')
      assert(Number.isSafeInteger(cached) && cached! >= 0 && cached! <= input!, 'Missing or invalid cache usage')
      assert(Number.isSafeInteger(output) && output! >= 0, 'Missing provider output usage')
    } else {
      failedCalls += 1
    }

    inputTokens += input ?? 0
    cachedInputTokens += cached ?? 0
    outputTokens += output ?? 0
    peakInputTokens = Math.max(peakInputTokens, input ?? 0)
    if (row.stage === TurnStage.PreTurn || row.stage === TurnStage.PostTurn) {
      maintenanceInputTokens += input ?? 0
    }
  }

  return {
    inputTokens, cachedInputTokens, uncachedInputTokens: inputTokens - cachedInputTokens,
    outputTokens, peakInputTokens, modelCalls: rows.length, failedCalls,
    foregroundInputTokens: inputTokens - maintenanceInputTokens, maintenanceInputTokens,
    turnLatencyMs
  }
}
