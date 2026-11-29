import { useState } from 'react'

import { DialogSection } from '@/components/dialog/dialog-section'
import { Button } from '@/components/button'
import { Loader } from '@/components/loader'
import { useInsightsEvaluations } from '@/data/insights'
import { EVALUATION_STATUSES, EVALUATION_UNKNOWN_SUITE, type EvaluationMetrics, type EvaluationQuery }
  from '../../../../../server/src/core/insights/insights-contract'

import { INSIGHTS_DATE, InsightsChart } from './insights-charts'
import { filterOptions, InsightsFilters, InsightsPeriod } from './insights-controls'

const SOURCE_LABELS = { development: 'Development', release: 'Published releases', local: 'Local files' } as const

function suiteLabel(suite: string): string {
  return suite === EVALUATION_UNKNOWN_SUITE ? 'Unrecorded' : suite.slice(0, 12)
}

/**
 * Displays the selected suite or scenario and pages through its checkpoints.
 */
export default function InsightsEvaluations() {
  const [filters, setFilters] = useState<EvaluationQuery>({})
  const { data, isFetching, isPending, isError } = useInsightsEvaluations(filters)
  const points = data?.points ?? []
  const scenario = data?.scenario
  const runsPerCommit = new Map<string, number>()
  for (const { sha } of points) {
    runsPerCommit.set(sha, (runsPerCommit.get(sha) ?? 0) + 1)
  }
  const commitRuns = new Map<string, number>()
  const labels = points.map(({ sha }) => {
    const number = (commitRuns.get(sha) ?? 0) + 1
    commitRuns.set(sha, number)
    return (runsPerCommit.get(sha) ?? 0) > 1 ? `${sha.slice(0, 12)} · ${number}` : sha.slice(0, 12)
  })
  const details = points.map((point, index) =>
    `${INSIGHTS_DATE.format(point.date)} · ${labels[index]} · Suite ${suiteLabel(point.suite)} · ${point.model} / ${point.reasoning}`)
  const series = (label: string, key: keyof EvaluationMetrics, baseline = false) => ({
    label, previous: baseline, values: points.map((point) => {
      const metrics = baseline ? point.baseline : point.measured
      const value = metrics?.[key]
      if (value === undefined) {
        return null
      }
      return key === 'turnLatencyMs' ? value / 1_000 : value
    })
  })

  return <div className="insights-panel" aria-busy={isFetching}>
    {isPending && <Loader size="md" label="Loading evaluations…" />}
    {(isError || data?.refreshFailed) && <p className="insights-note" role="status">
      {data?.rows.length ? 'I’m showing saved evaluations.' : 'I couldn’t load evaluations.'}
    </p>}
    {data && <>
      <InsightsFilters period={<InsightsPeriod days={filters.days ?? 0} allTime change={(days) => {
        setFilters({ ...filters, days: days || undefined, page: undefined })
      }} />} groups={[
        { label: 'Source', value: filters.source ?? '',
          options: [{ value: '', label: 'All sources' }, ...Object.entries(SOURCE_LABELS).map(([value, label]) => ({ value, label }))],
          change: (value) => setFilters({ days: filters.days, source: value as EvaluationQuery['source'] || undefined }) },
        ...(data.models.length ? [
          { label: 'Model', value: data.model, options: filterOptions('All models', data.models),
            change: (value: string) => setFilters({
              days: filters.days, source: filters.source, model: value || undefined
            }) },
          { label: 'Reasoning', value: data.reasoning, options: filterOptions('All reasoning levels', data.reasons),
            change: (value: string) => setFilters({
              days: filters.days, source: filters.source, model: filters.model, reasoning: value || undefined
            }) },
          { label: 'Scenario', value: data.scenario, options: filterOptions('All scenarios', data.scenarios),
            change: (value: string) => setFilters({ ...filters, scenario: value || undefined, page: undefined }) },
          { label: 'Suite revision', value: data.suite, options: [
            { value: '', label: 'All suite revisions' }, ...data.suites.map((value) => ({ value, label: suiteLabel(value) }))
          ], change: (value: string) => setFilters({
            ...filters, suite: value || undefined, scenario: undefined, page: undefined
          }) }
        ] : [])
      ]} />
      {points.length === 0 ? <p className="insights-note">I found no matching evaluations.</p> : <>
        <DialogSection title="Evaluation trends">
          <InsightsChart title="Evaluation token usage" labels={labels} details={details} series={[
            series('Input', 'inputTokens'), series('Baseline input', 'inputTokens', true),
            series('Output', 'outputTokens'), series('Peak input', 'peakInputTokens')
          ]} />
        </DialogSection>
        <DialogSection title="Outcomes, timing and cache">
          <InsightsChart title="Evaluation outcomes" kind="bar" stacked labels={labels} details={details} series={EVALUATION_STATUSES.map((label) => ({
            label, values: points.map(({ outcomes }) => outcomes[label])
          }))} />
          <InsightsChart title="Evaluation cache usage" labels={labels} details={details} kind="bar" stacked series={[
            series('Cached input', 'cachedInputTokens'), series('Uncached input', 'uncachedInputTokens')
          ]} />
          <InsightsChart title="Evaluation model calls" labels={labels} details={details} series={[
            series('Model calls', 'modelCalls'), series('Baseline calls', 'modelCalls', true),
            series('Failed calls', 'failedCalls')
          ]} />
          <InsightsChart title="Evaluation latency" unit=" s" labels={labels} details={details} series={[
            series(scenario ? 'Scenario duration' : 'Median scenario duration', 'turnLatencyMs'),
            series(scenario ? 'Baseline duration' : 'Baseline median', 'turnLatencyMs', true)
          ]} />
          <InsightsChart title="Foreground and maintenance input" labels={labels} details={details} kind="bar" stacked series={[
            series('Foreground', 'foregroundInputTokens'),
            series('Maintenance', 'maintenanceInputTokens')
          ]} />
        </DialogSection>
        <DialogSection padded title="Evaluation runs">
          <div className="insights-table-scroll">
            <table aria-label="Evaluation runs">
              <thead><tr><th scope="col">Commit date</th><th scope="col">Commit</th><th scope="col">Source</th><th scope="col">Suite revision</th>
                <th scope="col">Result</th><th scope="col">Samples</th></tr></thead>
              <tbody>{data.rows.map((run) => <tr key={run.id}>
                <th scope="row" title={`Evaluated ${INSIGHTS_DATE.format(run.recordedAt)}`}>
                  {INSIGHTS_DATE.format(run.committedAt ?? run.recordedAt)}{run.committedAt === undefined && <small>Run date</small>}
                </th>
                <td><code title={run.sha}>{run.sha.slice(0, 12)}</code></td>
                <td>{run.source === 'release' && run.version ? `Leon ${run.version}` : SOURCE_LABELS[run.source ?? 'local']}
                  {run.runUrl && <small><a href={run.runUrl} target="_blank" rel="noreferrer">CI run {run.runId}</a></small>}
                </td>
                <td><code title={run.suiteRevision}>{suiteLabel(run.suiteRevision ?? EVALUATION_UNKNOWN_SUITE)}</code></td>
                <td>{EVALUATION_STATUSES.flatMap((status) => run.outcomes[status]
                  ? [scenario ? status : `${run.outcomes[status]} ${status.toLowerCase()}`] : []).join(' · ')}</td>
                <td>{run.samples}</td>
              </tr>)}</tbody>
            </table>
          </div>
          {data.pages > 1 && <div className="insights-actions" role="group" aria-label="Evaluation run pages">
            <Button size="sm" disabled={isFetching || data.page === 0}
              onClick={() => setFilters({ ...filters, page: data.page - 1 })}>Previous page</Button>
            <span>Page {data.page + 1} of {data.pages}</span>
            <Button size="sm" disabled={isFetching || data.page + 1 === data.pages}
              onClick={() => setFilters({ ...filters, page: data.page + 1 })}>Next page</Button>
          </div>}
        </DialogSection>
      </>}
    </>}
  </div>
}
