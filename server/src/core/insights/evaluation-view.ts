import { EVALUATION_UNKNOWN_SUITE, type EvaluationRun, type EvaluationHistoryView,
  type EvaluationMetrics, type EvaluationQuery } from './insights-contract'

const RUNS_PER_PAGE = 25
const DAY_MS = 86_400_000
type Case = EvaluationRun['cases'][number]
type CaseSummary = Pick<EvaluationHistoryView['points'][number], 'outcomes' | 'baseline' | 'measured' | 'range'> & { samples: number }

/**
 * Summarizes each metric independently so a high-input run cannot select the latency or cache values.
 */
export function summarizeEvaluationBatch(rounds: EvaluationMetrics[]): {
  measured: EvaluationMetrics
  range: { min: EvaluationMetrics, max: EvaluationMetrics }
} {
  const measured = { ...rounds[0]! }
  const min = { ...measured }
  const max = { ...measured }
  const keys = Object.keys(measured) as (keyof EvaluationMetrics)[]

  for (const key of keys) {
    const values = rounds.map((round) => round[key]).sort((a, b) => a - b)

    min[key] = values[0]!
    measured[key] = values[Math.floor(values.length / 2)]!
    max[key] = values.at(-1)!
  }

  return { measured, range: { min, max } }
}

function aggregateMetrics(round: (EvaluationMetrics | null)[]): EvaluationMetrics | null {
  const first = round[0]
  if (!first || round.includes(null)) {
    return null
  }

  const keys = Object.keys(first) as (keyof EvaluationMetrics)[]
  const totals = { ...first }
  const durations = [first.turnLatencyMs]
  let peakInput = first.peakInputTokens
  for (const entry of round.slice(1)) {
    const metrics = entry!
    for (const key of keys) {
      totals[key] += metrics[key]
    }
    peakInput = Math.max(peakInput, metrics.peakInputTokens)
    durations.push(metrics.turnLatencyMs)
  }

  durations.sort((left, right) => left - right)
  totals.peakInputTokens = peakInput
  totals.turnLatencyMs = (durations[Math.floor((durations.length - 1) / 2)]! + durations[Math.floor(durations.length / 2)]!) / 2
  return totals
}

function summarize(cases: Case[]): CaseSummary {
  const outcomes = { Passed: 0, Warning: 0, Failed: 0 }
  let samples = 0
  for (const entry of cases) {
    outcomes[entry.status]++
    samples += entry.samples
  }

  const baseline = aggregateMetrics(cases.map((entry) => entry.baseline))
  const observations = cases[0]?.observations

  // Combine corresponding attempts before taking extrema. Independent scenario peaks
  // need not occur in the same round.
  if (observations?.length && cases.every((entry) => entry.observations?.length === observations.length)) {
    const rounds = observations.map((_, index) =>
      aggregateMetrics(cases.map((entry) => entry.observations![index]!))!
    )

    return { outcomes, samples, baseline, ...summarizeEvaluationBatch(rounds) }
  }

  return { outcomes, samples, baseline, measured: aggregateMetrics(cases.map((entry) => entry.measured)) }
}

// Public runs reuse the case arrays in the shared index until its ETag changes.
const summaries = new WeakMap<Case[], CaseSummary>()

function option(values: string[], selected?: string): string {
  return selected && values.includes(selected) ? selected : ''
}

/**
 * Projects the selected benchmark series and one page of run metadata.
 */
export function projectEvaluationHistory(
  history: EvaluationRun[], query: EvaluationQuery, refreshFailed = false
): EvaluationHistoryView {
  const runs = query.source ? history.filter((run) => (run.source ?? 'local') === query.source) : history
  const models = [...new Set(runs.map((run) => run.model))]
  const model = option(models, query.model)
  const matchedModel = model ? runs.filter((run) => run.model === model) : runs
  const reasons = [...new Set(matchedModel.map((run) => run.reasoning))]
  const reasoning = option(reasons, query.reasoning)
  const matchedReasoning = reasoning ? matchedModel.filter((run) => run.reasoning === reasoning) : matchedModel
  const suites = [...new Set(matchedReasoning.map((run) => run.suiteRevision ?? EVALUATION_UNKNOWN_SUITE))]
  const suite = option(suites, query.suite)
  const matchedSuite = suite
    ? matchedReasoning.filter((run) => (run.suiteRevision ?? EVALUATION_UNKNOWN_SUITE) === suite)
    : matchedReasoning
  const scenarios = [...new Set(matchedSuite.flatMap((run) => run.cases.map((entry) => entry.scenario)))]
  const scenario = query.scenario && scenarios.includes(query.scenario) ? query.scenario : ''
  const cutoff = query.days === undefined ? 0 : Date.now() - query.days * DAY_MS
  const selected = matchedSuite.flatMap((run) => {
    const date = run.committedAt ?? run.recordedAt
    if (date < cutoff) {
      return []
    }
    if (scenario) {
      const entry = run.cases.find((candidate) => candidate.scenario === scenario)
      return entry ? [{ run, date, summary: summarize([entry]) }] : []
    }

    let summary = summaries.get(run.cases)
    if (!summary) {
      summary = summarize(run.cases)
      summaries.set(run.cases, summary)
    }
    return [{ run, date, summary }]
  }).sort((left, right) => right.date - left.date || right.run.recordedAt - left.run.recordedAt)

  const pages = Math.max(1, Math.ceil(selected.length / RUNS_PER_PAGE))
  const page = Math.min(query.page ?? 0, pages - 1)
  const points = selected.toReversed().map(({ run, date, summary: { baseline, measured, range, outcomes } }) => ({
    id: run.id, sha: run.sha, date, model: run.model, reasoning: run.reasoning,
    suite: run.suiteRevision ?? EVALUATION_UNKNOWN_SUITE, baseline, measured, outcomes, ...(range ? { range } : {})
  }))
  const rows = selected.slice(page * RUNS_PER_PAGE, (page + 1) * RUNS_PER_PAGE).map(({
    run: { id, sha, recordedAt, committedAt, source, version, runId, runUrl, suiteRevision }, summary: { outcomes, samples }
  }) => ({
    id, sha, recordedAt, outcomes, samples,
    ...(committedAt !== undefined ? { committedAt } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(runId !== undefined ? { runId } : {}),
    ...(runUrl !== undefined ? { runUrl } : {}),
    ...(suiteRevision !== undefined ? { suiteRevision } : {})
  }))

  return { models, reasons, suites, scenarios, model, reasoning, suite, scenario, page, pages, refreshFailed, points, rows }
}
