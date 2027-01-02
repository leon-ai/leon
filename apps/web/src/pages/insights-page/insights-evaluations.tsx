import { useState } from 'react'

import { DialogSection, DialogSectionPagination, DialogSectionTable } from '@/components/dialog/dialog-section'
import { DelayedLoader } from '@/components/loader'
import { DropdownPicker } from '@/components/dropdown/dropdown-picker'
import { useInsightsEvaluations } from '@/data/insights'
import { Range } from '../../../../../aurora/src/v2/components/range'
import { EVALUATION_STATUSES, EVALUATION_UNKNOWN_SUITE, type EvaluationMetrics, type EvaluationQuery }
  from '../../../../../server/src/core/insights/insights-contract'

import { formatMetric, INSIGHTS_DATE, InsightsChart, metricRatio, metricSeconds } from './insights-charts'
import { filterOptions, InsightsFilters, InsightsPeriod } from './insights-controls'

const DEFAULT_RUN_COUNT = 30
const RUN_COUNTS = [15, DEFAULT_RUN_COUNT, 60]
const BENCHMARKS = [{ label: 'Quick Evals', value: 'quick' }, { label: 'Mini Evals', value: 'mini' }] as const
const SOURCE_LABELS = { maintainer: 'Published Mini Evals', development: 'Development', release: 'Published releases', local: 'Local files' } as const

function suiteLabel(suite: string): string {
  return suite === EVALUATION_UNKNOWN_SUITE ? 'Unrecorded' : suite.slice(0, 12)
}

/**
 * Displays the selected suite or scenario and pages through its checkpoints.
 */
export default function InsightsEvaluations() {
  const [filters, updateQuery] = useState<EvaluationQuery>({})
  const [count, setCount] = useState(DEFAULT_RUN_COUNT)
  const [offset, setOffset] = useState(0)
  const { data, isFetching, isPending, isError } = useInsightsEvaluations(filters)
  const mini = filters.benchmark === 'mini'
  const history = data?.points ?? []
  const total = history.length
  // Anchor at the newest run so the default view follows incoming reports.
  const size = total <= DEFAULT_RUN_COUNT ? total : Math.min(count || total, total)
  const start = Math.max(0, total - size - offset)
  const points = history.slice(start, start + size)
  const runRange = `Runs ${start + 1}–${start + size} of ${total}`
  const setFilters = (next: EvaluationQuery) => {
    setOffset(0)
    updateQuery(next)
  }
  const base = { benchmark: filters.benchmark, days: filters.days }
  const choices = (all: string, items: string[]) => mini
    ? items.map((value) => ({ value, label: value }))
    : filterOptions(all, items)
  const scenario = data?.scenario
  const hasRanges = history.some((point) => point.range)
  const byRun = new Map(history.map((point) => [point.id, point]))
  const runsPerCommit = new Map<string, number>()
  for (const { sha } of history) {
    runsPerCommit.set(sha, (runsPerCommit.get(sha) ?? 0) + 1)
  }
  const commitRuns = new Map<string, number>()
  const labels = history.map(({ sha }) => {
    const number = (commitRuns.get(sha) ?? 0) + 1
    commitRuns.set(sha, number)
    return (runsPerCommit.get(sha) ?? 0) > 1 ? `${sha.slice(0, 12)} · ${number}` : sha.slice(0, 12)
  }).slice(start, start + size)
  const details = points.map((point, index) =>
    `${INSIGHTS_DATE.format(point.date)} · ${labels[index]} · Suite ${suiteLabel(point.suite)} · ${point.model} / ${point.reasoning}${point.range ? ' · Median (min–max)' : ''}`)
  const series = (label: string, key: keyof EvaluationMetrics, baseline = false) => {
    const scale = key === 'turnLatencyMs' ? 1_000 : 1
    const values = points.map((point) => {
      const metrics = baseline ? point.baseline : point.measured

      return metrics ? metrics[key] / scale : null
    })

    if (baseline || !hasRanges) {
      return { label, previous: baseline, values }
    }

    const ranges = points.map(({ range }) =>
      range ? { min: range.min[key] / scale, max: range.max[key] / scale } : null
    )

    return { label, values, ranges }
  }

  return <div className="insights-panel" aria-busy={isFetching}>
    {isPending && <DelayedLoader size="md" label="Loading evaluations…" />}
    {(isError || data?.refreshFailed) && <p className="insights-note" role="status">
      {data?.rows.length ? 'I’m showing saved evaluations.' : 'I couldn’t load evaluations.'}
    </p>}
    {data && <>
      <InsightsFilters period={<>
        <DropdownPicker label="Benchmark" value={filters.benchmark ?? 'quick'} options={BENCHMARKS}
          onChange={(benchmark) => setFilters({ benchmark, days: filters.days })} />
        <InsightsPeriod days={filters.days ?? 0} allTime change={(days) => {
        setFilters({ ...filters, days: days || undefined, page: undefined })
      }} /></>} groups={[
        { label: 'Source', value: filters.source ?? '',
          options: [{ value: '', label: 'All sources' }, ...Object.entries(SOURCE_LABELS).filter(([key]) =>
            key === 'local' || (key === 'maintainer') === mini).map(([value, label]) => ({ value, label }))],
          change: (value) => setFilters({ ...base, source: value as EvaluationQuery['source'] || undefined }) },
        ...(data.models.length ? [
          { label: 'Model', value: data.model, options: choices('All models', data.models), clearValue: mini ? data.models[0] ?? '' : '',
            change: (value: string) => setFilters({
              ...base, source: filters.source, model: value || undefined
            }) },
          { label: 'Reasoning', value: data.reasoning, options: choices('All reasoning levels', data.reasons), clearValue: mini ? data.reasons[0] ?? '' : '',
            change: (value: string) => setFilters({
              ...base, source: filters.source, model: filters.model, reasoning: value || undefined
            }) },
          ...(mini ? [{ label: 'Speed', value: data.speed, clearValue: data.speeds[0] ?? '',
            options: choices('All speeds', data.speeds),
            change: (speed: string) => setFilters({ ...base, model: data.model, reasoning: data.reasoning, source: filters.source, speed })
          }] : []),
          { label: 'Scenario', value: data.scenario, options: filterOptions('All scenarios', data.scenarios),
            change: (value: string) => setFilters({ ...filters, scenario: value || undefined, page: undefined }) },
          { label: 'Suite revision', value: data.suite,
            options: filterOptions('All suite revisions', data.suites, suiteLabel),
            change: (value: string) => setFilters({
              ...filters, suite: value || undefined, scenario: undefined, page: undefined
            }) }
        ] : [])
      ]} />
      {points.length === 0 ? <p className="insights-note">I found no matching evaluations.</p> : <>
        {total > DEFAULT_RUN_COUNT && <div className="insights-actions insights-run-range">
          <DropdownPicker label="Chart range" value={size === total ? 0 : size}
            options={[
              ...RUN_COUNTS.filter((value) => value < total).map((value) => ({ value, label: `${value} runs` })),
              { value: 0, label: 'All runs' }
            ]}
            onChange={(value) => {
              setCount(value)
              setOffset(0)
            }} />
          {size < total && <Range aria-label="First run in charts" aria-valuetext={runRange}
            min={1} max={total - size + 1} value={start + 1}
            onChange={(event) => setOffset(total - size + 1 - event.currentTarget.valueAsNumber)} />}
          <span>{runRange}</span>
        </div>}
        {mini && <DialogSection title="Mini Evals">
          <p className="insights-note">{data.model} · {data.reasoning} reasoning · {data.speed} requested.
            I use all attempts for success, elapsed time and estimated cost.</p>
          <InsightsChart title="Task success" labels={labels} details={details} percent series={[
            { label: 'Passed', values: points.map(({ quality }) => quality ? metricRatio(quality.passed * 100, quality.samples) : null) }
          ]} />
          <InsightsChart title="Estimated inference cost" labels={labels} details={details} unit=" USD"
            description="Token pricing estimates exclude subscription charges. Missing pricing stays unreported."
            series={[{ label: 'Estimated cost', values: points.map(({ quality }) => quality?.costUSD ?? null) }]} />
          <InsightsChart title="Tool calls" labels={labels} details={details}
            series={[{ label: 'Calls', values: points.map(({ quality }) => quality?.toolCalls ?? null) }]} />
          <InsightsChart title="Median time to first tool input" labels={labels} details={details} unit=" s"
            series={[{ label: 'Time', values: points.map(({ quality }) => metricSeconds(quality?.firstToolMs)) }]} />
          <InsightsChart title="Summed attempt duration" labels={labels} details={details} unit=" s"
            series={[{ label: 'Elapsed', values: points.map(({ quality }) => metricSeconds(quality?.wallMs)) }]} />
        </DialogSection>}
        <DialogSection title="Evaluation trends">
          <InsightsChart title="Evaluation token usage"
            description={hasRanges
              ? 'I show the median of three attempts and their range. Older runs keep their recorded values.'
              : undefined}
            labels={labels} details={details} series={[
            series('Input', 'inputTokens'), series('Baseline input', 'inputTokens', true),
            series('Output', 'outputTokens'), series('Peak input', 'peakInputTokens')
          ]} />
        </DialogSection>
        <DialogSection title="Outcomes, timing and cache">
          <InsightsChart title="Evaluation outcomes" kind="bar" stacked labels={labels} details={details} series={EVALUATION_STATUSES.map((label) => ({
            label, values: points.map(({ outcomes }) => outcomes[label])
          }))} />
          <InsightsChart title="Evaluation cache usage" labels={labels} details={details} kind="bar" stacked={!hasRanges} series={[
            series('Cached input', 'cachedInputTokens'), series('Uncached input', 'uncachedInputTokens')
          ]} />
          {mini && <InsightsChart title="Cache hit rate" labels={labels} details={details} percent
            series={[{ label: 'Cached share', values: points.map(({ quality }) => quality?.cachePercent ?? null) }]} />}
          <InsightsChart title="Evaluation model calls" labels={labels} details={details} series={[
            series('Model calls', 'modelCalls'), series('Baseline calls', 'modelCalls', true),
            series('Failed calls', 'failedCalls')
          ]} />
          <InsightsChart title="Evaluation latency" unit=" s" labels={labels} details={details} series={[
            series(scenario ? 'Scenario duration' : 'Median scenario duration', 'turnLatencyMs'),
            series(scenario ? 'Baseline duration' : 'Baseline median', 'turnLatencyMs', true)
          ]} />
          <InsightsChart title="Foreground and maintenance input" labels={labels} details={details} kind="bar" stacked={!hasRanges} series={[
            series('Foreground', 'foregroundInputTokens'),
            series('Maintenance', 'maintenanceInputTokens')
          ]} />
        </DialogSection>
        <DialogSection padded title="Evaluation runs">
          <DialogSectionTable label="Evaluation runs">
            <thead><tr>
              <th scope="col">Commit date</th><th scope="col">Commit</th>
              {hasRanges && <th scope="col">Input tokens</th>}
              <th scope="col">Source</th><th scope="col">Suite revision</th>
              <th scope="col">Result</th><th scope="col">Samples</th>
            </tr></thead>
            <tbody>{data.rows.map((run) => {
              const point = byRun.get(run.id)

              return <tr key={run.id}>
                <th scope="row" title={`Evaluated ${INSIGHTS_DATE.format(run.recordedAt)}`}>
                  {INSIGHTS_DATE.format(run.committedAt ?? run.recordedAt)}{run.committedAt === undefined && <small>Run date</small>}
                </th>
                <td><code title={run.sha}>{run.sha.slice(0, 12)}</code>
                  {run.baselineSha && <small>Baseline {run.baselineSha.slice(0, 12)}</small>}
                </td>
                {hasRanges && <td>{formatMetric(point?.measured?.inputTokens)}
                  {point?.range && <small>Min–max {formatMetric(point.range.min.inputTokens)}–{formatMetric(point.range.max.inputTokens)}</small>}
                </td>}
                <td>{run.source === 'release' && run.version ? `Leon ${run.version}` : SOURCE_LABELS[run.source ?? 'local']}
                  {run.served && <small>{run.served.join(', ')} · {run.tiers?.join(', ')}</small>}
                  {run.runUrl && <small><a className="inline-link" href={run.runUrl} target="_blank" rel="noreferrer">CI run {run.runId}</a></small>}
                </td>
                <td><code title={run.suiteRevision}>{suiteLabel(run.suiteRevision ?? EVALUATION_UNKNOWN_SUITE)}</code></td>
                <td>{EVALUATION_STATUSES.flatMap((status) => run.outcomes[status]
                  ? [scenario ? status : `${run.outcomes[status]} ${status.toLowerCase()}`] : []).join(' · ')}</td>
                <td>{point?.quality ? `${point.quality.passed}/${run.samples} passed` : run.samples}</td>
              </tr>
            })}</tbody>
          </DialogSectionTable>
          <DialogSectionPagination label="Evaluation run" page={data.page} pages={data.pages} disabled={isFetching}
            onPageChange={(page) => updateQuery({ ...filters, page })} />
        </DialogSection>
      </>}
    </>}
  </div>
}
