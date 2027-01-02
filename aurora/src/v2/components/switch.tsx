import type { SelectionProps } from './selection'
import { SelectionControl } from './selection-control'

import { useChoiceDrag } from './use-choice-drag'

import './surface.sass'

/**
 * Provides an on/off control with native keyboard and form semantics.
 */
export function Switch({ label, description, standalone, ...props }: Omit<SelectionProps, 'multiple'> & { standalone?: boolean }) {
  const drag = useChoiceDrag()
  const control = <SelectionControl {...props} type="checkbox" role="switch"
    aria-label={props['aria-label'] ?? (standalone ? label : undefined)} />

  if (standalone) {
    return <label {...drag} className="aurora-standalone-switch">{control}</label>
  }

  return <label {...drag} className="aurora-choice">
    {control}
    <span>{label}{description && <small>{description}</small>}</span>
  </label>
}
