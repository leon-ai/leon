import { useRef, type ReactNode } from 'react'

import { DropdownPicker } from '@/components/dropdown/dropdown-picker'
import { DropdownGroups, type DropdownGroup } from '@/components/dropdown/dropdown-groups'
import { Icon } from '@/components/icon'
import { Chip } from '../../../../../aurora/src/v2/components/status/chip'
import { INSIGHTS_RANGES } from '../../../../../server/src/core/insights/insights-contract'

const PERIOD_OPTIONS = INSIGHTS_RANGES.map((days) => ({ value: days, label: days === 365 ? 'Last year' : `Last ${days} days` }))
const EVALUATION_PERIOD_OPTIONS = [{ value: 0, label: 'All time' }, ...PERIOD_OPTIONS]

/**
 * Keeps active filters visible and individually removable beside the shared menu.
 */
export function InsightsFilters({ period, groups }: { period: ReactNode, groups: readonly DropdownGroup[] }) {
  const trigger = useRef<HTMLButtonElement>(null)

  return <div className="insights-filter-actions">
    {period}
    <DropdownGroups label="Filters" icon="equalizer-2-line" groups={groups} triggerRef={trigger} />
    {groups.map(({ label, value, clearValue = '', options, change }) => {
      if (value === clearValue) {
        return null
      }

      const selection = options.find((option) => option.value === value)?.label ?? value
      return <Chip key={label} label={selection} removeLabel={`Remove ${label.toLowerCase()} filter: ${selection}`}
        removeIcon={<Icon name="close-line" />} onRemove={() => {
          trigger.current?.focus({ preventScroll: true })
          change(clearValue)
        }} />
    })}
  </div>
}

/**
 * Includes the unfiltered choice before the recorded values.
 */
export function filterOptions(
  all: string, values: readonly string[], formatLabel?: (value: string) => string
): DropdownGroup['options'] {
  return [{ value: '', label: all }, ...values.map((value) => ({ value, label: formatLabel?.(value) ?? value }))]
}

/**
 * Shares the period picker across the usage views that use rolling UTC ranges.
 */
export function InsightsPeriod({ days, change, allTime = false }: {
  days: number
  change: (days: number) => void
  allTime?: boolean
}) {
  return <DropdownPicker label={allTime ? 'Commit date' : 'Period'} value={days}
    options={allTime ? EVALUATION_PERIOD_OPTIONS : PERIOD_OPTIONS} onChange={change} />
}
