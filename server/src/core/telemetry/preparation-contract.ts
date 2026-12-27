import { Type, type Static } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'

import { identifier, reportedAt, serverOS, TELEMETRY_DAY_MS, version } from './report-fields'

export const MAX_PREPARATION_SAMPLES = 128
export const MAX_PACKAGE_SAMPLES = 40
const TASKS = [
  'ensureLeonHomeStructure', 'setupDotenv', 'setupConfig', 'setupVibes', 'prepareRuntime',
  'setupPythonBridgeEnv', 'generateProfileToken', 'generateConnectionEncryptionKey',
  'createInstanceID', 'setupMigrations', 'setupToolsDependencies', 'setupToolsSettings', 'setupSkills', 'train'
] as const
const timing = {
  ms: Type.Integer({ minimum: 0, maximum: TELEMETRY_DAY_MS }),
  outcome: Type.Union(['completed', 'failed', 'cancelled', 'current'].map((key) => Type.Literal(key)))
}
const tool = {
  tool: identifier,
  manager: Type.Union([Type.Literal('pnpm'), Type.Literal('uv')])
}
const count = Type.Integer({ minimum: 0, maximum: 10_000 })
const strict = { additionalProperties: false }
const sample = Type.Union([
  Type.Object({ ...timing, kind: Type.Literal('task'), task: Type.Union(TASKS.map((id) => Type.Literal(id))) }, strict),
  Type.Object({ ...timing, kind: Type.Literal('binary'), binary: identifier }, strict),
  Type.Object({
    ...timing, ...tool, kind: Type.Literal('tool'), hits: count, misses: count,
    checkMs: Type.Integer({ minimum: 0, maximum: TELEMETRY_DAY_MS })
  }, strict),
  Type.Object({ ...timing, ...tool, kind: Type.Literal('venv') }, strict),
  Type.Object({
    ...timing, ...tool, kind: Type.Literal('package'), dependency: identifier,
    operation: Type.Union([Type.Literal('fetch'), Type.Literal('build')]),
    direct: Type.Boolean()
  }, strict)
])
const report = Type.Object({
  kind: Type.Literal('preparation'), id: identifier, version, at: reportedAt, os: serverOS,
  arch: Type.Union([Type.Literal('x64'), Type.Literal('arm64'), Type.Literal('other')]),
  samples: Type.Array(sample, { minItems: 1, maxItems: MAX_PREPARATION_SAMPLES })
}, strict)

export type PreparationSample = Static<typeof sample>
export type PreparationReport = Static<typeof report>

/**
 * Reject free-form subprocess output before it can reach the network.
 */
export function isPreparationSample(value: unknown): value is PreparationSample {
  return Value.Check(sample, value)
}

/**
 * Bound both the request size and the aggregation work per request.
 */
export function isPreparationReport(value: unknown): value is PreparationReport {
  return Value.Check(report, value) &&
    value.samples.filter((item) => item.kind === 'package').length <= MAX_PACKAGE_SAMPLES
}
