import { clsx } from 'clsx'

import { Button } from '@/components/button'

import { Dropdown } from './dropdown'

/**
 * Shows the current value and uses the shared menu to pick a single option.
 */
export function DropdownPicker<Value extends string | number>({ label, value, options, onChange, stretch }: {
  label: string
  value: Value
  options: readonly { label: string, value: Value, iconName?: string }[]
  onChange: (value: Value) => void
  stretch?: boolean
}) {
  const selection = options.find((option) => option.value === value)

  return <div className={clsx('dropdown-picker', stretch && 'dropdown-picker-stretch')}>
    <Dropdown singleChoice contentLabel={label} matchTriggerWidth={stretch ?? false} items={options.map((option) => ({
      key: option.value,
      label: option.label,
      ...(option.iconName === undefined ? {} : { iconName: option.iconName }),
      selected: option.value === value,
      onSelect: () => {
        if (option.value !== value) {
          onChange(option.value)
        }
      }
    }))}>
      {(open, contentId) => <Button variant="secondary" size="sm" className="dropdown-picker-trigger button-disclosure"
        iconName="arrow-right-s" iconPosition="right" ariaHasPopup="menu" ariaExpanded={open}
        ariaControls={open ? contentId : undefined} ariaLabel={selection ? `${label} · ${selection.label}` : label}>
        {selection?.label ?? label}
      </Button>}
    </Dropdown>
  </div>
}
