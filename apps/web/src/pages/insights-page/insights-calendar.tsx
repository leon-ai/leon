import { useState, type CSSProperties, type ReactNode } from 'react'

import { DialogSection } from '@/components/dialog/dialog-section'
import { Tooltip } from '@/components/tooltip'

import type { UsageDrilldownView } from '@/layout/app-layout/dialog-navigation'
import { Segmented } from '../../../../../aurora/src/v2/components/segmented'
import { UTC_DAY_MS, type UsageDay } from '../../../../../server/src/core/insights/insights-contract'

import { formatMetric } from './insights-charts'
import { UsageBreakdownLink } from './insights-sessions'

const DAYS_PER_WEEK = 7
const ACTIVITY_TITLE = 'Our rhythm'
const MINIMUM_MONTH_LABEL_WEEKS = 3
const CALENDAR_TARGET = 'insights-calendar-link'
const YEAR_RANGE = 365
const INTENSITY_LEVELS = [1, 2, 3, 4] as const
const DAILY_METRICS = [{ value: 'turns', label: 'Turns' }, { value: 'reportedTokens', label: 'Tokens' }] as const
const FULL_DATE = new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeZone: 'UTC' })
const DATE_RANGE = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' })
const MONTH = new Intl.DateTimeFormat(undefined, { month: 'short', timeZone: 'UTC' })
const WEEKDAY = new Intl.DateTimeFormat(undefined, { weekday: 'short', timeZone: 'UTC' })

type CalendarMetric = (typeof DAILY_METRICS)[number]['value']

/**
 * Pairs the activity calendar with the period totals and links each active date to session usage.
 */
export function InsightsCalendar({ days, sessions, open, children }: {
  days: UsageDay[]
  sessions: UsageDrilldownView | undefined
  open: (view: UsageDrilldownView, push?: boolean) => void
  children: ReactNode
}) {
  const [metric, setMetric] = useState<CalendarMetric>('turns')
  const first = days[0]?.day
  if (first === undefined) {
    return <DialogSection title={ACTIVITY_TITLE}>{children}</DialogSection>
  }

  const offset = (new Date(first).getUTCDay() + DAYS_PER_WEEK - 1) % DAYS_PER_WEEK
  const alignedStart = first - offset * UTC_DAY_MS
  const weekCount = Math.ceil((offset + days.length) / DAYS_PER_WEEK)
  const maximum = Math.max(0, ...days.map((day) => day[metric] ?? 0))
  const months = new Map<number, number>()
  for (const [index, { day }] of days.entries()) {
    if (new Date(day).getUTCDate() === 1) {
      months.set(Math.floor((offset + index) / DAYS_PER_WEEK) + 2, day)
    }
  }

  // The range already names the first date, so a short opening month can leave room for the next label.
  const firstMonthColumn = 2
  const firstFullMonthColumn = months.keys().next().value ?? Infinity
  if (firstFullMonthColumn >= firstMonthColumn + MINIMUM_MONTH_LABEL_WEEKS) {
    months.set(firstMonthColumn, first)
  }

  function dayView(day: number): UsageDrilldownView | undefined {
    return sessions && { ...sessions, scope: { ...sessions.scope, days: YEAR_RANGE, calendar: true, interval: 'day', bucket: day } }
  }

  return <DialogSection title={ACTIVITY_TITLE} actions={
    <Segmented label="Activity metric" options={DAILY_METRICS} value={metric}
      onValueChange={(value) => setMetric(value === 'reportedTokens' ? 'reportedTokens' : 'turns')} />
  }>
    <figure className="insights-calendar dialog-section-row" aria-label="Daily activity calendar">
      <div className="insights-calendar-scroll" tabIndex={0} role="region" aria-label="Calendar weeks">
        <Tooltip className="insights-calendar-tooltip" targetSelector={`.${CALENDAR_TARGET}`} position="top" multiline blurOnClick={false}
          message={(target) => target.getAttribute('aria-label') ?? ''}>
          <span className="insights-calendar-grid" style={{ '--calendar-weeks': weekCount } as CSSProperties}>
            {[0, 2, 4].map((row) => <span key={row} className="insights-calendar-axis" aria-hidden="true" data-weekday
              style={{ gridColumn: 1, gridRow: row + 2 }}>{WEEKDAY.format(alignedStart + row * UTC_DAY_MS)}</span>)}
            {[...months].map(([column, day]) => <span key={column} className="insights-calendar-axis" aria-hidden="true"
              data-last-week={column === weekCount + 1 || undefined} style={{ gridColumn: column, gridRow: 1 }}>{MONTH.format(day)}</span>)}
            {days.map((day, index) => {
              const offsetIndex = offset + index
              const value = day[metric]
              const unavailable = day.turns > 0 && value === null
              const intensity = value && maximum ? Math.ceil(value / maximum * INTENSITY_LEVELS.length) : 0
              const date = FULL_DATE.format(day.day)
              const target = day.turns > 0 ? dayView(day.day) : undefined
              const measurement = metric === 'turns' ? `${formatMetric(value)} ${value === 1 ? 'turn' : 'turns'}`
                : unavailable ? 'Tokens unavailable' : `${formatMetric(value ?? 0)} tokens`
              const label = `${date} · ${measurement}`
              const square = <span className="insights-calendar-square" data-intensity={intensity}
                data-unavailable={unavailable || undefined} aria-hidden="true" />

              return <span className="insights-calendar-day" key={day.day} style={{
                gridColumn: Math.floor(offsetIndex / DAYS_PER_WEEK) + 2, gridRow: offsetIndex % DAYS_PER_WEEK + 2
              }}>
                {target ? <UsageBreakdownLink view={target} open={open} className={CALENDAR_TARGET} label={label}>{square}</UsageBreakdownLink>
                  : <span className={CALENDAR_TARGET} aria-label={label} role="img">{square}</span>}
              </span>
            })}
          </span>
        </Tooltip>
      </div>
      <figcaption className="insights-calendar-legend" aria-label="Calendar intensity">
        <span>Less</span>
        {[0, ...INTENSITY_LEVELS].map((level) => <span key={level} className="insights-calendar-square"
          data-intensity={level} aria-hidden="true" />)}
        <span>More</span>
        {metric === 'reportedTokens' && days.some((day) => day.turns > 0 && day.reportedTokens === null) && <>
          <span className="insights-calendar-square" data-unavailable aria-hidden="true" /><span>Count unavailable</span>
        </>}
        <span className="insights-calendar-range">{DATE_RANGE.formatRange(first, days.at(-1)?.day ?? first)}</span>
      </figcaption>
    </figure>
    {children}
  </DialogSection>
}
