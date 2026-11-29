import { useState } from 'react'

import { getModelProviderLabel } from '@/data/model-catalog'
import { Button } from '@/components/button'
import { DialogSectionRow } from '@/components/dialog/dialog-section'
import { DropdownPicker } from '@/components/dropdown/dropdown-picker'
import { Segmented } from '../../../../../aurora/src/v2/components/segmented'
import { Tabs } from '../../../../../aurora/src/v2/components/tabs'
import type {
  UsageBreakdown, UsageChartPage, UsageModelActivity, UsageRequestChanges, UsageToolCall
} from '../../../../../server/src/core/insights/insights-contract'
import { formatMetric, INSIGHTS_DATE, InsightsChart, metricSeconds } from './insights-charts'

const REQUEST_INPUT_LABELS: Readonly<Record<string, string>> = {
  system: 'System instructions', tools: 'Tool schemas', options: 'Request options', history: 'Conversation history'
}
const TOOL_METRICS = [
  { value: 'duration', label: 'Duration' }, { value: 'output', label: 'Saved output' }
] as const
type ToolMetric = (typeof TOOL_METRICS)[number]['value']
const CHART_TEXT_LINE_LENGTH = 34

/**
 * Describes changes observed between provider requests without inferring a cause for a cache miss.
 */
export function describeRequestChanges({ changedInputs, toolChanges }: UsageRequestChanges): string {
  return changedInputs.map((input) => {
    const label = REQUEST_INPUT_LABELS[input] ?? input
    if (input !== 'tools' || !toolChanges) {
      return label
    }

    const details = [
      toolChanges.added ? `${formatMetric(toolChanges.added)} added` : '',
      toolChanges.removed ? `${formatMetric(toolChanges.removed)} removed` : '',
      toolChanges.modified ? `${formatMetric(toolChanges.modified)} edited` : '',
      toolChanges.reordered ? 'reordered' : ''
    ].filter(Boolean).join(', ')

    return details ? `${label} (${details})` : label
  }).join(' · ')
}

function chartHint(text: string): string {
  const characters = Array.from(text.replaceAll(/\s+/g, ' ').trim())
  const lines: string[] = []
  for (let offset = 0; offset < Math.min(characters.length, CHART_TEXT_LINE_LENGTH * 3); offset += CHART_TEXT_LINE_LENGTH) {
    lines.push(characters.slice(offset, offset + CHART_TEXT_LINE_LENGTH).join(''))
  }

  return `${lines.join('\n')}${characters.length > CHART_TEXT_LINE_LENGTH * 3 ? '…' : ''}`
}

function ChartWindow({ window, label, changePage, pending }: {
  window: UsageChartPage<unknown>
  label: string
  changePage: (page: number) => void
  pending: boolean
}) {
  return window.pages > 1 && <DialogSectionRow className="insights-actions insights-chart-window" role="navigation"
    aria-label={`${label} chart navigation`}>
    <Button size="sm" variant="secondary" disabled={pending || window.page === 0} onClick={() => changePage(window.page - 1)}>
      Earlier {label.toLowerCase()}
    </Button>
    <span>{label} {formatMetric(window.offset + 1)}–{formatMetric(window.offset + window.items.length)} of {formatMetric(window.total)}</span>
    <Button size="sm" variant="secondary" disabled={pending || window.page + 1 === window.pages}
      onClick={() => changePage(window.page + 1)}>Later {label.toLowerCase()}</Button>
  </DialogSectionRow>
}

function RequestChart({ requests, changePage, pending, selectedId, select }: {
  requests: UsageChartPage<UsageModelActivity>
  changePage: (page: number) => void
  pending: boolean
  selectedId: string | undefined
  select: (id: string | undefined) => void
}) {
  const selectedIndex = Math.max(0, requests.items.findIndex((request) => request.id === selectedId))
  const selected = requests.items[selectedIndex]
  const changes = selected?.requestChanges ? describeRequestChanges(selected.requestChanges) : ''

  return <>
    <InsightsChart title="Input and cache use by request" dataTable={false}
      description="Cached input is part of input."
      labels={requests.items.map((_, index) => String(requests.offset + index + 1))}
      details={requests.items.map((request, index) =>
        `Request ${requests.offset + index + 1} · ${(request.phase ?? request.purpose).replaceAll('-', ' ')}`)}
      series={[
        { label: 'Total input', values: requests.items.map(({ inputTokens }) => inputTokens) },
        { label: 'Cached input', values: requests.items.map(({ cachedInputTokens }) => cachedInputTokens) }
      ]} activePoint={selectedIndex} selectPoint={(index) => select(requests.items[index]?.id)} />
    <ChartWindow window={requests} label="Requests" changePage={changePage} pending={pending} />
    {selected && <DialogSectionRow className="insights-request-selection">
      <div className="insights-field">
        <span>Model request</span>
        <DropdownPicker label="Model request" value={selected.id} onChange={select} stretch
          options={requests.items.map((request, index) => ({
            value: request.id, label: `Request ${requests.offset + index + 1} · ${(request.phase ?? request.purpose).replaceAll('-', ' ')}`
          }))} />
      </div>
      <div aria-live="polite" className="insights-note">
        <p>{getModelProviderLabel(selected.provider)} / {selected.model} · {selected.outcome}</p>
        <p>{formatMetric(selected.inputTokens)} input · {formatMetric(selected.cachedInputTokens)} cached</p>
        {changes && <p>I recorded changes to {changes.charAt(0).toLowerCase() + changes.slice(1)}.</p>}
      </div>
    </DialogSectionRow>}
  </>
}

function ToolChart({ duration, output, metric, changeMetric }: {
  duration: UsageToolCall[]
  output: UsageToolCall[]
  metric: ToolMetric
  changeMetric: (metric: ToolMetric) => void
}) {
  const showDuration = metric === 'duration'
  const tools = showDuration ? duration : output
  const useSeconds = (duration[0]?.durationMs ?? 0) >= 1_000
  const unit = showDuration ? useSeconds ? ' s' : ' ms' : ' B'

  return <>
    <InsightsChart title={showDuration ? 'Time spent in tools' : 'Saved tool output'} kind="bar" horizontal dataTable={false}
      labels={tools.map(({ name }) => name.split('.').at(-1) ?? name)} details={tools.map(({ name }) => chartHint(name))}
      unit={unit} series={[{ label: showDuration ? 'Duration' : 'Saved output',
        values: tools.map((tool) => showDuration
          ? useSeconds ? metricSeconds(tool.durationMs) : tool.durationMs
          : tool.savedOutputBytes) }]} />
    {duration.length > 0 && output.length > 0 && <DialogSectionRow>
      <Segmented label="Tool metric" options={TOOL_METRICS} value={metric}
        onValueChange={(value) => changeMetric(value === 'duration' ? 'duration' : 'output')} />
    </DialogSectionRow>}
  </>
}

function TurnUsageCharts({ data, changePage, pending }: {
  data: Extract<UsageBreakdown, { level: 'turn' }>
  changePage: (page: number) => void
  pending: boolean
}) {
  const [selectedId, select] = useState<string>()
  const [metric, changeMetric] = useState<ToolMetric>(data.chartToolDuration.length ? 'duration' : 'output')

  return <div className="insights-turn-view">
    <Tabs label="Turn activity views" defaultValue="requests" items={[
      { value: 'requests', label: 'Model requests',
        content: <RequestChart requests={data.chartRequests} changePage={changePage} pending={pending}
          selectedId={selectedId} select={select} /> },
      { value: 'tools', label: 'Tools', content: <ToolChart duration={data.chartToolDuration}
        output={data.chartToolOutput} metric={metric} changeMetric={changeMetric} /> }
    ]} />
  </div>
}

/**
 * Shows the relevant measurements at each drill-down level before exposing exact records.
 */
export function UsageBreakdownCharts({ data, selectItem, changePage, pending }: {
  data: Exclude<UsageBreakdown, { level: 'missing' }>
  selectItem: (id: string) => void
  changePage: (page: number) => void
  pending: boolean
}) {
  if (data.level === 'sessions') {
    const { chartSessions, sessionCount } = data
    return <InsightsChart title="Input tokens by session" kind="bar" horizontal dataTable={false}
      {...(sessionCount > chartSessions.length ? { description: `Top ${chartSessions.length} of ${sessionCount} sessions.` } : {})}
      labels={chartSessions.map(({ title }) => title)} details={chartSessions.map((row) =>
        `${chartHint(row.title)}\nCached input  ${formatMetric(row.cacheReportedCalls ? row.cachedInputTokens : null)}`)}
      series={[{ label: 'Input tokens', values: chartSessions.map((row) => row.tokenReportedCalls ? row.inputTokens : null) }]}
      selectPoint={(index) => {
        const row = chartSessions[index]
        if (row) {
          selectItem(row.key)
        }
      }} />
  }

  if (data.level === 'session') {
    const { chartTurns } = data
    return <>
      <InsightsChart title="Input tokens by turn" kind="bar" dataTable={false}
        labels={chartTurns.items.map((_, index) => String(chartTurns.offset + index + 1))}
        details={chartTurns.items.map((row) => `${INSIGHTS_DATE.format(row.startedAt)}${row.prompt ? `\n${chartHint(row.prompt)}` : ''}`)}
        series={[{ label: 'Input tokens', values: chartTurns.items.map((row) => row.tokenReportedCalls ? row.inputTokens : null) }]}
        selectPoint={(index) => {
          const row = chartTurns.items[index]
          if (row) {
            selectItem(row.id)
          }
        }} />
      <ChartWindow window={chartTurns} label="Turns" changePage={changePage} pending={pending} />
    </>
  }

  return <TurnUsageCharts data={data} changePage={changePage} pending={pending} />
}
