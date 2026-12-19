import { createHash } from 'node:crypto'
import path from 'node:path'

import { Type, type Static } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'

import { TurnClientOS, TurnClientType } from '../../../../bridges/runtime/contracts/turn-client'

import { getLLMModelCatalogEntries } from '../llm-manager/llm-model-catalog'
import { getLocalLLMWeightFiles, RECOGNIZED_LOCAL_LLM_MODELS, LOCAL_LLM_PRECISIONS } from '../llm-manager/local-model-catalog'
import { LLMProviders } from '../llm-manager/types'
import {
  INFERENCE_FAILURE_CODES, OWNER_FAILURE_PHASES, OWNER_TURN_FAILURE_CODES, TURN_DIAGNOSTIC_CODES, TurnPhase, TurnStage
} from '../turn-lifecycle/observability/timing-contract'

export const DAILY_REPORT_PATH = '/v1/daily'
export const PRESENCE_REPORT_PATH = '/v1/presence'
export const TELEMETRY_EVENT_PATH = '/v2/event'
export const TELEMETRY_EVENTS_HEADER = 'x-leon-telemetry-events'
export const TELEMETRY_EVENTS_VERSION = 2
export const TELEMETRY_SCHEMA_HEADER = 'x-leon-telemetry-version'
export const TELEMETRY_FLEET_HEADER = 'x-leon-telemetry-fleet'
export const TELEMETRY_ACTIVATION_HEADER = 'x-leon-telemetry-activation'
export const TELEMETRY_SCHEMA_VERSION = 1
export const TELEMETRY_DAY_MS = 86_400_000
export const SESSION_ACTIVITY_DAYS = 28
export const SESSION_CONTINUATION_DAYS = 7
export const SESSION_TURN_BUCKETS = [1, 5, 10, 20] as const
export const TELEMETRY_RETRY_DAYS = 7
export const TELEMETRY_MINUTE_MS = 60_000
export const TELEMETRY_MAX_MODEL_BUCKETS = 100
export const TELEMETRY_MAX_CAPABILITY_BUCKETS = 64
export const TELEMETRY_MAX_TURN_FAILURES = 32
export const TELEMETRY_MAX_MAINTENANCE_BUCKETS = 48
export const OTHER_MODEL = 'other'
export const OTHER_PROVIDER = 'other'
export const PRESENCE_INTERVAL_MS = 5 * 60_000
export const LATENCY_BUCKETS_MS = [250, 500, 1_000, 2_000, 5_000, 10_000, 20_000, 45_000, 90_000, 180_000] as const
export const INSTALLATION_MILESTONES = ['setup', 'first_query', 'ten_queries', 'first_answer', 'returning', 'day_7', 'day_30'] as const

const identifier = Type.String({ pattern: '^[a-f0-9]{64}$' })
const diagnosticId = Type.String({ pattern: '^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$' })
const buildCommit = Type.String({ pattern: '^[a-f0-9]{40}$' })
const count = Type.Integer({ minimum: 0, maximum: 1_000_000_000_000 })
const total = Type.Number({ minimum: 0, maximum: 1_000_000_000_000 })
const utcDay = Type.Integer({ minimum: 0, maximum: 100_000 })
const histogram = Type.Array(count, { minItems: LATENCY_BUCKETS_MS.length + 1, maxItems: LATENCY_BUCKETS_MS.length + 1 })
const version = Type.String({ pattern: '^(?:(?:unknown|mixed)|\\d{1,5}\\.\\d{1,5}\\.\\d{1,5}(?:-(?:alpha|beta|rc)(?:\\.\\d{1,5}){0,3})?)$' })
const provider = Type.Enum(LLMProviders)
const serverOS = Type.Union([Type.Literal('linux'), Type.Literal('darwin'), Type.Literal('win32'), Type.Literal('other')])
const publicModelProperties = {
  provider: Type.Union([provider, Type.Literal(OTHER_PROVIDER)]),
  model: Type.String({ maxLength: 128 }),
  quantization: Type.Optional(Type.Union(LOCAL_LLM_PRECISIONS.map(({ name }) => Type.Literal(name))))
}
const modelProperties = {
  ...publicModelProperties,
  calls: count,
  failedCalls: count,
  inputTokens: count,
  outputTokens: count,
  cachedInputTokens: count,
  cacheReportedCalls: count
}

export const dailyReportSchema = Type.Object({
  schemaVersion: Type.Literal(TELEMETRY_SCHEMA_VERSION),
  installation: identifier,
  profile: identifier,
  day: utcDay,
  version,
  firstReportingDay: Type.Boolean(),
  turns: count,
  answered: count,
  failed: count,
  blocked: Type.Optional(count),
  canceled: count,
  clarifications: count,
  measuredTurns: count,
  measuredTurnTokens: count,
  toolCalls: count,
  toolDurationMs: count,
  modelDurationMs: count,
  durationMs: count,
  firstOutputMs: count,
  firstOutputCount: count,
  contextPercent: total,
  contextCount: count,
  models: Type.Array(Type.Object(modelProperties, { additionalProperties: false }), { maxItems: TELEMETRY_MAX_MODEL_BUCKETS }),
  fleet: Type.Optional(Type.Object({
    os: serverOS,
    architecture: Type.Union([Type.Literal('arm64'), Type.Literal('x64'), Type.Literal('other')]),
    buildCommit: Type.Optional(buildCommit),
    timezoneOffset: Type.Optional(Type.Integer({ minimum: -12, maximum: 14 })),
    turnLatency: histogram,
    firstOutputLatency: histogram,
    recoveredTurns: count,
    failures: Type.Array(Type.Object({
      code: Type.Union(OWNER_TURN_FAILURE_CODES.map((code) => Type.Literal(code))),
      count
    }, { additionalProperties: false }), { maxItems: OWNER_TURN_FAILURE_CODES.length }),
    activation: Type.Optional(Type.Object({
      setupDay: Type.Optional(utcDay),
      firstAnswerMs: Type.Optional(Type.Integer({
        minimum: 0, maximum: (TELEMETRY_RETRY_DAYS + 2) * TELEMETRY_DAY_MS, multipleOf: TELEMETRY_MINUTE_MS
      }))
    }, { additionalProperties: false })),
    milestones: Type.Optional(Type.Array(Type.Object({
      name: Type.Union(INSTALLATION_MILESTONES.map((name) => Type.Literal(name))),
      day: utcDay,
      cohort: utcDay,
      newSetup: Type.Optional(Type.Boolean()),
      firstAnswerMs: Type.Optional(count)
    }, { additionalProperties: false }), { maxItems: INSTALLATION_MILESTONES.length }))
  }, { additionalProperties: false }))
}, { additionalProperties: false })

export type DailyReport = Static<typeof dailyReportSchema>
export type FleetReport = NonNullable<DailyReport['fleet']>
export type InstallationMilestone = NonNullable<FleetReport['milestones']>[number]
const timeZone = Type.String({ maxLength: 64 })
export const presenceReportSchema = Type.Object({
  installation: identifier, timeZone: Type.Optional(timeZone)
}, { additionalProperties: false })
export type PresenceReport = Static<typeof presenceReportSchema>
const capabilityName = Type.String({ minLength: 1, maxLength: 96, pattern: '^[a-zA-Z0-9_-]+$' })
const capabilityCounts = { calls: Type.Integer({ minimum: 1, maximum: 10_000 }), failed: count, durationMs: Type.Optional(count) }
const skillKinds = Type.Union([Type.Literal('agent_skill'), Type.Literal('native_skill')])
const unnamedSource = Type.Union([Type.Literal('extension'), Type.Literal('mcp'), Type.Literal('other')])
const capabilityUsage = Type.Union([
  Type.Object({
    kind: Type.Literal('tool'), source: Type.Literal('built_in'),
    toolkit: capabilityName, tool: capabilityName, function: capabilityName, ...capabilityCounts
  }, { additionalProperties: false }),
  Type.Object({
    kind: skillKinds, source: Type.Literal('built_in'), skill: capabilityName, ...capabilityCounts
  }, { additionalProperties: false }),
  Type.Object({
    kind: Type.Union([Type.Literal('tool'), skillKinds]), source: unnamedSource, ...capabilityCounts
  }, { additionalProperties: false })
])
export type CapabilityUsage = Static<typeof capabilityUsage>
const turnDiagnosticSchema = Type.Object({
  kind: Type.Union([Type.Literal('terminal'), Type.Literal('attempt')]),
  phase: Type.Union(OWNER_FAILURE_PHASES.map((phase) => Type.Literal(phase))),
  code: Type.Union(TURN_DIAGNOSTIC_CODES.map((code) => Type.Literal(code))),
  count,
  diagnosticId: Type.Optional(diagnosticId),
  inference: Type.Optional(Type.Object(publicModelProperties, { additionalProperties: false }))
}, { additionalProperties: false })
export type TurnDiagnostic = Static<typeof turnDiagnosticSchema>

const telemetryEventSchema = Type.Object({
  id: identifier,
  kind: Type.Union([Type.Literal('profile_started'), Type.Literal('turn_finished'), Type.Literal('skill_finished')]),
  at: Type.Integer({ minimum: 0, maximum: 100_000 * TELEMETRY_DAY_MS }),
  timeZone,
  client: Type.Optional(Type.Object({
    type: Type.Enum(TurnClientType),
    os: Type.Enum(TurnClientOS)
  }, { additionalProperties: false })),
  capabilities: Type.Optional(Type.Array(capabilityUsage, { maxItems: TELEMETRY_MAX_CAPABILITY_BUCKETS })),
  contextReduction: Type.Optional(Type.Object({ count, estimatedTokensReclaimed: count }, { additionalProperties: false })),
  turnDiagnostics: Type.Optional(Type.Array(turnDiagnosticSchema, { maxItems: TELEMETRY_MAX_TURN_FAILURES })),
  report: dailyReportSchema
}, { additionalProperties: false })
export type TelemetryEventReport = Static<typeof telemetryEventSchema>

export const MAINTENANCE_TASKS = [
  'session title generation', 'FYI generation', 'agent history compaction', 'Pulse chat resolution',
  'experience learning', 'turn memory observation', 'react self-model reflection', 'owner profile sync',
  'memory extraction', 'temporary location backfill', 'other'
] as const
export const MAINTENANCE_REASONS = [
  ...OWNER_TURN_FAILURE_CODES, 'rewrite-failed', 'verification-rejected', 'verification-failed',
  'structured-extraction-failed', 'document-changed', 'history-compaction-failed', 'fyi-fallback'
] as const
const maintenanceRow = Type.Object({
  stage: Type.Union([Type.Literal(TurnStage.PreTurn), Type.Literal(TurnStage.PostTurn)]),
  task: Type.Union(MAINTENANCE_TASKS.map((task) => Type.Literal(task))),
  outcome: Type.Union([Type.Literal('completed'), Type.Literal('rejected'), Type.Literal('failed')]),
  reason: Type.Optional(Type.Union(MAINTENANCE_REASONS.map((reason) => Type.Literal(reason)))),
  count
}, { additionalProperties: false })
export type MaintenanceMetric = Static<typeof maintenanceRow>
const maintenanceSchema = Type.Object({
  kind: Type.Literal('maintenance_metrics'), id: identifier, installation: identifier, profile: identifier, version,
  at: Type.Integer({ minimum: 0, maximum: 100_000 * TELEMETRY_DAY_MS }), os: serverOS,
  tasks: Type.Array(maintenanceRow, { minItems: 1, maxItems: TELEMETRY_MAX_MAINTENANCE_BUCKETS })
}, { additionalProperties: false })
export type MaintenanceReport = Static<typeof maintenanceSchema>

/**
 * Accepts only preclassified, positive maintenance counts.
 */
export function isMaintenanceReport(value: unknown): value is MaintenanceReport {
  return Value.Check(maintenanceSchema, value) &&
    value.tasks.every((row) => row.count > 0 && (row.outcome === 'completed') === (row.reason === 'fyi-fallback'))
}

const sessionActivitySchema = Type.Object({
  kind: Type.Literal('session_activity'), id: identifier, installation: identifier, profile: identifier, version,
  at: Type.Integer({ minimum: 0, maximum: 100_000 * TELEMETRY_DAY_MS }),
  activity: Type.Object({
    savedWorkspaces: count, savedSessions: count, workspaceSessions: count,
    activeWorkspaces: count, activeSessions: count, returningSessions: count,
    turnsPerSession: Type.Array(count, {
      minItems: SESSION_TURN_BUCKETS.length + 1, maxItems: SESSION_TURN_BUCKETS.length + 1
    }),
    continuation: Type.Optional(Type.Object({
      eligibleSessions: count, continuedSessions: count
    }, { additionalProperties: false }))
  }, { additionalProperties: false })
}, { additionalProperties: false })
export type SessionActivityReport = Static<typeof sessionActivitySchema>

/**
 * Gives concurrent server processes and retries the same snapshot identity for a profile and UTC day.
 */
export function getSessionActivityId(profile: string, at: number): string {
  const day = Math.floor(at / TELEMETRY_DAY_MS)

  return createHash('sha256').update(`telemetry:session-activity:${profile}:${day}`).digest('hex')
}

/**
 * Accepts only inventory and usage counts that describe the same profile snapshot.
 */
export function isSessionActivityReport(value: unknown): value is SessionActivityReport {
  if (!Value.Check(sessionActivitySchema, value)) {
    return false
  }

  const { activity, id, profile, at } = value
  const { continuation } = activity

  return id === getSessionActivityId(profile, at) &&
    activity.workspaceSessions <= activity.savedSessions &&
    activity.activeWorkspaces <= Math.min(activity.savedWorkspaces, activity.activeSessions, activity.workspaceSessions) &&
    activity.activeSessions <= activity.savedSessions &&
    activity.returningSessions <= activity.activeSessions - activity.turnsPerSession[0]! &&
    activity.turnsPerSession.reduce((sum, sessions) => sum + sessions, 0) === activity.activeSessions &&
    (continuation === undefined || (continuation.continuedSessions <= continuation.eligibleSessions &&
      continuation.eligibleSessions <= activity.activeSessions))
}

export const PULSE_COUNTERS = [
  'idle', 'active_conversation', 'cooldown', 'provider_unavailable', 'tick_finished', 'tick_failed',
  'discovery_checked', 'followup_checked', 'followup_on_time', 'followup_late',
  'discovery_silent', 'followup_silent', 'discovery_duplicate', 'followup_duplicate',
  'discovery_saved', 'followup_saved', 'discovery_delivered', 'followup_delivered',
  'discovery_failed', 'followup_failed', 'delivery_failed', 'tool_calls',
  'new_findings', 'accepted', 'declined', 'scheduled', 'expired', 'displaced', 'resolved_in_chat', 'resolved_before_check'
] as const
export type PulseCounter = (typeof PULSE_COUNTERS)[number]
export enum PulseStage {
  Planning = 'planning', Research = 'research', Review = 'review', Feedback = 'feedback', Resolution = 'resolution'
}
export enum PulseFailureScope {
  Tick = 'tick',
  Discovery = 'discovery',
  FollowUp = 'followup'
}
export enum PulseFailureCode {
  Tick = 'tick_unexpected',
  Agenda = 'tick_agenda_unavailable',
  Evidence = 'tick_evidence_unavailable',
  PlanningInference = 'planning_inference_incomplete',
  PlanningDecision = 'planning_invalid_decision',
  PlanningLead = 'planning_incomplete_lead',
  ResearchDeadline = 'research_deadline',
  ResearchProvider = 'research_model_request_failed',
  ResearchNoAnswer = 'research_no_answer',
  ResearchBlocked = 'research_blocked',
  Research = 'research_unexpected',
  ReviewDeadline = 'review_deadline',
  ReviewUnavailable = 'review_unavailable',
  ReviewInvalid = 'review_invalid_decision',
  Storage = 'result_storage_failed',
  Delivery = 'result_delivery_failed'
}

export const PULSE_FAILURE_DETAILS = {
  [PulseFailureCode.Tick]: { phase: 'tick', message: 'Pulse failed.' },
  [PulseFailureCode.Agenda]: { phase: 'agenda', message: 'Pulse could not load its follow-up agenda.' },
  [PulseFailureCode.Evidence]: { phase: 'evidence', message: 'Pulse could not gather context for discovery.' },
  [PulseFailureCode.PlanningInference]: { phase: 'planning', message: 'Pulse planning inference did not complete.' },
  [PulseFailureCode.PlanningDecision]: { phase: 'planning', message: 'Pulse planner returned an invalid decision.' },
  [PulseFailureCode.PlanningLead]: { phase: 'planning', message: 'Pulse planner returned an incomplete lead.' },
  [PulseFailureCode.ResearchDeadline]: { phase: 'research', message: 'Research deadline reached' },
  [PulseFailureCode.ResearchProvider]: { phase: 'research', message: 'Research model request failed' },
  [PulseFailureCode.ResearchNoAnswer]: { phase: 'research', message: 'Research did not return a final answer' },
  [PulseFailureCode.ResearchBlocked]: { phase: 'research', message: 'Research ended with a blocked response' },
  [PulseFailureCode.Research]: { phase: 'research', message: 'Research could not finish' },
  [PulseFailureCode.ReviewDeadline]: { phase: 'review', message: 'Finding review deadline reached' },
  [PulseFailureCode.ReviewUnavailable]: { phase: 'review', message: 'Finding review could not finish' },
  [PulseFailureCode.ReviewInvalid]: { phase: 'review', message: 'Finding review returned an invalid decision' },
  [PulseFailureCode.Storage]: { phase: 'storage', message: 'Could not save the result' },
  [PulseFailureCode.Delivery]: { phase: 'delivery', message: 'Could not deliver the finding' }
} as const

/**
 * Associates a detailed outcome with the existing Pulse failure counter.
 */
export function getPulseFailureCounter(scope: PulseFailureScope): 'tick_failed' | 'discovery_failed' | 'followup_failed' {
  return `${scope}_failed`
}

export enum PulseTimingMetric {
  FollowUpLateness = 'followup_lateness', Investigation = 'investigation',
  ForegroundQueue = 'foreground_queue', ForegroundOutput = 'foreground_output'
}
export const PULSE_TIMING_BUCKETS_MS = [50, 100, ...LATENCY_BUCKETS_MS, 300_000, 900_000, 1_800_000, 3_600_000, TELEMETRY_DAY_MS] as const
export const TELEMETRY_MAX_PULSE_BUCKETS = 48
const pulseFailureSchema = Type.Object({
  scope: Type.Enum(PulseFailureScope),
  code: Type.Enum(PulseFailureCode),
  count,
  diagnosticId: Type.Optional(diagnosticId),
  causeCode: Type.Optional(Type.Union(INFERENCE_FAILURE_CODES.map((code) => Type.Literal(code)))),
  inference: Type.Optional(Type.Object(publicModelProperties, { additionalProperties: false }))
}, { additionalProperties: false })
export type PulseFailure = Static<typeof pulseFailureSchema>

const pulseReportSchema = Type.Object({
  kind: Type.Literal('pulse_metrics'), id: identifier, installation: identifier, profile: identifier, version,
  at: Type.Integer({ minimum: 0, maximum: 100_000 * TELEMETRY_DAY_MS }),
  os: Type.Optional(serverOS),
  buildCommit: Type.Optional(buildCommit),
  counters: Type.Object(
    Object.fromEntries(PULSE_COUNTERS.map((key) => [key, Type.Optional(count)])),
    { additionalProperties: false }
  ),
  failures: Type.Optional(Type.Array(pulseFailureSchema, { maxItems: TELEMETRY_MAX_PULSE_BUCKETS })),
  usage: Type.Array(Type.Object({ ...modelProperties, stage: Type.Enum(PulseStage), costMicros: count, costSamples: count },
    { additionalProperties: false }), { maxItems: TELEMETRY_MAX_PULSE_BUCKETS }),
  timings: Type.Array(Type.Object({
    metric: Type.Enum(PulseTimingMetric), pulseActive: Type.Boolean(), provider: modelProperties.provider, model: modelProperties.model,
    buckets: Type.Array(count, { minItems: PULSE_TIMING_BUCKETS_MS.length + 1, maxItems: PULSE_TIMING_BUCKETS_MS.length + 1 })
  }, { additionalProperties: false }), { maxItems: TELEMETRY_MAX_PULSE_BUCKETS })
}, { additionalProperties: false })
export type PulseReport = Static<typeof pulseReportSchema>

/**
 * Accepts only counts, fixed Pulse categories, and public model dimensions.
 */
export function isPulseReport(value: unknown): value is PulseReport {
  if (!Value.Check(pulseReportSchema, value)) {
    return false
  }

  if (value.failures?.length && value.os === undefined) {
    return false
  }

  const totals = new Map<PulseFailureScope, number>()
  for (const { scope, code, count, inference, causeCode } of value.failures ?? []) {
    const { phase } = PULSE_FAILURE_DETAILS[code]
    const tickFailure = phase === 'tick' || phase === 'agenda' || phase === 'evidence' || phase === 'planning'
    const total = (totals.get(scope) ?? 0) + count
    if (count === 0 || tickFailure !== (scope === PulseFailureScope.Tick) ||
      (causeCode !== undefined && code !== PulseFailureCode.PlanningInference) ||
      (inference && (!isPublicModelLabel(inference) || (phase !== 'planning' && phase !== 'research' && phase !== 'review'))) ||
      total > (value.counters[getPulseFailureCounter(scope)] ?? 0)) {
      return false
    }
    totals.set(scope, total)
  }

  return value.usage.every((row) =>
    isPublicModelLabel(row) && row.calls > 0 && row.failedCalls <= row.calls && row.costSamples <= row.calls &&
    row.cacheReportedCalls <= row.calls && row.cachedInputTokens <= row.inputTokens) &&
    value.timings.every((row) => isPublicModelLabel(row) && row.buckets.some((count) => count > 0))
}

/**
 * Resolves IANA names and aliases while excluding numeric offsets and locale abbreviations.
 */
export function getIanaTimeZone(value: string): string | undefined {
  if (value !== 'UTC' && !value.includes('/')) {
    return undefined
  }
  try {
    return Intl.DateTimeFormat('en', { timeZone: value }).resolvedOptions().timeZone
  } catch {
    return undefined
  }
}

/**
 * Checks the shape and timezone of an event sent by the server.
 */
export function isTelemetryEventReport(value: unknown): value is TelemetryEventReport {
  if (!Value.Check(telemetryEventSchema, value)) {
    return false
  }
  const { turnDiagnostics, report } = value
  if (turnDiagnostics !== undefined) {
    const terminal = turnDiagnostics.filter((row) => row.kind === 'terminal')
    if (value.kind !== 'turn_finished' || terminal.length !== report.failed + (report.blocked ?? 0) ||
      !turnDiagnostics.every((row) => (!row.inference || isPublicModelLabel(row.inference)) && (row.kind === 'terminal'
        ? row.count === 1 && (!row.inference || row.phase === TurnPhase.Provider) &&
          (row.code === 'blocked') === Boolean(report.blocked)
        : row.count > 0 && row.code !== 'blocked' && row.diagnosticId === undefined))) {
      return false
    }
  }

  return ((report.blocked ?? 0) === 0 || value.kind === 'turn_finished' && turnDiagnostics !== undefined) &&
    (value.client === undefined || value.kind === 'turn_finished') &&
    getIanaTimeZone(value.timeZone) !== undefined
}

/**
 * Checks that a daily report contains only the fields in Leon's telemetry contract.
 */
export function isDailyReport(report: unknown): report is DailyReport {
  return Value.Check(dailyReportSchema, report)
}

/**
 * Checks the installation-only presence payload.
 */
export function isPresenceReport(report: unknown): report is PresenceReport {
  return Value.Check(presenceReportSchema, report) &&
    (report.timeZone === undefined || getIanaTimeZone(report.timeZone) !== undefined)
}

const knownModels = new Map<string, Set<string>>(
  Object.values(LLMProviders).map((value) => [
    value, new Set(getLLMModelCatalogEntries(value).map((entry) => entry.model))
  ])
)
export type PublicModelLabel = Pick<DailyReport['models'][number], 'provider' | 'model' | 'quantization'>

const localPublicNames = new Map<string, string>(RECOGNIZED_LOCAL_LLM_MODELS.flatMap(({ id, name }) => [
  [id, name], [name, name]
]))
const localGGUFLabels = new Map<string, Pick<PublicModelLabel, 'model' | 'quantization'>>()
const MANAGED_GGUF_CHECKSUM = /-[a-f0-9]{64}(?=\.gguf$)/i

for (const model of RECOGNIZED_LOCAL_LLM_MODELS) {
  for (const { name: quantization } of model.precisions) {
    const label = { model: model.name, quantization }

    // Keep the canonical label and accept only exact catalog filenames for split weights.
    localGGUFLabels.set(`${model.name}-${quantization}.gguf`.toLowerCase(), label)
    for (const { fileName } of getLocalLLMWeightFiles(model, quantization)) {
      localGGUFLabels.set(fileName.toLowerCase(), label)
    }
  }
}

/**
 * Only canonical catalog names leave the server. Private model aliases share one bucket.
 */
export function getPublicModel(provider: string, model: string): PublicModelLabel {
  if (provider === LLMProviders.LlamaCPP || provider === LLMProviders.SGLang) {
    const publicName = localPublicNames.get(model)
    if (publicName) {
      return { provider, model: publicName }
    }
    if (provider === LLMProviders.LlamaCPP) {
      // Windows and POSIX filenames both follow the managed catalog's naming convention.
      const filename = path.win32.basename(model).replace(MANAGED_GGUF_CHECKSUM, '').toLowerCase()
      const label = localGGUFLabels.get(filename)
      if (label) {
        return { provider, ...label }
      }
    }
  }

  const models = knownModels.get(provider)
  return {
    provider: models ? provider as LLMProviders : OTHER_PROVIDER,
    model: models?.has(model) ? model : OTHER_MODEL
  }
}

/**
 * Checks that a received label contains only public model metadata.
 */
export function isPublicModelLabel(label: PublicModelLabel): boolean {
  const canonical = getPublicModel(label.provider, label.model)
  return label.provider === canonical.provider && label.model === canonical.model &&
    (label.quantization === undefined ||
      (label.provider === LLMProviders.LlamaCPP &&
        localGGUFLabels.has(`${label.model}-${label.quantization}.gguf`.toLowerCase())))
}
