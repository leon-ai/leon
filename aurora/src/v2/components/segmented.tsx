import { useId, type InputHTMLAttributes, type ReactNode } from 'react'

import type { ButtonProps } from './button/button'

import { useChoiceDrag } from './use-choice-drag'

import './controls.sass'

export interface SegmentedProps {
  label: string
  size?: ButtonProps['size']
  options: readonly { value: string, label: string, icon?: ReactNode, disabled?: boolean }[]
  value?: string
  defaultValue?: string
  name?: string
  disabled?: boolean
  onValueChange?: (value: string) => void
}

/**
 * Uses a native radio group for compact, mutually exclusive settings.
 */
export function Segmented({ label, size = 'md', options, value, defaultValue, name, disabled, onValueChange }: SegmentedProps) {
  const id = useId()
  const drag = useChoiceDrag()

  return <fieldset className={`aurora-segmented aurora-segmented-${size}`} disabled={disabled} aria-label={label}>
    <div className="aurora-segments" {...drag}>
      {options.map((option) => {
        const selection: InputHTMLAttributes<HTMLInputElement> = value === undefined
          ? { defaultChecked: option.value === defaultValue } : { checked: option.value === value }
        const iconOnly = option.icon != null

        return <label key={option.value}>
          <input {...selection} type="radio" name={name ?? id} value={option.value} disabled={option.disabled}
            aria-label={iconOnly ? option.label : undefined} title={iconOnly ? option.label : undefined}
            onChange={() => onValueChange?.(option.value)} />
          <span aria-hidden={iconOnly || undefined}>{option.icon ?? option.label}</span>
        </label>
      })}
    </div>
  </fieldset>
}
