import { useState } from 'react'

import { getModelProviderLabel } from '@/data/model-catalog'
import { DialogSection, DialogSectionRow, DialogSectionTable } from '@/components/dialog/dialog-section'
import { Button } from '@/components/button'
import { DropdownPicker } from '@/components/dropdown/dropdown-picker'
import { Input } from '@/components/input'
import type {
  InsightsInterval, UsageSummary, UsageTurnView, InsightsUsage
} from '../../../../../server/src/core/insights/insights-contract'

import { INSIGHTS_DATE, InsightsChart, cacheShare, metricRatio, metricSeconds, formatMetric } from './insights-charts'
import { insightsBucketLabels } from './insights-overview'

const CONTEXT_LABELS = {
  transcript: 'Transcript', system: 'System instructions', tools: 'Tool definitions',
  images: 'Images', compaction: 'Compaction summaries'
} as const

const CONTEXT_COMPARISONS = [
  {
    window: true, label: 'Median window used', unit: '%', records: 'turns', value: (summary: UsageSummary): number | null => summary.medianContextPercent,
    measured: (summary: UsageSummary): number => summary.contextCount, available: (summary: UsageSummary): number => summary.turns
  },
  {
    label: 'Median tokens per turn', unit: '', records: 'turns', value: (summary: UsageSummary): number | null => summary.medianTurnTokens,
    measured: (summary: UsageSummary): number => summary.fullyMeasuredTurns, available: (summary: UsageSummary): number => summary.turns
  },
  {
    label: 'Prompt cache share', unit: '%', records: 'requests', value: cacheShare,
    measured: (summary: UsageSummary): number => summary.cacheComparableCalls, available: (summary: UsageSummary): number => summary.modelCalls
  }
] as const

function ContextPeriodComparison({ current, previous }: { current: UsageSummary, previous: UsageSummary }) {
  return <DialogSectionTable label="Context period comparison">
    <thead><tr><th scope="col">Metric</th><th scope="col">Selected period</th><th scope="col">Previous period</th></tr></thead>
    <tbody>{CONTEXT_COMPARISONS.map((metric) => <tr key={metric.label}>
      <th scope="row">{metric.label}</th>
      {[current, previous].map((summary, index) => <td key={index}>
        {'window' in metric && summary.defaultWindowCount > 0 && '~'}{formatMetric(metric.value(summary), metric.unit)}
        <small>{formatMetric(metric.measured(summary))} of {formatMetric(metric.available(summary))} {metric.records} measured
          {'window' in metric && summary.defaultWindowCount > 0 && ` · ${formatMetric(summary.defaultWindowCount)} with estimated windows`}
        </small>
      </td>)}
    </tr>)}</tbody>
  </DialogSectionTable>
}

function turnModel(turn: UsageTurnView): string {
  return [turn.provider && getModelProviderLabel(turn.provider), turn.model].filter(Boolean).join(' / ') || 'Unknown model'
}

function turnLabel(turn: UsageTurnView, context = false): string {
  const target = context ? turn.context?.contextTarget : undefined
  const model = target ? `${getModelProviderLabel(target.provider)} / ${target.model}` : turnModel(turn)
  return `${INSIGHTS_DATE.format(turn.startedAt)} · ${model}${turn.version ? ` · Leon ${turn.version}` : ''}`
}

function turnTokens(turn: UsageTurnView | undefined): number | null {
  return turn && turn.modelCalls > 0 && turn.meteredCalls === turn.modelCalls
    ? turn.inputTokens + turn.outputTokens : null
}

function usesDefaultWindow(context: UsageTurnView['context']): boolean {
  return context?.contextWindowTokens === undefined && (context?.codexDefaultContextWindowTokens ?? 0) > 0
}

function TurnTable({ turns }: { turns: UsageTurnView[] }) {
  return <DialogSectionTable label="Compared turns">
    <thead><tr>
      <th scope="col">Turn</th><th scope="col">Tokens</th><th scope="col">Cache</th>
      <th scope="col">Duration</th><th scope="col">Calls</th><th scope="col">Context</th>
    </tr></thead>
    <tbody>{turns.map((turn, index) => <tr key={`${turn.startedAt}-${index}`}>
      <th scope="row">{turnLabel(turn)}<small>{turn.outcome}</small></th>
      <td>{formatMetric(turn.tokenReportedCalls > 0 ? turn.inputTokens + turn.outputTokens : null)}
        {turn.tokenReportedCalls > 0 && turn.meteredCalls < turn.modelCalls && <small>Partial</small>}</td>
      <td>{formatMetric(turn.cacheReportedCalls > 0 ? turn.cachedInputTokens : null)}</td>
      <td>{formatMetric(metricSeconds(turn.durationMs), ' s')}</td>
      <td>{turn.modelCalls} model<small>{turn.toolCalls} tool</small></td>
      <td>{usesDefaultWindow(turn.context) && '~'}{formatMetric(turn.context?.contextUsagePercent, '%')}</td>
    </tr>)}</tbody>
  </DialogSectionTable>
}

/**
 * Shows measured window occupancy and the estimated prompt mix of a selected turn.
 */
export function InsightsContextWindow({ usage, interval, changePage }: {
  usage: InsightsUsage
  interval: InsightsInterval
  changePage: (page: number) => void
}) {
  const [selection, setSelection] = useState(0)
  const available = usage.recentTurns.filter((turn) => turn.context)
  const selected = available[selection] ?? available[0]
  const context = selected?.context
  const occupancy = context?.contextUsagePercent ?? null
  const parts = context?.contextTokenBreakdown
  const entries = parts ? Object.entries(parts) as [keyof typeof CONTEXT_LABELS, number][] : []
  const estimatedTokens = entries.reduce((sum, [, tokens]) => sum + tokens, 0)
  const shares = entries.map(([part, tokens]) => ({
    part, tokens, prompt: metricRatio(tokens * 100, estimatedTokens)
  }))

  return <div className="insights-panel">
    <DialogSection title="Context is everything">
      <DialogSectionRow>
        <ContextPeriodComparison current={usage.current} previous={usage.previous} />
      </DialogSectionRow>
      <InsightsChart title="Context occupancy over time" unit="%" labels={insightsBucketLabels(usage, interval)}
        description={usage.current.defaultWindowCount || usage.previous.defaultWindowCount
          ? 'Percentages using a Codex model default are estimates.'
          : `I measured ${formatMetric(usage.current.contextCount)} turns.`}
        details={insightsBucketLabels(usage, interval).map((label, index) =>
          `${label} · ${formatMetric(usage.series[index]?.contextCount)} measured turns`
        )}
        series={[
          { label: 'Median', values: usage.series.map((row) => row.medianContextPercent ?? null) },
          { label: 'p95', values: usage.series.map((row) => row.p95ContextPercent ?? null) },
          { label: 'Previous median', values: usage.series.map((row) => row.previous?.medianContextPercent ?? null), previous: true }
        ]} />
    </DialogSection>
    {selected && context ? <DialogSection title="Inspect a turn">
      <DialogSectionRow className="insights-chart-stack">
        {usage.contextPages > 1 && <div className="insights-actions" aria-label="Context turn pages">
          <Button size="sm" disabled={usage.contextPage === 0} onClick={() => {
            setSelection(0)
            changePage(usage.contextPage - 1)
          }}>Newer turns</Button>
          <span>Page {usage.contextPage + 1} of {usage.contextPages}</span>
          <Button size="sm" disabled={usage.contextPage + 1 >= usage.contextPages}
            onClick={() => {
              setSelection(0)
              changePage(usage.contextPage + 1)
            }}>Older turns</Button>
        </div>}
        <DropdownPicker label="Turn" value={available[selection] ? selection : 0} onChange={setSelection} stretch
          options={available.map((turn, index) => ({ value: index, label: turnLabel(turn, true) }))} />
      </DialogSectionRow>
      <InsightsChart title="Context window used and available" kind="bar" stacked percent unit="%" labels={['Selected turn']}
        description={`${context.contextUsageEstimated ? 'Estimated input' : 'Reported input'} ${formatMetric(context.contextUsedTokens)} tokens · ${usesDefaultWindow(context) ? 'estimated occupancy using the Codex default of' : 'context limit'} ${formatMetric(context.contextWindowTokens ?? context.codexDefaultContextWindowTokens)} tokens.`}
        series={[
          { label: 'Used', values: [occupancy === null ? null : Math.min(occupancy, 100)] },
          { label: 'Available', values: [occupancy === null ? null : Math.max(0, 100 - occupancy)] }
        ]} />
      {shares.length > 0 && <InsightsChart title="Prepared prompt composition" kind="bar" stacked percent
        unit="%" labels={['Selected turn']} description="Estimated input shares."
        series={shares.map(({ part, prompt }) => ({ label: CONTEXT_LABELS[part], values: [prompt] }))} />}
      <DialogSectionRow>
        {shares.length > 0 ? <DialogSectionTable label="Context component breakdown">
          <thead><tr><th scope="col">Context component</th><th scope="col">Estimated tokens</th>
            <th scope="col">Share of prompt</th><th scope="col">Share of window</th></tr></thead>
          <tbody>{shares.map(({ part, tokens, prompt }) => <tr key={part}>
            <th scope="row">{CONTEXT_LABELS[part]}</th><td>{formatMetric(tokens)}</td>
            <td>{formatMetric(prompt, '%')}</td>
            <td>{formatMetric(prompt === null || occupancy === null ? null : prompt * occupancy / 100, '%')}</td>
          </tr>)}</tbody>
        </DialogSectionTable> : <p className="insights-note">I have only the input count for this turn.</p>}
      </DialogSectionRow>
    </DialogSection> : <p className="insights-note">I have no saved context snapshots for this period.</p>}
  </div>
}

type RepeatedGroup = InsightsUsage['repeatedQueries'][number]

function RepeatedComparison({ group }: { group: RepeatedGroup }) {
  const [baselineIndex, setBaselineIndex] = useState(0)
  const turns = [...group.turns].reverse()
  const baseline = turns[baselineIndex]
  const latest = turns.at(-1)
  const baselineTokens = turnTokens(baseline)
  const latestTokens = turnTokens(latest)
  const delta = baselineTokens !== null && latestTokens !== null
    ? metricRatio((latestTokens - baselineTokens) * 100, baselineTokens) : null
  const dates = turns.map((turn) => INSIGHTS_DATE.format(turn.startedAt))
  const details = turns.map((turn) => turnLabel(turn))

  return <div className="insights-panel">
    <div className="insights-field">
      <span>Baseline occurrence</span>
      <DropdownPicker label="Baseline occurrence" value={baselineIndex} onChange={setBaselineIndex} stretch
        options={turns.map((turn, index) => ({ value: index, label: turnLabel(turn) }))} />
    </div>
    <p className="insights-note">
      I found {group.occurrences} matching first turns.
      {delta !== null && ` Latest measured occurrence ${formatMetric(latestTokens)} tokens · baseline ${formatMetric(baselineTokens)} tokens · ${delta > 0 ? '+' : ''}${formatMetric(delta, '%')}.`}
    </p>
    <DialogSection title="Token usage">
      <InsightsChart title="Tokens for the same query" labels={dates} details={details} series={[
        { label: 'Measured input + output', values: turns.map(turnTokens) },
        { label: 'Selected baseline', values: turns.map(() => baselineTokens), previous: true },
        { label: 'Reported cached input', values: turns.map((turn) => turn.cacheReportedCalls ? turn.cachedInputTokens : null) }
      ]} />
    </DialogSection>
    <DialogSection title="Calls, timing and context">
      <InsightsChart title="Latency for the same query" labels={dates} details={details} unit=" s" series={[
        { label: 'Turn duration', values: turns.map((turn) => metricSeconds(turn.durationMs)) },
        { label: 'Selected baseline', values: turns.map(() => metricSeconds(baseline?.durationMs)), previous: true },
        { label: 'First model output', values: turns.map((turn) => metricSeconds(turn.firstOutputMs)) }
      ]} />
      <InsightsChart title="Model and tool calls for the same query" labels={dates} details={details} series={[
        { label: 'Models', values: turns.map((turn) => turn.modelCalls) },
        { label: 'Tools', values: turns.map((turn) => turn.toolCalls) }
      ]} />
      <InsightsChart title="Context occupancy for the same query" labels={dates} details={details} unit="%"
        description={turns.some((turn) => usesDefaultWindow(turn.context))
          ? 'Percentages using a Codex model default are estimates.' : ''}
        series={[
          { label: 'Window used', values: turns.map((turn) => turn.context?.contextUsagePercent ?? null) },
          { label: 'Selected baseline', values: turns.map(() => baseline?.context?.contextUsagePercent ?? null), previous: true }
        ]} />
      <InsightsChart title="Output rate for the same query" labels={dates} details={details} unit=" tok/s"
        description="Includes provider wait time."
        series={[{ label: 'Output rate', values: turns.map((turn) =>
          turnTokens(turn) === null ? null : metricRatio(turn.outputTokens * 1_000, turn.modelDurationMs)
        ) }]} />
      <DialogSectionRow><TurnTable turns={turns} /></DialogSectionRow>
    </DialogSection>
  </div>
}

/**
 * Compares saved first turns with matching wording in this profile.
 */
export function InsightsRepeatedFirstTurns({ usage }: { usage: InsightsUsage }) {
  const [search, setSearch] = useState('')
  const [selection, setSelection] = useState(0)
  const groups = usage.repeatedQueries.filter((group) => group.message.toLowerCase().includes(search.trim().toLowerCase()))
  const selected = groups[selection] ?? groups[0]

  return <div className="insights-panel">
    <p className="insights-note">
      I compare first messages, ignoring case and surrounding spaces.
    </p>
    <div className="insights-filters">
      <label>Find a first-turn query
        <Input ariaLabel="Find a first-turn query" value={search} onChange={(event) => {
          setSearch(event.currentTarget.value)
          setSelection(0)
        }} />
      </label>
      {selected && <div className="insights-field">
        <span>Repeated wording</span>
        <DropdownPicker label="Repeated wording" value={groups[selection] ? selection : 0} onChange={setSelection} stretch
          options={groups.map((group, index) => ({ value: index, label: `${group.message} · ${group.occurrences}` }))} />
      </div>}
    </div>
    {selected ? <RepeatedComparison key={`${selection}-${selected.turns.at(-1)?.startedAt}-${selected.turns.length}`} group={selected} />
      : <p className="insights-note">I didn’t find any repeated first turns in this period.</p>}
  </div>
}
