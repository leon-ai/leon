import { useQuery } from '@tanstack/react-query'
import { lazyRouteComponent, Link } from '@tanstack/react-router'
import { Suspense, useLayoutEffect, useRef, useState } from 'react'

import { getModelProviderLabel } from '@/data/model-catalog'
import { Button } from '@/components/button'
import { DropdownPicker } from '@/components/dropdown/dropdown-picker'
import { Icon, PULSE_ICON_NAME, resolveIconName } from '@/components/icon'
import { DelayedLoader } from '@/components/loader'
import { ScrollContainer } from '@/components/scroll-container/scroll-container'
import { ScrollList } from '@/components/scroll-list'
import { DEFAULT_USAGE_FILTERS, breakdownOptions, prefetchOverview, pulseOptions, usageOptions } from '@/data/insights'
import { useProfile } from '@/data/profile'
import { prefetchDialogQuery } from '@/query-client'
import { useDialogIntent } from '@/layout/app-layout/dialog-intent'
import {
  INSIGHTS_TABS, usageDrilldownTarget, type DialogView, type InsightsTab, type UsageDrilldownView
} from '@/layout/app-layout/dialog-navigation'
import { INSIGHTS_INTERVALS, type InsightsInterval } from '../../../../../server/src/core/insights/insights-contract'

import { filterOptions, InsightsFilters, InsightsPeriod } from './insights-controls'
import { InsightsOverview } from './insights-overview'
import { InsightsPulse } from './insights-pulse'
import { InsightsSessions } from './insights-sessions'
import { InsightsStory } from './insights-story'
import { InsightsContextWindow, InsightsRepeatedFirstTurns } from './insights-turns'

import './insights-page.sass'

const InsightsEvaluations = lazyRouteComponent(() => import('./insights-evaluations'))

const INTERVAL_LABELS = {
  day: 'Daily', week: 'Weekly', month: 'Monthly'
} as const

const SECTIONS = {
  overview: { label: 'Overview', icon: 'trend-chart-line' },
  sessions: { label: 'Sessions', icon: 'chat-smile-2-line' },
  'context-window': { label: 'Context window', icon: 'database-2-line' },
  'repeated-queries': { label: 'Repeated first turns', icon: 'refresh-line' },
  pulse: { label: 'Pulse', icon: PULSE_ICON_NAME },
  evaluations: { label: 'Evaluations', icon: 'list-check-line' }
} as const

/**
 * Shares the routed dialog layout while loading activity only for the selected view.
 */
export function Insights({ view, open }: {
  view: Extract<DialogView, { kind: 'insights' }>
  open: (next: DialogView, push?: boolean) => void
}) {
  const { tab } = view
  const profile = useProfile()
  const intent = useDialogIntent()
  const [days, setDays] = useState(DEFAULT_USAGE_FILTERS.days)
  const [interval, setInterval] = useState<InsightsInterval>(DEFAULT_USAGE_FILTERS.interval)
  const [provider, setProvider] = useState(DEFAULT_USAGE_FILTERS.provider)
  const [model, setModel] = useState(DEFAULT_USAGE_FILTERS.model)
  const [contextPage, setContextPage] = useState(DEFAULT_USAGE_FILTERS.contextPage)
  const content = useRef<HTMLDivElement>(null)
  const session = view.tab === 'sessions' ? view.session : undefined
  const turn = view.tab === 'sessions' ? view.turn : undefined
  const filters = { days, interval, provider, model, contextPage }
  const options = usageOptions(profile, tab, filters)
  const showUsage = options.enabled === true
  const query = useQuery(options)
  const usage = query.data
  const models = (tab === 'context-window' ? usage?.contextModels : usage?.calendarModels ?? usage?.models) ?? []
  const providerNames = [...new Set([...models.map((row) => row.provider), provider])].filter(Boolean)
  const modelNames = [...new Set([...models.filter((row) => !provider || provider === row.provider)
    .map((row) => row.model), model])].filter(Boolean)
  const sessions: UsageDrilldownView = { kind: 'insights', tab: 'sessions', scope: {
    days, interval, ...(provider ? { provider } : {}), ...(model ? { model } : {})
  } }

  useLayoutEffect(() => {
    content.current?.scrollTo({ top: 0 })
  }, [tab, session, turn])

  function prepare(section: InsightsTab): void {
    if (!profile || section === tab) {
      return
    }
    switch (section) {
      case 'overview':
        prefetchOverview(profile, filters)
        break
      case 'sessions':
        prefetchDialogQuery(breakdownOptions(profile, sessions.scope))
        break
      case 'pulse':
        prefetchDialogQuery(pulseOptions(profile, 0))
        break
      case 'evaluations':
        // Reading evaluations can refresh the public index. Wait for selection.
        void InsightsEvaluations.preload?.()
        break
      default:
        prefetchDialogQuery(usageOptions(profile, section, filters))
    }
  }

  function selectSection(section: InsightsTab): void {
    if (section === tab) {
      return
    }

    if (section === 'sessions') {
      open(sessions, true)
    } else {
      open({ kind: 'insights', tab: section })
    }
  }

  return <div className="routed-dialog-layout">
    <div className="routed-dialog-sidebar">
      <ScrollList className="routed-dialog-navigation" aria-label="Insights navigation">
        <nav className="routed-dialog-nav" aria-label="Insights">{INSIGHTS_TABS.map((section) => {
          const { label, icon } = SECTIONS[section]
          const target = section === 'sessions' ? usageDrilldownTarget(sessions) : {
            to: '/insights/$tab' as const, params: { tab: section }
          }

          return <Link key={section} {...target} {...intent(() => prepare(section))} className={`menu-item${section === tab ? ' menu-item-active' : ''}`}
            aria-current={section === tab ? 'page' : undefined} onClick={(event) => {
              if (event.button === 0 && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
                event.preventDefault()
                selectSection(section)
              }
            }}>
            <Icon name={icon} className="menu-item-icon" /><span className="menu-item-label">{label}</span>
          </Link>
        })}</nav>
      </ScrollList>
      <div className="routed-dialog-section-picker">
        <DropdownPicker label="Insights section" value={tab} stretch onChange={selectSection}
          options={INSIGHTS_TABS.map((section) => ({ value: section, label: SECTIONS[section].label,
            iconName: resolveIconName(SECTIONS[section].icon) }))} />
      </div>
    </div>
    <ScrollContainer scrollRef={content} viewportClassName="routed-dialog-content" role="region" tabIndex={0} aria-label={SECTIONS[tab].label}>
      <div className="insights-usage">
        {tab === 'overview' && <InsightsStory />}
        {showUsage && <>
          <InsightsFilters key={tab}
            period={<InsightsPeriod days={days} change={(nextDays) => {
              setDays(nextDays)
              setContextPage(0)
            }} />}
            groups={[
              { label: 'Interval', value: interval, clearValue: 'day',
                options: INSIGHTS_INTERVALS.map((value) => ({ value, label: INTERVAL_LABELS[value] })),
                change: (value) => setInterval(INSIGHTS_INTERVALS.find((option) => option === value) ?? 'day') },
              { label: 'Provider', value: provider, options: filterOptions('All providers', providerNames, getModelProviderLabel),
                change: (value) => {
                  setProvider(value)
                  setModel('')
                  setContextPage(0)
                } },
              { label: 'Model', value: model, options: filterOptions('All models', modelNames),
                change: (value) => {
                  setModel(value)
                  setContextPage(0)
                } }
            ]} />
          {query.isPending && <DelayedLoader size="md" label="Loading activity…" />}
          {query.isPlaceholderData && <p role="status" className="insights-note">Updating…</p>}
          {query.isError && <Button size="sm" onClick={() => void query.refetch()}>Retry loading activity</Button>}
        </>}
        {tab === 'overview' && usage && <InsightsOverview usage={usage} interval={interval} provider={provider} model={model}
          {...(query.isPlaceholderData ? {} : { sessions })} open={open} />}
        {tab === 'sessions' && <InsightsSessions view={view} open={open} />}
        {tab === 'context-window' && usage && <InsightsContextWindow key={`${provider}-${model}`}
          usage={usage} interval={interval} changePage={setContextPage} />}
        {tab === 'repeated-queries' && usage && !query.isPlaceholderData && <InsightsRepeatedFirstTurns usage={usage} />}
        {tab === 'pulse' && <InsightsPulse />}
        {tab === 'evaluations' &&
          <Suspense fallback={<DelayedLoader size="md" label="Loading evaluations…" />}><InsightsEvaluations /></Suspense>}
      </div>
    </ScrollContainer>
  </div>
}
