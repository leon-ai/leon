import { expect, it } from 'vitest'

import { compareReports, makeReport, type Observation, type Samples } from '@@/scripts/mini-evals/report'
import { CASES, DIMENSIONS, miniSuite } from '@@/scripts/mini-evals/suite'
import { weeklyRemaining } from '@@/scripts/mini-evals/subscription'
import { isMiniReport, isMiniIndex } from '@/core/insights/mini-evaluation'
import { projectEvaluationHistory } from '@/core/insights/evaluation-view'

const metadata = {
  sha: 'a'.repeat(40), recordedAt: 1_800_000_000_000, committedAt: 1_799_999_000_000,
  model: 'fixture', speed: 'fast', reasoning: 'medium', environment: 'linux', version: '1.0.0',
  suiteRevision: 'b'.repeat(64)
}

function sample(input: number): Observation {
  return {
    metrics: {
      inputTokens: input, outputTokens: 8, cachedInputTokens: 50, uncachedInputTokens: input - 50,
      peakInputTokens: input, modelCalls: 1, failedCalls: 0, foregroundInputTokens: input,
      maintenanceInputTokens: 0, turnLatencyMs: 250
    },
    requests: 1, costUSD: null, passed: true, firstToolMs: null, toolCalls: 0, wallMs: 500,
    tiers: ['priority'], served: ['fixture']
  }
}

function batch(): Samples {
  return Object.fromEntries(CASES.map((scenario) => [scenario, [sample(100), sample(200), sample(600)]]))
}

it('resolves each distinct scenario from the same paired panel', async () => {
  const suite = await miniSuite()
  expect(new Set(suite.scenarios).size).toBe(CASES.length)
  expect(Object.values(DIMENSIONS).every((pair) => pair.length === 2)).toBe(true)
})

it('counts genuine failures and weights cache share by observed input across all attempts', () => {
  const previous = makeReport(metadata, batch())
  const observations = batch()
  observations[CASES[0]!]![0]!.passed = false
  const current = makeReport({ ...metadata, sha: 'c'.repeat(40) }, observations, previous)
  expect(current.baselineSha).toBe(previous.sha)
  expect(current.cases[0]!.baseline?.inputTokens).toBe(200)
  expect(current.cases[0]!.status).toBe('Failed')
  const comparison = compareReports(previous, current)
  expect(comparison.quality[0]).toMatchObject({ before: 3, after: 2 })
  expect(comparison.efficiency.before).toEqual(comparison.efficiency.after)
  expect(comparison.efficiency.before).toMatchObject({ matched: CASES.length * 3 - 1, input: CASES.length * 900 - 100 })
  expect(projectEvaluationHistory([current], {}).points).toHaveLength(0)
  const view = projectEvaluationHistory([current], { benchmark: 'mini', scenario: CASES[0] })
  expect(view.points[0]?.quality).toMatchObject({ passed: 2, samples: 3, costUSD: null, firstToolMs: null })
  expect(view.points[0]?.quality?.cachePercent).toBeCloseTo(100 / 6)
})

it('shows Mini Evals across suite revisions until a revision is selected', () => {
  const current = makeReport(metadata, batch())
  const previous = makeReport({
    ...metadata,
    sha: 'c'.repeat(40),
    suiteRevision: 'd'.repeat(64),
    committedAt: metadata.committedAt - 1_000
  }, batch())
  const history = [current, previous]

  const all = projectEvaluationHistory(history, { benchmark: 'mini' })
  const selected = projectEvaluationHistory(history, {
    benchmark: 'mini',
    suite: previous.suiteRevision
  })

  expect(all.points.map((point) => point.sha)).toEqual([previous.sha, current.sha])
  expect(selected.rows.map((row) => row.sha)).toEqual([previous.sha])
})

it('rejects incomplete panels, incompatible references and private report fields', () => {
  const report = makeReport(metadata, batch())
  const partial = batch()
  partial[CASES[0]!]!.pop()
  expect(() => makeReport(metadata, partial)).toThrow(/Incomplete/)
  expect(() => makeReport({ ...metadata, speed: 'standard' }, batch(), report)).toThrow(/settings/)
  expect(isMiniIndex({ schemaVersion: 1, runs: [report] })).toBe(false)
  expect(isMiniIndex({ schemaVersion: 1, runs: [{ ...report, source: 'maintainer' }] })).toBe(true)
  expect(isMiniReport({ ...report, prompt: 'synthetic' })).toBe(false)
  Object.assign(report.cases[0]!.observations[0]!, { diagnostic: 'synthetic' })
  expect(isMiniReport(report)).toBe(false)
})

it('requires one unexpired weekly window and available shorter windows', () => {
  const weekly = { windowDurationMins: 10_080, resetsAt: Date.now() / 1_000 + 600, usedPercent: 20 }
  const limits = { limitId: 'codex', primary: weekly }
  const info = { ordinaryUsageAllowed: true, rateLimits: limits }
  expect(weeklyRemaining(info)).toBe(80)
  expect(() => weeklyRemaining({ ...info, ordinaryUsageAllowed: false })).toThrow()
  expect(() => weeklyRemaining({ ...info, rateLimits: { ...limits, secondary: weekly } })).toThrow()
  expect(() => weeklyRemaining({ ...info, rateLimits: {
    ...limits, secondary: { ...weekly, usedPercent: 100, windowDurationMins: 300 }
  } })).toThrow()
})
