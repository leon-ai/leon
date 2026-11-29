import { Link } from '@tanstack/react-router'
import { Fragment, type ReactNode } from 'react'

import { getModelProviderLabel } from '@/data/model-catalog'
import { DialogSection } from '@/components/dialog/dialog-section'
import { Button } from '@/components/button'
import { Icon } from '@/components/icon'
import { Loader } from '@/components/loader'
import { useUsageBreakdown } from '@/data/insights'
import { usageDrilldownTarget, type UsageDrilldownView } from '@/layout/app-layout/dialog-navigation'
import {
  DEFAULT_INSIGHTS_DAYS, type UsageActivity, type UsageBreakdown, type UsageBreakdownTurn, type UsageTotals
} from '../../../../../server/src/core/insights/insights-contract'
import { formatMetric, INSIGHTS_DATE, metricRatio, metricSeconds } from './insights-charts'
import { filterOptions, InsightsFilters, InsightsPeriod } from './insights-controls'
import { describeRequestChanges, UsageBreakdownCharts } from './insights-usage-charts'

const PERIOD_DATE = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' })
const UTC_TIME = new Intl.DateTimeFormat(undefined, { timeStyle: 'medium', timeZone: 'UTC' })

type NavigateUsage = (view: UsageDrilldownView, push?: boolean) => void

/**
 * Opens usage inside the dialog on a regular click and keeps a shareable browser link.
 */
export function UsageBreakdownLink({ view, open, children, className = 'insights-link', label }: {
  view: UsageDrilldownView
  open: NavigateUsage
  children: ReactNode
  className?: string
  label?: string
}) {
  return <Link {...usageDrilldownTarget(view)} className={className} aria-label={label} onClick={(event) => {
    if (event.button === 0 && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
      event.preventDefault()
      open(view, true)
    }
  }}>{children}</Link>
}

function UsageCells({ totals }: { totals: UsageTotals }) {
  return <>
    <td>{formatMetric(totals.tokenReportedCalls ? totals.inputTokens : null)}</td>
    <td>{formatMetric(totals.cacheReportedCalls ? totals.cachedInputTokens : null)}</td>
    <td>{formatMetric(totals.tokenReportedCalls ? totals.outputTokens : null)}</td>
    <td>{formatMetric(totals.modelCalls)}</td>
  </>
}

function UsageColumns() {
  return <><th scope="col">Input</th><th scope="col">Cached input</th><th scope="col">Output</th>
    <th scope="col">Model attempts</th></>
}

function displayTurn(turn: UsageBreakdownTurn): string {
  return turn.prompt ?? `Turn on ${INSIGHTS_DATE.format(turn.startedAt)}`
}

function ActivityRow({ row, savedToolOutputBytes }: { row: UsageActivity, savedToolOutputBytes: number }) {
  const cacheShare = row.kind === 'model' && row.cachedInputTokens !== null && row.inputTokens !== null &&
    row.cachedInputTokens <= row.inputTokens ? metricRatio(row.cachedInputTokens * 100, row.inputTokens) : null
  const toolOutputShare = row.kind === 'tool' && row.savedOutputBytes !== null
    ? metricRatio(row.savedOutputBytes * 100, savedToolOutputBytes) : null
  const requestChanges = row.kind === 'model' && row.requestChanges ? describeRequestChanges(row.requestChanges) : ''

  return <tr>
    <th scope="row">{row.kind === 'model' ? (row.phase ?? row.purpose).replaceAll('-', ' ') : row.name}
      <small>{row.kind === 'model' ? `${getModelProviderLabel(row.provider)} / ${row.model}` : 'Tool call'}</small>
      {requestChanges && <small>Request changes · {requestChanges}</small>}
    </th>
    <td>{row.startedAt === null ? '—' : UTC_TIME.format(row.startedAt)}</td>
    <td>{row.outcome}</td>
    <td>{formatMetric(metricSeconds(row.durationMs), ' s')}</td>
    <td>{formatMetric(row.kind === 'model' ? row.inputTokens : null)}</td>
    <td>{formatMetric(row.kind === 'model' ? row.cachedInputTokens : null)}
      {cacheShare !== null && <small>{formatMetric(cacheShare, '%')}</small>}
    </td>
    <td>{formatMetric(row.kind === 'model' ? row.outputTokens : null)}</td>
    <td>{formatMetric(row.kind === 'tool' ? row.savedOutputBytes : null, ' B')}
      {toolOutputShare !== null && <small>{formatMetric(toolOutputShare, '%')}</small>}
    </td>
  </tr>
}

function UsageDetails({ data, view, open, pending }: {
  data: Exclude<UsageBreakdown, { level: 'missing' }>
  view: UsageDrilldownView
  open: NavigateUsage
  pending: boolean
}) {
  const parent: UsageDrilldownView = { kind: 'insights', tab: 'sessions', scope: view.scope,
    ...(view.session === undefined ? {} : { session: view.session }) }
  const periodTotal = data.level === 'sessions' ? data.totals.inputTokens : 0

  return <DialogSection padded title="Usage details">
    {data.level === 'sessions' && <div className="insights-table-scroll"><table aria-label="Usage by session">
      <thead><tr><th scope="col">Session</th><UsageColumns /><th scope="col">Turns</th>
        <th scope="col">Tool calls</th><th scope="col">Share of input</th></tr></thead>
      <tbody>{data.sessions.map((row) => <tr key={row.key}>
        <th scope="row"><UsageBreakdownLink view={{ ...parent, session: row.key }} open={open}>
          {row.title}
        </UsageBreakdownLink></th>
        <UsageCells totals={row} /><td>{formatMetric(row.turns)}</td><td>{formatMetric(row.toolCalls)}</td>
        <td>{formatMetric(metricRatio(row.inputTokens * 100, periodTotal), '%')}</td>
      </tr>)}</tbody>
    </table></div>}
    {data.level === 'session' && <div className="insights-table-scroll"><table aria-label="Usage by turn">
      <thead><tr><th scope="col">Turn</th><th scope="col">Outcome</th><UsageColumns />
        <th scope="col">Tool calls</th><th scope="col">Duration</th></tr></thead>
      <tbody>{data.turns.map((row) => <tr key={row.id}>
        <th scope="row"><UsageBreakdownLink view={{ ...parent, turn: row.id }} open={open}>
          {displayTurn(row)}
        </UsageBreakdownLink><small>{INSIGHTS_DATE.format(row.startedAt)}</small></th>
        <td>{row.outcome}</td><UsageCells totals={row} /><td>{formatMetric(row.toolCalls)}</td>
        <td>{formatMetric(metricSeconds(row.durationMs), ' s')}</td>
      </tr>)}</tbody>
      <tfoot><tr><th scope="row">Session total</th><td /><UsageCells totals={data.session} />
        <td>{formatMetric(data.session.toolCalls)}</td><td /></tr></tfoot>
    </table></div>}
    {data.level === 'turn' && <>
      <div className="insights-table-scroll"><table aria-label="Turn totals">
        <thead><tr><th scope="col">Usage</th><UsageColumns /><th scope="col">Tool calls</th></tr></thead>
        <tbody><tr><th scope="row">Turn total</th><UsageCells totals={data.turn} />
          <td>{formatMetric(data.turn.toolCalls)}</td></tr></tbody>
      </table></div>
      {data.savedToolCalls < data.turn.toolCalls && <p className="insights-note">
        I saved details for {formatMetric(data.savedToolCalls)} of {formatMetric(data.turn.toolCalls)} tool calls.
      </p>}
      {data.activity.length === 0 ? <p className="insights-empty">I have no activity for this turn.</p>
        : <div className="insights-table-scroll"><table aria-label="Turn activity">
          <thead><tr><th scope="col">Activity</th><th scope="col">Start (UTC)</th><th scope="col">Outcome</th>
            <th scope="col">Duration</th><th scope="col">Input</th><th scope="col">Cached input</th>
            <th scope="col">Output</th><th scope="col">Saved tool output</th></tr></thead>
          <tbody>{data.activity.map((row) => <ActivityRow key={`${row.kind}-${row.id}`} row={row}
            savedToolOutputBytes={data.savedToolOutputBytes} />)}</tbody>
        </table></div>}
    </>}
    {data.pages > 1 && <div className="insights-actions">
      <Button size="sm" variant="secondary" disabled={pending || data.page === 0} onClick={() => {
        open({ ...view, page: data.page - 1 })
      }}>Previous page</Button>
      <span>Page {data.page + 1} of {data.pages}</span>
      <Button size="sm" variant="secondary" disabled={pending || data.page + 1 === data.pages} onClick={() => {
        open({ ...view, page: data.page + 1 })
      }}>Next page</Button>
    </div>}
  </DialogSection>
}

/**
 * Displays one level at a time so older conversations and long turns stay easy to browse.
 */
export function InsightsSessions({ view, open }: { view: UsageDrilldownView, open: NavigateUsage }) {
  const { session, turn, page, chartPage, scope } = view
  const query = useUsageBreakdown({ ...scope, ...(session === undefined ? {} : { session }),
    ...(turn === undefined ? {} : { turn }), ...(page ? { page } : {}), ...(chartPage ? { chartPage } : {}) })
  const data = query.data
  const pinnedScope = data ? { ...scope, through: data.through } : scope
  const root: UsageDrilldownView = { kind: 'insights', tab: 'sessions', scope: pinnedScope }
  const sessionView = session === undefined ? root : { ...root, session }
  const title = data?.level === 'session' || data?.level === 'turn' ? data.session.title : undefined
  const conversationId = data?.level === 'session' || data?.level === 'turn'
    ? data.session.conversationAvailable ? data.session.sessionId : null : null
  const models = data?.level === 'sessions' ? data.models : []
  const providers = [...new Set([...models.map(({ provider }) => provider), scope.provider ?? ''])].sort()
  const modelNames = [...new Set([...models.filter(({ provider }) => !scope.provider || scope.provider === provider)
    .map(({ model }) => model), scope.model ?? ''])].sort()

  return <section className="insights-panel insights-sessions" aria-label="Session usage">
    {session === undefined ? <InsightsFilters
      period={<InsightsPeriod days={scope.days ?? DEFAULT_INSIGHTS_DAYS} change={(days) => {
        const period = { ...scope, days }
        delete period.bucket
        delete period.through
        delete period.calendar
        open({ ...root, scope: period })
      }} />}
      groups={[
        { label: 'Provider', value: scope.provider ?? '', options: filterOptions('All providers', providers.filter(Boolean), getModelProviderLabel),
          change: (value) => open({ ...root, scope: { ...pinnedScope, provider: value, model: '' } }) },
        { label: 'Model', value: scope.model ?? '', options: filterOptions('All models', modelNames.filter(Boolean)),
          change: (value) => open({ ...root, scope: { ...pinnedScope, model: value } }) }
      ]} /> : <div className="insights-session-nav">
      <nav className="insights-breadcrumb" aria-label="Usage breadcrumb">
        <UsageBreakdownLink view={root} open={open}>Sessions</UsageBreakdownLink>
        {turn !== undefined && <>
          <Icon name="arrow-right-s-line" />
          <UsageBreakdownLink view={sessionView} open={open}>{title ?? 'Session'}</UsageBreakdownLink>
        </>}
      </nav>
      {conversationId && <Link to="/session/$sessionId" params={{ sessionId: conversationId }} className="insights-link">
        Open conversation
      </Link>}
    </div>}
    {query.isPending && <Loader size="md" label="Loading usage…" />}
    {query.isError && <Button size="sm" onClick={() => void query.refetch()}>Retry loading session usage</Button>}
    {data?.level === 'missing' && <p className="insights-empty">No matching activity.</p>}
    {data?.level === 'sessions' && data.sessionCount === 0 && <p className="insights-empty">No turns in this period.</p>}
    {data && data.level !== 'missing' && <header className="insights-session-heading">
      {data.level === 'session' && <h2>{data.session.title}</h2>}
      {data.level === 'turn' && <>
        <h2>{displayTurn(data.turn)}</h2>
        <p className="insights-note">{INSIGHTS_DATE.format(data.turn.startedAt)} · {data.turn.outcome} · {formatMetric(metricSeconds(data.turn.durationMs), ' s')}</p>
      </>}
      <div className="insights-actions">
        <p className="insights-note">{PERIOD_DATE.formatRange(data.from, Math.max(data.from, data.until - 1))} UTC · Foreground agent usage</p>
        {scope.bucket !== undefined && session === undefined && <Button size="sm" variant="secondary" onClick={() => {
          const period = { ...pinnedScope }
          delete period.bucket
          open({ ...root, scope: period })
        }}>Show whole period</Button>}
      </div>
      {(scope.provider || scope.model) && <p className="insights-note">
        {scope.model || getModelProviderLabel(scope.provider ?? '')} · Time and tools include the whole turn.
      </p>}
    </header>}
    {data && data.level !== 'missing' && (data.level !== 'sessions' || data.sessionCount > 0) &&
      <Fragment key={JSON.stringify([session, turn])}>
        <DialogSection title={data.level === 'turn' ? 'Turn activity' : 'Usage'}>
          <UsageBreakdownCharts data={data} pending={query.isPlaceholderData}
            changePage={(chartPage) => open({ ...view, scope: pinnedScope, chartPage })}
            selectItem={(id) => open(data.level === 'session' ? { ...sessionView, turn: id } : { ...root, session: id }, true)} />
        </DialogSection>
        <UsageDetails data={data} view={{ ...view, scope: pinnedScope }} open={open} pending={query.isPlaceholderData} />
      </Fragment>}
  </section>
}
