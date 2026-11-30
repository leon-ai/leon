const SECOND_MS = 1_000
const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS
const YEAR_MS = 365.25 * DAY_MS
const ELAPSED_DATE_UNITS = [
  { duration: YEAR_MS, unit: 'year' },
  { duration: DAY_MS, unit: 'day' },
  { duration: HOUR_MS, unit: 'hour' },
  { duration: MINUTE_MS, unit: 'minute' }
] as const
const ELAPSED_DATE_FORMATTER = new Intl.RelativeTimeFormat('en')
const COMPACT_DATE_UNITS = [
  { duration: YEAR_MS, suffix: 'y' },
  { duration: YEAR_MS / 12, suffix: 'mo' },
  { duration: 7 * DAY_MS, suffix: 'w' },
  { duration: DAY_MS, suffix: 'd' },
  { duration: HOUR_MS, suffix: 'h' },
  { duration: MINUTE_MS, suffix: 'm' }
]
const TIME_FORMATTER = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit', minute: '2-digit', hour12: false
})
const WEEKDAY_FORMATTER = new Intl.DateTimeFormat(undefined, { weekday: 'long' })
const DATE_FORMATTER = new Intl.DateTimeFormat('en-US', { day: 'numeric', month: 'short' })
const DATE_WITH_YEAR_FORMATTER = new Intl.DateTimeFormat('en-US', {
  day: 'numeric', month: 'short', year: 'numeric'
})

function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

/**
 * Describes elapsed time using the largest unit so it can sit beside an exact date.
 */
export function formatTimeAgo(timestamp: number, now: number): string {
  const elapsedMs = Math.max(0, now - timestamp)
  const unit = ELAPSED_DATE_UNITS.find(({ duration }) => elapsedMs >= duration)

  return ELAPSED_DATE_FORMATTER.format(-Math.floor(elapsedMs / (unit?.duration ?? SECOND_MS)), unit?.unit ?? 'second')
}

/**
 * Formats session recency consistently across the web app.
 */
export function formatRelativeDate(
  timestamp: number,
  now = Date.now(),
  format: 'relative' | 'compact' = 'relative'
): string {
  const elapsedMs = Math.max(0, now - timestamp)
  const date = new Date(timestamp)

  if (!Number.isFinite(timestamp) || Number.isNaN(date.getTime())) {
    return ''
  }

  if (format === 'compact') {
    const unit = COMPACT_DATE_UNITS.find(({ duration }) => elapsedMs >= duration)

    return unit ? `${Math.floor(elapsedMs / unit.duration)}${unit.suffix}` : 'now'
  }

  const today = new Date(now)

  if (timestamp >= startOfDay(today)) {
    if (elapsedMs < MINUTE_MS) {
      return 'Just now'
    }
    if (elapsedMs < HOUR_MS) {
      const minutes = Math.floor(elapsedMs / MINUTE_MS)
      return `${minutes} minute${minutes === 1 ? '' : 's'} ago`
    }
    const hours = Math.floor(elapsedMs / HOUR_MS)
    return `${hours} hour${hours === 1 ? '' : 's'} ago`
  }

  // Calendar arithmetic keeps yesterday correct across daylight-saving changes.
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1)
  if (timestamp >= yesterday.getTime()) {
    return 'Yesterday'
  }

  return date.getFullYear() === today.getFullYear()
    ? DATE_FORMATTER.format(date) : DATE_WITH_YEAR_FORMATTER.format(date)
}

/**
 * Formats an activity's recorded clock time with a familiar calendar-day label.
 */
export function formatMetricTimestamp(timestamp: number, now = Date.now()): string {
  const date = new Date(timestamp)
  if (!Number.isFinite(timestamp) || Number.isNaN(date.getTime())) {
    return ''
  }

  const today = new Date(now)
  const days = Math.round((startOfDay(today) - startOfDay(date)) / DAY_MS)
  const day = days === 0 ? 'Today' : days === 1 ? 'Yesterday'
    : days > 1 && days < 7 ? WEEKDAY_FORMATTER.format(date)
      : date.getFullYear() === today.getFullYear()
        ? DATE_FORMATTER.format(date) : DATE_WITH_YEAR_FORMATTER.format(date)

  return `${day}, ${TIME_FORMATTER.format(date)}`
}

/**
 * Keeps the full local date and second-level precision available for inspection.
 */
export function formatFullMetricTimestamp(timestamp: number): string {
  const date = new Date(timestamp)
  if (!Number.isFinite(timestamp) || Number.isNaN(date.getTime())) {
    return ''
  }

  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  const hours = String(date.getHours()).padStart(2, '0')
  const minutes = String(date.getMinutes()).padStart(2, '0')
  const seconds = String(date.getSeconds()).padStart(2, '0')

  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`
}
