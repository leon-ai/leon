import { readInferenceUsage, type InferenceUsageRecord } from '@/core/llm-manager/llm-usage/usage-ledger'
import { LLMProviders } from '@/core/llm-manager/types'
import { readContextUsage, requestContextPercent } from '@/core/llm-manager/llm-usage/context-usage'
import { readTurnHistory, TurnPhase, TurnStage, type CompletedOwnerTurn } from '@/core/turn-lifecycle/observability/timing'
import { OWNER_TURN_FAILURE_CODES, type OwnerTurnFailureCode } from '@/core/turn-lifecycle/observability/timing-contract'
import { getProfilePaths } from '@/core/profile-runtime/profile-paths'

import { CONVERSATION_REPOSITORY } from '@/core/session-manager/conversation-repository'

import {
  DEFAULT_INSIGHTS_DAYS, UTC_DAY_MS, normalizeFirstTurnQuery,
  type InsightsInterval, type UsageSummary, type UsageTurnView,
  type InsightsUsage, type InsightsLifetime, type ModelUsage, type UsageTotals, type UsageBreakdown, type UsageBreakdownQuery,
  type UsageActivity, type UsageSessionIdentity, type UsageSessionView, type UsageBreakdownTurn,
  type UsageChartPage, type UsageToolCall
} from './insights-contract'

export { UTC_DAY_MS } from './insights-contract'
const RECENT_TURN_LIMIT = 30
const REPEAT_CANDIDATE_LIMIT = 2_000
const REPEAT_GROUP_LIMIT = 80
const REPEAT_TURN_LIMIT = 100
const REPEAT_MESSAGE_LIMIT = 280
const BREAKDOWN_PAGE_SIZE = 30
const CHART_PAGE_SIZE = 24
const RANKED_CHART_LIMIT = 8
const UNATTRIBUTED_SESSION_KEY = '~'

type BreakdownAttempt = Omit<Extract<UsageActivity, { kind: 'model' }>, 'requestChanges'> & {
  attemptId: string | undefined
}

interface ActivityModel extends ModelUsage {
  durationMs: number
}

interface ActivityTurn extends Omit<UsageTurnView, 'provider' | 'model'> {
  id: string
  sessionId: string | null
  models: Map<string, ActivityModel>
  primaryModel?: ModelUsage
  failure?: OwnerTurnFailureCode
  attempts?: BreakdownAttempt[]
}

function emptyUsage(): UsageTotals {
  return {
    modelCalls: 0, failedModelCalls: 0, meteredCalls: 0, tokenReportedCalls: 0,
    inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheReportedCalls: 0,
    cacheComparableInputTokens: 0, cacheComparableCachedTokens: 0, cacheComparableCalls: 0
  }
}

function addUsage(target: UsageTotals, source: UsageTotals): void {
  target.modelCalls += source.modelCalls
  target.failedModelCalls += source.failedModelCalls
  target.meteredCalls += source.meteredCalls
  target.tokenReportedCalls += source.tokenReportedCalls
  target.inputTokens += source.inputTokens
  target.outputTokens += source.outputTokens
  target.cachedInputTokens += source.cachedInputTokens
  target.cacheReportedCalls += source.cacheReportedCalls
  target.cacheComparableInputTokens += source.cacheComparableInputTokens
  target.cacheComparableCachedTokens += source.cacheComparableCachedTokens
  target.cacheComparableCalls += source.cacheComparableCalls
}

function measuredNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return value
  }
  return undefined
}

function makeTurn(
  id: string, sessionId: unknown, startedAt: number, durationMs: number, outcome: ActivityTurn['outcome']
): ActivityTurn {
  return {
    ...emptyUsage(), id, sessionId: typeof sessionId === 'string' ? sessionId : null,
    startedAt, durationMs, outcome, models: new Map(),
    toolCalls: 0, modelDurationMs: 0, toolDurationMs: 0
  }
}

function addInference(
  turn: ActivityTurn, entry: Pick<InferenceUsageRecord, 'provider' | 'model' | 'outcome' | 'usage'>, durationMs = 0
): void {
  const input = measuredNumber(entry.usage.inputTokens)
  const output = measuredNumber(entry.usage.outputTokens)
  const cached = measuredNumber(entry.usage.cachedInputTokens)
  const cacheComparable = input !== undefined && cached !== undefined && cached <= input && input > 0
  const usage: UsageTotals = {
    modelCalls: 1, failedModelCalls: Number(entry.outcome === 'failed'),
    meteredCalls: Number(input !== undefined && output !== undefined),
    tokenReportedCalls: Number(input !== undefined || output !== undefined),
    inputTokens: input ?? 0, outputTokens: output ?? 0,
    cachedInputTokens: cached ?? 0, cacheReportedCalls: Number(cached !== undefined),
    cacheComparableInputTokens: cacheComparable ? input : 0,
    cacheComparableCachedTokens: cacheComparable ? cached : 0,
    cacheComparableCalls: Number(cacheComparable)
  }
  const key = JSON.stringify([entry.provider, entry.model])
  const model = turn.models.get(key) ?? { ...emptyUsage(), provider: entry.provider, model: entry.model, durationMs: 0 }
  addUsage(turn, usage)
  addUsage(model, usage)
  model.durationMs += durationMs
  turn.models.set(key, model)
  if (!turn.primaryModel || model.modelCalls > turn.primaryModel.modelCalls) {
    turn.primaryModel = model
  }
}

/**
 * Uses finalized in-memory measurements so reporting never needs to reread the profile history.
 */
export function summarizeCompletedOwnerTurn(completed: CompletedOwnerTurn): ActivityTurn {
  const { id, startedAt, durationMs, measurement, timings } = completed
  const turn = makeTurn(id, null, startedAt, durationMs, measurement.outcome)
  turn.version = measurement.version
  if (measurement.context) {
    turn.context = measurement.context
  }
  if (measurement.failure) {
    turn.failure = measurement.failure
  }

  for (const timing of timings) {
    if (timing.stage !== TurnStage.AgentLoop) {
      continue
    }
    if (timing.kind === 'inference') {
      turn.modelDurationMs += timing.durationMs
      if (timing.firstOutputMs !== undefined) {
        const elapsed = Math.max(0, timing.startedAt + timing.firstOutputMs - startedAt)
        turn.firstOutputMs = Math.min(turn.firstOutputMs ?? elapsed, elapsed)
      }
    } else if (timing.goal === TurnPhase.Tool) {
      turn.toolCalls++
      turn.toolDurationMs += timing.durationMs
    }
  }
  for (const usage of completed.inferenceUsage) {
    addInference(turn, usage)
  }

  return turn
}

/**
 * Joins foreground timing and provider accounting within one profile. Historical
 * turns with an agent execution phase can be shown locally when outcome was inferred.
 */
export async function readUsageTurns(
  from: number, until: number, options: {
    profile?: string
    explicitOwnerOnly?: boolean
    onUnreadableRecord?: () => void
    onHistoricalUsage?: (record: InferenceUsageRecord) => void
    turnId?: string
    sessionId?: string | null
    activityThrough?: number
  } = {}
): Promise<ActivityTurn[]> {
  const paths = getProfilePaths(options.profile)
  interface TimingTotals {
    turn?: ActivityTurn
    execution: boolean
    explicit: boolean
    toolCalls: number
    toolDurationMs: number
    modelDurationMs: number
    firstOutputAt?: number
  }
  const rows = new Map<string, TimingTotals>()
  const attemptPhases = new Map<string, string>()
  const target = options.turnId === undefined ? {} : { turnId: options.turnId }
  const activityLimit = (options.activityThrough ?? until) + UTC_DAY_MS
  let activityUntil = until + UTC_DAY_MS

  // Ordinary turns can cross midnight. A bucket follows longer turns to their
  // recorded completion within the same history limit used by Overview.
  async function* timingRecords(): AsyncGenerator<Record<string, unknown>> {
    let cursor = from
    while (cursor < activityUntil) {
      const end = activityUntil
      yield* readTurnHistory({ ...target, from: cursor, until: end }, paths, options.onUnreadableRecord)
      cursor = end
    }
  }

  for await (const record of timingRecords()) {
    const id = record['turnId']
    if (typeof id !== 'string' || record['taskId'] || record['stage'] === TurnStage.PostTurn) {
      continue
    }
    const row: TimingTotals = rows.get(id) ?? {
      execution: false, explicit: false, toolCalls: 0, toolDurationMs: 0, modelDurationMs: 0
    }
    rows.set(id, row)

    if (record['goal'] === TurnPhase.Turn && !record['parentId'] && record['startedAt'] !== undefined &&
      Number(record['startedAt']) < until && record['stage'] !== TurnStage.AgentLoop) {
      const owner = record['ownerTurn'] as {
        outcome?: ActivityTurn['outcome']
        version?: string
        context?: unknown
        failure?: OwnerTurnFailureCode
      } | undefined
      if ((owner || !options.explicitOwnerOnly) &&
        (options.sessionId === undefined || (record['sessionId'] ?? null) === options.sessionId)) {
        const outcome = owner?.outcome ?? (record['outcome'] === 'completed' ? 'answered' : 'failed')
        const turn = makeTurn(id, record['sessionId'], Number(record['startedAt']),
          measuredNumber(record['durationMs']) ?? 0, outcome)
        activityUntil = Math.min(activityLimit, Math.max(activityUntil, turn.startedAt + turn.durationMs + 1))
        const context = readContextUsage(owner?.context)
        if (context) {
          turn.context = context
        }
        if (owner?.version) {
          turn.version = owner.version
        }
        if (owner?.failure && OWNER_TURN_FAILURE_CODES.includes(owner.failure)) {
          turn.failure = owner.failure
        }
        row.turn = turn
        row.explicit = Boolean(owner)
      }
    }
    if (record['goal'] === TurnPhase.Execution) {
      row.execution = true
    }
    if (record['stage'] !== TurnStage.AgentLoop) {
      continue
    }

    const duration = measuredNumber(record['durationMs']) ?? 0
    if (record['kind'] === 'inference') {
      row.modelDurationMs += duration
      if (options.turnId !== undefined && typeof record['goal'] === 'string') {
        const key = record['usageId'] ?? record['id']
        if (typeof key === 'string') {
          attemptPhases.set(key, record['goal'])
        }
      }
      const firstOutput = measuredNumber(record['firstOutputMs'])
      if (firstOutput !== undefined) {
        const timestamp = Number(record['startedAt']) + firstOutput
        row.firstOutputAt = Math.min(row.firstOutputAt ?? timestamp, timestamp)
      }
    } else if (record['goal'] === TurnPhase.Tool) {
      row.toolCalls++
      row.toolDurationMs += duration
    }
  }

  for (const [id, row] of rows) {
    if (!row.turn || (!row.execution && !row.explicit)) {
      rows.delete(id)
      continue
    }
    row.turn.modelDurationMs = row.modelDurationMs
    row.turn.toolDurationMs = row.toolDurationMs
    row.turn.toolCalls = row.toolCalls
    if (row.firstOutputAt !== undefined) {
      row.turn.firstOutputMs = Math.max(0, row.firstOutputAt - row.turn.startedAt)
    }
  }

  if (rows.size > 0 || options.onHistoricalUsage) {
    for await (const entry of readInferenceUsage(
      { ...target, from, until: activityUntil, ...(options.onHistoricalUsage ? {} : { stage: TurnStage.AgentLoop }) },
      paths, options.onUnreadableRecord
    )) {
      // The original turn totals were backfilled before per-attempt usage existed.
      if (entry.historical && entry.startedAt < until) {
        options.onHistoricalUsage?.(entry)
      }
      if (entry.stage !== TurnStage.AgentLoop) {
        continue
      }
      const turn = entry.turnId ? rows.get(entry.turnId)?.turn : undefined
      if (!turn) {
        continue
      }
      const durationMs = measuredNumber(entry.finishedAt - entry.startedAt) ?? 0
      addInference(turn, entry, durationMs)
      if (options.turnId !== undefined) {
        turn.attempts ??= []
        turn.attempts.push({
          kind: 'model', id: entry.id, attemptId: entry.attemptId, startedAt: entry.startedAt,
          durationMs,
          phase: attemptPhases.get(entry.id) ?? attemptPhases.get(entry.attemptId ?? '') ?? null,
          purpose: entry.purpose, provider: entry.provider, model: entry.model, outcome: entry.outcome,
          inputTokens: measuredNumber(entry.usage.inputTokens) ?? null,
          outputTokens: measuredNumber(entry.usage.outputTokens) ?? null,
          cachedInputTokens: measuredNumber(entry.usage.cachedInputTokens) ?? null
        })
      }
    }
  }

  return [...rows.values()].flatMap(({ turn }) => turn ? [turn] : [])
}

function median(sorted: readonly number[]): number | null {
  if (!sorted.length) {
    return null
  }

  const lower = Math.floor((sorted.length - 1) / 2)
  const upper = Math.floor(sorted.length / 2)
  return (sorted[lower]! + sorted[upper]!) / 2
}

function percentile(sorted: number[], fraction: number): number | null {
  return sorted[Math.ceil(sorted.length * fraction) - 1] ?? null
}

/**
 * Uses the same paired numerator and denominator for local comparisons and telemetry.
 */
export function summarizeUsage(turns: readonly ActivityTurn[]): UsageSummary {
  const totals = emptyUsage()
  const latencies: number[] = []
  const completeTokens: number[] = []
  const contextSamples: number[] = []
  let fullyMeasuredTokens = 0
  let finishedTurns = 0
  let failedTurns = 0
  let blockedTurns = 0
  let canceledTurns = 0
  let clarificationTurns = 0
  let tokenMeasuredTurns = 0
  let measuredTurnTokens = 0
  let toolCalls = 0
  let durationMs = 0
  let toolDurationMs = 0
  let modelDurationMs = 0
  let firstOutputMs = 0
  let firstOutputCount = 0
  let contextPercent = 0
  let contextCount = 0
  let defaultWindowCount = 0

  for (const turn of turns) {
    addUsage(totals, turn)
    toolCalls += turn.toolCalls
    durationMs += turn.durationMs
    toolDurationMs += turn.toolDurationMs
    modelDurationMs += turn.modelDurationMs
    if (turn.context?.contextUsagePercent !== undefined && !turn.context.contextUsageEstimated) {
      contextPercent += turn.context.contextUsagePercent
      contextCount++
      if (turn.context.contextWindowTokens === undefined && turn.context.codexDefaultContextWindowTokens !== undefined) {
        defaultWindowCount++
      }
      contextSamples.push(turn.context.contextUsagePercent)
    }
    if (turn.firstOutputMs !== undefined) {
      firstOutputMs += turn.firstOutputMs
      firstOutputCount++
    }
    failedTurns += Number(turn.outcome === 'failed')
    blockedTurns += Number(turn.outcome === 'blocked')
    canceledTurns += Number(turn.outcome === 'canceled')
    clarificationTurns += Number(turn.outcome === 'clarification')
    const tokens = turn.modelCalls > 0 && turn.meteredCalls === turn.modelCalls
      ? turn.inputTokens + turn.outputTokens : undefined
    if (tokens !== undefined) {
      completeTokens.push(tokens)
      fullyMeasuredTokens += tokens
    }
    if (turn.outcome === 'answered') {
      finishedTurns++
      latencies.push(turn.durationMs)
      if (tokens !== undefined) {
        tokenMeasuredTurns++
        measuredTurnTokens += tokens
      }
    }
  }

  latencies.sort((a, b) => a - b)
  completeTokens.sort((a, b) => a - b)
  contextSamples.sort((a, b) => a - b)
  return {
    ...totals, turns: turns.length, finishedTurns, failedTurns, blockedTurns, canceledTurns, clarificationTurns,
    tokenMeasuredTurns, measuredTurnTokens,
    fullyMeasuredTurns: completeTokens.length, fullyMeasuredTokens,
    medianTurnTokens: median(completeTokens), p95TurnTokens: percentile(completeTokens, 0.95),
    medianContextPercent: median(contextSamples), p95ContextPercent: percentile(contextSamples, 0.95),
    medianAnswerMs: median(latencies), p95AnswerMs: percentile(latencies, 0.95),
    toolCalls, durationMs, modelDurationMs, toolDurationMs,
    firstOutputMs, firstOutputCount, contextPercent, contextCount, defaultWindowCount
  }
}

function toTurnView(turn: ActivityTurn): UsageTurnView {
  const {
    modelCalls, failedModelCalls, meteredCalls, tokenReportedCalls, inputTokens, outputTokens,
    cachedInputTokens, cacheReportedCalls, cacheComparableInputTokens, cacheComparableCachedTokens, cacheComparableCalls, startedAt, durationMs, outcome, toolCalls,
    toolDurationMs, modelDurationMs, firstOutputMs, context, primaryModel, version
  } = turn

  return {
    modelCalls, failedModelCalls, meteredCalls, tokenReportedCalls, inputTokens, outputTokens, cachedInputTokens,
    cacheReportedCalls, cacheComparableInputTokens, cacheComparableCachedTokens, cacheComparableCalls, startedAt, durationMs, outcome, toolCalls, toolDurationMs, modelDurationMs,
    ...(firstOutputMs === undefined ? {} : { firstOutputMs }),
    ...(context ? { context } : {}),
    ...(version ? { version } : {}),
    provider: primaryModel?.provider ?? null, model: primaryModel?.model ?? null
  }
}

function findRepeatedFirstTurns(turns: ActivityTurn[]): InsightsUsage['repeatedQueries'] {
  const groups = new Map<string, { message: string, turns: UsageTurnView[] }>()
  for (const turn of turns.slice(0, REPEAT_CANDIDATE_LIMIT)) {
    if (!turn.sessionId) {
      continue
    }
    // Resolve the browser request ID in the full session so the Insights date
    // and model filters cannot make a follow-up look like a first turn.
    const owner = CONVERSATION_REPOSITORY.readMessage(turn.sessionId, turn.id, {
      summary: true, firstOwnerOnly: true
    })
    if (owner?.who !== 'owner' || !owner.message) {
      continue
    }
    const message = owner.message.trim()
    const key = normalizeFirstTurnQuery(message)

    if (!key) {
      continue
    }
    const group = groups.get(key) ?? { message, turns: [] }
    group.turns.push(toTurnView(turn))
    groups.set(key, group)
  }

  return [...groups.values()]
    .filter((group) => group.turns.length > 1)
    .sort((a, b) => b.turns.length - a.turns.length)
    .slice(0, REPEAT_GROUP_LIMIT)
    .map(({ message, turns: matches }) => ({
      message: message.length > REPEAT_MESSAGE_LIMIT ? `${message.slice(0, REPEAT_MESSAGE_LIMIT)}…` : message,
      occurrences: matches.length,
      turns: matches.length > REPEAT_TURN_LIMIT
        ? [...matches.slice(0, REPEAT_TURN_LIMIT / 2), ...matches.slice(-REPEAT_TURN_LIMIT / 2)]
        : matches
    }))
}

function intervalStart(timestamp: number, interval: InsightsInterval): number {
  const day = Math.floor(timestamp / UTC_DAY_MS) * UTC_DAY_MS
  const date = new Date(day)
  if (interval === 'month') {
    return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)
  }
  if (interval === 'week') {
    return day - ((date.getUTCDay() + 6) % 7) * UTC_DAY_MS
  }
  return day
}

function bucketActivity(
  turns: readonly ActivityTurn[], interval: InsightsInterval, offset = 0
): Map<number, ActivityTurn[]> {
  const buckets = new Map<number, ActivityTurn[]>()
  for (const turn of turns) {
    const start = intervalStart(turn.startedAt + offset, interval)
    const bucket = buckets.get(start) ?? []
    bucket.push(turn)
    buckets.set(start, bucket)
  }
  return buckets
}

function contextModel(turn: ActivityTurn): Pick<ModelUsage, 'provider' | 'model'> | undefined {
  if (!turn.context) {
    return undefined
  }
  // Older snapshots have clear attribution only when one model was recorded.
  return turn.context.contextTarget ?? (turn.models.size === 1 ? turn.primaryModel : undefined)
}

function periodStart(days: number, through: number): number {
  return intervalStart(through, 'day') - (days - 1) * UTC_DAY_MS
}

function calendarStart(through: number): number {
  const date = new Date(through)
  const year = date.getUTCFullYear() - 1
  const month = date.getUTCMonth()
  // A leap-day anniversary falls on the last day of February in a non-leap year.
  const monthEnd = new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
  return Date.UTC(year, month, Math.min(date.getUTCDate(), monthEnd))
}

/**
 * Attributes request measurements to the models that reported them. Turn timings,
 * outcomes and tool calls describe the whole matching turn.
 */
function filterUsageTurns(turns: ActivityTurn[], provider?: string, model?: string, includeContextOnly = false): ActivityTurn[] {
  if (!provider && !model) {
    return turns
  }

  const matches = (target: Pick<ModelUsage, 'provider' | 'model'> | undefined): boolean =>
    (!provider || target?.provider === provider) && (!model || target?.model === model)

  return turns.flatMap((turn) => {
    const totals = emptyUsage()
    const context = matches(contextModel(turn)) ? turn.context : undefined
    let primaryModel: ActivityModel | undefined
    let modelDurationMs = 0
    for (const candidate of turn.models.values()) {
      if (matches(candidate)) {
        addUsage(totals, candidate)
        modelDurationMs += candidate.durationMs
        if (!primaryModel || candidate.modelCalls > primaryModel.modelCalls) {
          primaryModel = candidate
        }
      }
    }
    if (!primaryModel && !(includeContextOnly && context)) {
      return []
    }

    const scoped = { ...turn, ...totals, modelDurationMs }
    if (primaryModel) {
      scoped.primaryModel = primaryModel
    } else {
      delete scoped.primaryModel
    }
    if (context === undefined) {
      delete scoped.context
    }
    if (scoped.attempts) {
      scoped.attempts = scoped.attempts.filter(matches)
    }

    return [scoped]
  })
}

function sessionIdentity(sessionId: string | null): UsageSessionIdentity {
  const session = sessionId === null ? null : CONVERSATION_REPOSITORY.readSession(sessionId)
  const key = sessionId?.startsWith(UNATTRIBUTED_SESSION_KEY) ? `${UNATTRIBUTED_SESSION_KEY}${sessionId}` : sessionId

  return {
    key: key ?? UNATTRIBUTED_SESSION_KEY, sessionId,
    title: session?.title ?? (sessionId === null ? 'Unattributed turns' : 'Unavailable session'),
    conversationAvailable: session !== null
  }
}

function sessionView(sessionId: string | null, group: { totals: UsageTotals, turns: number, toolCalls: number }): UsageSessionView {
  return { ...sessionIdentity(sessionId), ...group.totals, turns: group.turns, toolCalls: group.toolCalls }
}

/**
 * Keep the journal's request input and recover subscription attribution from
 * the saved reply. Only local Insights views use a default to estimate occupancy.
 */
function resolveInsightsContext(turn: ActivityTurn, recoverMissing: boolean): void {
  let context = turn.context
  const needsAttribution = context && context.codexDefaultContextWindowTokens === undefined &&
    context.sessionContextTokens === undefined && (!context.contextTarget || context.contextTarget.provider === LLMProviders.OpenAI)
  if (turn.sessionId && (needsAttribution || (!context && recoverMissing))) {
    context = CONVERSATION_REPOSITORY.readAnswerContext(turn.sessionId, turn.id, context)
  }
  if (context) {
    const window = context.codexDefaultContextWindowTokens
    turn.context = context.contextWindowTokens === undefined && window !== undefined && window > 0
      ? { ...context, contextUsagePercent: requestContextPercent(context.contextUsedTokens, window) } : context
  }
}

function breakdownTurn(turn: ActivityTurn): UsageBreakdownTurn {
  const owner = turn.sessionId === null ? null : CONVERSATION_REPOSITORY.readMessage(turn.sessionId, turn.id, { summary: true })
  const message = owner?.who === 'owner' ? owner.message.trim() : ''

  return {
    ...toTurnView(turn), id: turn.id,
    prompt: message.length > REPEAT_MESSAGE_LIMIT ? `${message.slice(0, REPEAT_MESSAGE_LIMIT)}…` : message || null
  }
}

function breakdownPage<T>(items: T[], requestedPage: number, size = BREAKDOWN_PAGE_SIZE): UsageChartPage<T> {
  const pages = Math.ceil(items.length / size)
  const page = Math.max(0, Math.min(requestedPage, pages - 1))
  const offset = page * size

  return { page, pages, offset, total: items.length, items: items.slice(offset, offset + size) }
}

function rankTools(tools: UsageToolCall[], metric: 'durationMs' | 'savedOutputBytes'): UsageToolCall[] {
  return tools.filter((tool) => tool[metric] !== null)
    .sort((a, b) => (b[metric] ?? 0) - (a[metric] ?? 0)).slice(0, RANKED_CHART_LIMIT)
}

/**
 * Uses the same turn start, foreground accounting and model attribution as Overview.
 * A chart bucket clips the selection to the days included in that Overview point.
 */
export async function getInsightsUsageBreakdown({
  days = DEFAULT_INSIGHTS_DAYS, provider, model, interval = 'day', bucket, through = Date.now(),
  session, turn, page = 0, chartPage = 0, calendar = false
}: UsageBreakdownQuery): Promise<UsageBreakdown> {
  through = Math.min(through, Date.now())
  let from = calendar ? calendarStart(through) : periodStart(days, through)
  let until = through
  let unreadableRecords = 0
  const sessionId = session === UNATTRIBUTED_SESSION_KEY ? null
    : session?.startsWith(UNATTRIBUTED_SESSION_KEY.repeat(2)) ? session.slice(1) : session

  if (bucket !== undefined) {
    if (bucket < intervalStart(from, interval) || bucket > through || intervalStart(bucket, interval) !== bucket) {
      return { level: 'missing', through, from, until, unreadableRecords, page: 0, pages: 0 }
    }

    const date = new Date(bucket)
    const end = interval === 'month' ? Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1)
      : bucket + (interval === 'week' ? 7 : 1) * UTC_DAY_MS
    from = Math.max(from, bucket)
    until = Math.min(until, end)
  }

  const availableTurns = await readUsageTurns(from, until, {
    ...(turn === undefined ? {} : { turnId: turn }),
    ...(sessionId === undefined ? {} : { sessionId }),
    activityThrough: through,
    onUnreadableRecord: () => { unreadableRecords++ }
  })
  // Returned turn details should use the same occupancy as the context charts.
  if (sessionId !== undefined) {
    for (const row of availableTurns) {
      resolveInsightsContext(row, true)
    }
  }
  const turns = filterUsageTurns(availableTurns, provider, model)
  const base = { through, from, until, unreadableRecords }

  if (turn !== undefined) {
    const row = turns[0]
    if (!row || sessionId === undefined) {
      return { ...base, level: 'missing', page: 0, pages: 0 }
    }

    const tools = sessionId === null ? [] : CONVERSATION_REPOSITORY.readAnswerToolActivity(sessionId, row.id)
    const requestChanges = sessionId === null ? null : CONVERSATION_REPOSITORY.readAnswerRequestChanges(sessionId, row.id)
    const attempts = (row.attempts ?? []).map(({ attemptId, ...attempt }) => ({
      ...attempt, requestChanges: attemptId === undefined ? null : requestChanges?.get(attemptId) ?? null
    })).sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id))
    const timeline: UsageActivity[] = [...attempts, ...tools.map((tool) => ({ ...tool, kind: 'tool' as const }))]
    timeline.sort((a, b) => (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity) || a.id.localeCompare(b.id))
    const result = breakdownPage(timeline, page)
    const savedToolOutputBytes = tools.reduce((total, { savedOutputBytes }) => total + (savedOutputBytes ?? 0), 0)

    return { ...base, level: 'turn', session: sessionIdentity(sessionId),
      turn: breakdownTurn(row), activity: result.items, savedToolCalls: tools.length, savedToolOutputBytes,
      chartRequests: breakdownPage(attempts, chartPage, CHART_PAGE_SIZE),
      chartToolDuration: rankTools(tools, 'durationMs'), chartToolOutput: rankTools(tools, 'savedOutputBytes'),
      page: result.page, pages: result.pages }
  }

  const groups = new Map<string | null, { totals: UsageTotals, turns: number, toolCalls: number }>()
  const totals = emptyUsage()
  for (const row of turns) {
    const group = groups.get(row.sessionId) ?? { totals: emptyUsage(), turns: 0, toolCalls: 0 }
    addUsage(group.totals, row)
    addUsage(totals, row)
    group.turns++
    group.toolCalls += row.toolCalls
    groups.set(row.sessionId, group)
  }

  if (sessionId !== undefined) {
    const group = groups.get(sessionId)
    if (!group) {
      return { ...base, level: 'missing', page: 0, pages: 0 }
    }

    const chart = breakdownPage(turns.sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id)),
      chartPage, CHART_PAGE_SIZE)
    turns.sort((a, b) => b.inputTokens - a.inputTokens || b.startedAt - a.startedAt || a.id.localeCompare(b.id))
    const result = breakdownPage(turns, page)
    const views = new Map<string, UsageBreakdownTurn>()
    for (const row of [...chart.items, ...result.items]) {
      if (!views.has(row.id)) {
        views.set(row.id, breakdownTurn(row))
      }
    }
    return { ...base, level: 'session', session: sessionView(sessionId, group),
      chartTurns: { ...chart, items: chart.items.map((row) => views.get(row.id)!) },
      turns: result.items.map((row) => views.get(row.id)!), page: result.page, pages: result.pages }
  }

  const ranked = [...groups].sort(([aId, a], [bId, b]) => b.totals.inputTokens - a.totals.inputTokens ||
    b.totals.modelCalls - a.totals.modelCalls || (aId ?? '').localeCompare(bId ?? ''))
  const result = breakdownPage(ranked, page)
  const models = new Map<string, Pick<ModelUsage, 'provider' | 'model'>>()
  for (const row of availableTurns) {
    for (const [key, { provider, model }] of row.models) {
      models.set(key, { provider, model })
    }
  }

  const top = ranked.slice(0, RANKED_CHART_LIMIT)
  const views = new Map<string | null, UsageSessionView>()
  for (const [id, group] of [...top, ...result.items]) {
    if (!views.has(id)) {
      views.set(id, sessionView(id, group))
    }
  }

  return { ...base, level: 'sessions', totals, models: [...models.values()], sessionCount: ranked.length,
    chartSessions: top.map(([id]) => views.get(id)!), sessions: result.items.map(([id]) => views.get(id)!),
    page: result.page, pages: result.pages }
}

/**
 * Summarizes the active profile's retained activity, including pre-journal history.
 */
export async function getInsightsLifetime(): Promise<InsightsLifetime> {
  const through = Date.now()
  const activeDays = new Set<number>()
  const models = new Map<string, Pick<ModelUsage, 'provider' | 'model' | 'modelCalls'>>()
  let durationMs = 0
  let inputTokens = 0
  let hasTokenUsage = false
  let firstTurnAt = Infinity

  function countModel(provider: string, model: string, calls: number): void {
    const key = JSON.stringify([provider, model])
    const usage = models.get(key) ?? { provider, model, modelCalls: 0 }
    usage.modelCalls += calls
    models.set(key, usage)
  }

  const turns = await readUsageTurns(0, through, {
    // An unreadable record must not hide the rest of the owner's history.
    onUnreadableRecord: () => {},
    onHistoricalUsage: (record) => {
      const tokens = measuredNumber(record.usage.inputTokens)
      if (tokens !== undefined) {
        inputTokens += tokens
        hasTokenUsage = true
      }
      if (record.inference && record.historical?.completionCount) {
        countModel(record.provider, record.model, record.historical.completionCount)
      }
    }
  })

  for (const turn of turns) {
    firstTurnAt = Math.min(firstTurnAt, turn.startedAt)
    activeDays.add(intervalStart(turn.startedAt, 'day'))
    durationMs += turn.durationMs
    inputTokens += turn.inputTokens
    hasTokenUsage ||= turn.inputTokens > 0 || turn.meteredCalls > 0

    for (const { provider, model, modelCalls } of turn.models.values()) {
      countModel(provider, model, modelCalls)
    }
  }

  // Legacy owner messages lack a common turn ID. The earliest journal day stays
  // with the timed history so a message saved just before its turn counts once.
  const archivedBefore = Number.isFinite(firstTurnAt) ? intervalStart(firstTurnAt, 'day') : through
  let archivedQueries = 0
  for (const timestamp of CONVERSATION_REPOSITORY.readOwnerMessageTimesBefore(archivedBefore)) {
    activeDays.add(intervalStart(timestamp, 'day'))
    archivedQueries++
  }

  const firstSavedMessageAt = CONVERSATION_REPOSITORY.readFirstOwnerMessageAt()
  const favorite = [...models.values()].sort((a, b) => b.modelCalls - a.modelCalls)[0]

  return {
    through,
    firstOwnerMessageAt: firstSavedMessageAt ?? (Number.isFinite(firstTurnAt) ? firstTurnAt : null),
    turns: turns.length + archivedQueries,
    durationMs,
    inputTokens: hasTokenUsage ? inputTokens : null,
    activeDays: activeDays.size,
    favoriteModel: favorite ? { provider: favorite.provider, model: favorite.model } : null
  }
}

/**
 * Compares equal UTC periods and matches repeated wording from first turns in the profile.
 */
export async function getInsightsUsage({
  days = DEFAULT_INSIGHTS_DAYS, provider, model, repeated = false, interval = 'day', contextPage, calendar = false
}: {
  days?: number
  provider?: string
  model?: string
  repeated?: boolean
  interval?: InsightsInterval
  contextPage?: number
  calendar?: boolean
}): Promise<InsightsUsage> {
  const until = Date.now()
  const from = periodStart(days, until)
  const previousFrom = from - days * UTC_DAY_MS
  const dailyFrom = calendar ? calendarStart(until) : from
  let unreadableRecords = 0
  // Local charts can still show readable history when older journal entries are damaged.
  const all = await readUsageTurns(Math.min(previousFrom, dailyFrom), until, {
    onUnreadableRecord: () => {
      unreadableRecords++
    }
  })

  for (const turn of all) {
    if (turn.startedAt >= previousFrom) {
      resolveInsightsContext(turn, contextPage !== undefined || repeated)
    }
  }

  const previousUntil = until - days * UTC_DAY_MS
  const scoped = filterUsageTurns(all, provider, model, contextPage !== undefined)
  const current = scoped.filter((turn) => turn.startedAt >= from)
  const previous = scoped.filter((turn) => turn.startedAt >= previousFrom && turn.startedAt < previousUntil)
  const buckets = bucketActivity(current, interval)
  const daily = calendar ? bucketActivity(scoped.filter((turn) => turn.startedAt >= dailyFrom), 'day')
    : interval === 'day' ? buckets : bucketActivity(current, 'day')
  const precedingBuckets = bucketActivity(previous, interval, days * UTC_DAY_MS)
  const dates = Array.from({ length: days }, (_, index) => from + index * UTC_DAY_MS)
  const displayDays = new Set(dates.map((day) => intervalStart(day, interval)))
  const models = new Map<string, ModelUsage>()
  const contextModels = new Map<string, Pick<ModelUsage, 'provider' | 'model'>>()
  const calendarModels = new Map<string, Pick<ModelUsage, 'provider' | 'model'>>()

  for (const turn of all) {
    if (calendar && turn.startedAt >= dailyFrom) {
      for (const [key, { provider, model }] of turn.models) {
        calendarModels.set(key, { provider, model })
      }
    }
    const inCurrentPeriod = turn.startedAt >= from
    if (!inCurrentPeriod && !(contextPage !== undefined && turn.startedAt >= previousFrom && turn.startedAt < previousUntil)) {
      continue
    }
    const snapshotTarget = contextModel(turn)
    if (snapshotTarget) {
      const { provider, model } = snapshotTarget
      contextModels.set(JSON.stringify([provider, model]), { provider, model })
    }
    for (const [key, source] of turn.models) {
      if (contextPage !== undefined && !contextModels.has(key)) {
        contextModels.set(key, { provider: source.provider, model: source.model })
      }
      if (inCurrentPeriod) {
        const target = models.get(key) ?? { ...emptyUsage(), provider: source.provider, model: source.model }
        addUsage(target, source)
        models.set(key, target)
      }
    }
  }

  const history = [...current].sort((a, b) => b.startedAt - a.startedAt)
  const snapshots = contextPage === undefined ? [] : history.filter((turn) => turn.context)
  const contextPages = Math.ceil(snapshots.length / RECENT_TURN_LIMIT)
  const page = contextPages ? Math.min(contextPage ?? 0, contextPages - 1) : 0
  const offset = page * RECENT_TURN_LIMIT

  return {
    through: until,
    firstOwnerMessageAt: CONVERSATION_REPOSITORY.readFirstOwnerMessageAt(),
    unreadableRecords,
    current: summarizeUsage(current),
    previous: summarizeUsage(previous),
    series: [...displayDays].map((day) => ({
      day, ...summarizeUsage(buckets.get(day) ?? []),
      previous: summarizeUsage(precedingBuckets.get(day) ?? [])
    })),
    dailyActivity: Array.from({ length: Math.floor((until - dailyFrom) / UTC_DAY_MS) + 1 }, (_, index) => {
      const day = dailyFrom + index * UTC_DAY_MS
      const rows = daily.get(day) ?? []
      let reportedTokens: number | null = null
      for (const row of rows) {
        if (row.tokenReportedCalls) {
          reportedTokens = (reportedTokens ?? 0) + row.inputTokens + row.outputTokens
        }
      }
      return { day, turns: rows.length, reportedTokens }
    }),
    ...(calendar ? { calendarModels: [...calendarModels.values()] } : {}),
    models: [...models.values()].sort((a, b) => b.modelCalls - a.modelCalls),
    contextModels: [...contextModels.values()],
    contextPage: page, contextPages,
    recentTurns: (contextPage === undefined ? history : snapshots)
      .slice(offset, offset + RECENT_TURN_LIMIT).map(toTurnView),
    repeatedQueries: repeated ? findRepeatedFirstTurns(history) : []
  }
}
