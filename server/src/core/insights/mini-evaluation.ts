import { Type, type Static } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'

import { metrics, evaluationStatus, suiteRevision, timestamp } from './evaluation-index-schema'
import { QUICK_EVAL_SAMPLE_SIZE, QUICK_EVAL_SCHEMA } from './evaluation-report.js'

const closed = { additionalProperties: false }
const count = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })
const optionalMeasurement = Type.Union([Type.Number({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }), Type.Null()])
const commit = Type.String({ pattern: '^[a-f0-9]{40}$' })
const name = Type.String({ pattern: '^[a-zA-Z0-9._-]{1,100}$' })
const measurement = Type.Object(metrics.properties, closed)
const batch = { minItems: QUICK_EVAL_SAMPLE_SIZE, maxItems: QUICK_EVAL_SAMPLE_SIZE }
const miniReport = Type.Object({
  id: suiteRevision, sha: commit, recordedAt: timestamp, committedAt: timestamp,
  benchmark: Type.Literal('mini'), source: Type.Optional(Type.Literal('maintainer')),
  model: Type.String({ pattern: '^openai/[a-zA-Z0-9._-]{1,100}$' }),
  reasoning: name, speed: Type.Union([Type.Literal('fast'), Type.Literal('standard')]),
  tiers: Type.Array(name), served: Type.Array(name), environment: name,
  suiteRevision, version: name, durationMs: count, baselineSha: Type.Optional(commit),
  cases: Type.Array(Type.Object({
    scenario: name, status: evaluationStatus, samples: Type.Literal(QUICK_EVAL_SAMPLE_SIZE),
    baseline: Type.Union([measurement, Type.Null()]), measured: measurement,
    observations: Type.Array(measurement, batch),
    details: Type.Array(Type.Object({
      passed: Type.Boolean(), wallMs: count, toolCalls: count,
      firstToolMs: optionalMeasurement, costUSD: optionalMeasurement
    }, closed), batch)
  }, closed), { minItems: 1, maxItems: 100 })
}, closed)

const index = Type.Object({
  schemaVersion: Type.Literal(QUICK_EVAL_SCHEMA), runs: Type.Array(miniReport)
}, closed)

export type MiniReport = Static<typeof miniReport>
export type MiniIndex = Static<typeof index>

/**
 * Reject diagnostics, credentials and arbitrary extra fields before archiving a report.
 */
export function isMiniReport(value: unknown): value is MiniReport {
  return Value.Check(miniReport, value)
}

/**
 * Keep locally recorded attempts distinct from the maintained public archive.
 */
export function isMiniIndex(value: unknown): value is MiniIndex {
  return Value.Check(index, value) && value.runs.every((run) => run.source === 'maintainer')
}
