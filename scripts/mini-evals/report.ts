import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

import { summarizeEvaluationBatch } from '@/core/insights/evaluation-view'
import { isMiniReport, type MiniReport } from '@/core/insights/mini-evaluation'
import { QUICK_EVAL_SAMPLE_SIZE } from '@/core/insights/evaluation-report.js'
import type { runSample, Settings } from './sandbox'
import { CASES } from './suite'

export type Observation = NonNullable<Awaited<ReturnType<typeof runSample>>>
export type Samples = Record<string, Observation[]>
export type Metadata = Settings & {
  sha: string
  committedAt: number
  recordedAt: number
  suiteRevision: string
  version: string
  environment: string
}

/**
 * Reject a different release panel or inference profile before consuming quota.
 */
export function checkReference(baseline: MiniReport, settings: Settings, environment: string, revision: string): void {
  assert(baseline.suiteRevision === revision && baseline.model === 'openai/' + settings.model &&
    baseline.reasoning === settings.reasoning && baseline.speed === settings.speed &&
    baseline.environment === environment, 'Baseline settings differ')
  assert.deepEqual(baseline.cases.map((entry) => entry.scenario), CASES, 'Baseline tasks differ')
}

/**
 * Keep partial diagnostics and ad hoc subsets out of the comparison series.
 */
export function makeReport(meta: Metadata, samples: Samples, baseline?: MiniReport): MiniReport {
  const model = 'openai/' + meta.model
  const id = createHash('sha256').update(JSON.stringify(meta)).digest('hex')
  const all = Object.values(samples).flat()
  const tiers = [...new Set(all.flatMap((sample) => sample.tiers))].sort()
  const served = [...new Set(all.flatMap((sample) => sample.served))].sort()
  if (baseline) {
    checkReference(baseline, meta, meta.environment, meta.suiteRevision)
    assert.deepEqual(baseline.tiers, tiers, 'Returned service tiers differ')
    assert.deepEqual(baseline.served, served, 'Returned models differ')
  }
  const report = {
    ...meta, id, benchmark: 'mini', model, tiers, served,
    ...(baseline ? { baselineSha: baseline.sha } : {}),
    durationMs: all.reduce((sum, sample) => sum + sample.wallMs, 0),
    cases: CASES.map((scenario) => {
      const batch = samples[scenario]
      assert.equal(batch?.length, QUICK_EVAL_SAMPLE_SIZE, 'Incomplete observations for ' + scenario)
      const observations = batch!.map((sample) => sample.metrics)
      const { measured } = summarizeEvaluationBatch(observations)
      const reference = baseline?.cases.find((entry) => entry.scenario === scenario)
      const failed = batch!.some((sample) => !sample.passed)
      const warning = batch!.some((sample) => sample.metrics.failedCalls > 0)
      return {
        scenario, samples: batch!.length, status: failed ? 'Failed' : warning ? 'Warning' : 'Passed',
        measured, baseline: reference?.status === 'Failed' ? null : reference?.measured ?? null, observations,
        details: batch!.map(({ passed, wallMs, firstToolMs, toolCalls, costUSD }) =>
          ({ passed, wallMs, firstToolMs, toolCalls, costUSD }))
      }
    })
  }
  assert(isMiniReport(report), 'Unexpected Mini Evals report fields')
  return report
}

interface Comparison {
  baseline: string
  candidate: string
  quality: { scenario: string, attempts: number, before: number, after: number }[]
  efficiency: Record<'before' | 'after', Record<string, number | null>>
}

/**
 * Count every outcome. Compare work only where both builds completed the same
 * scenario and repetition, so a failed task cannot produce a speedup.
 */
export function compareReports(before: MiniReport, after: MiniReport): Comparison {
  assert.equal(before.sha, after.baselineSha)
  const paired = (report: MiniReport, other: MiniReport): Record<string, number | null> => {
    const rows = report.cases.flatMap((entry, index) => entry.details.flatMap((detail, round) =>
      detail.passed && other.cases[index]!.details[round]!.passed
        ? [{ ...detail, ...entry.observations[round]! }] : []))
    const sum = (key: 'wallMs' | 'turnLatencyMs' | 'modelCalls' | 'toolCalls' | 'inputTokens' |
      'uncachedInputTokens' | 'cachedInputTokens' | 'outputTokens'): number =>
      rows.reduce((total, row) => total + row[key], 0)
    return {
      matched: rows.length, turnMs: sum('turnLatencyMs'), wallMs: sum('wallMs'),
      modelCalls: sum('modelCalls'), toolCalls: sum('toolCalls'), input: sum('inputTokens'),
      uncached: sum('uncachedInputTokens'), output: sum('outputTokens'),
      cachePercent: sum('inputTokens') ? sum('cachedInputTokens') * 100 / sum('inputTokens') : null,
      estimatedUSD: rows.length && rows.every((row) => row.costUSD !== null)
        ? rows.reduce((total, row) => total + row.costUSD!, 0) : null
    }
  }
  const passes = (entry: MiniReport['cases'][number]): number => entry.details.filter((row) => row.passed).length
  const quality = before.cases.map((entry, index) => ({
    scenario: entry.scenario, attempts: entry.samples, before: passes(entry), after: passes(after.cases[index]!)
  }))
  return {
    baseline: before.id, candidate: after.id, quality,
    efficiency: { before: paired(before, after), after: paired(after, before) }
  }
}
