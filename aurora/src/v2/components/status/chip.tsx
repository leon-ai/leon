import type { ReactNode } from 'react'

import './status.sass'

export interface ChipProps {
  label: string
  removeLabel: string
  removeIcon: ReactNode
  onRemove: () => void
}

/**
 * Displays an active value in a neutral pill with an accessible removal action.
 */
export function Chip({ label, removeLabel, removeIcon, onRemove }: ChipProps) {
  return <button type="button" className="status status-secondary status-md aurora-chip" aria-label={removeLabel} onClick={onRemove}>
    <span className="aurora-chip-label" title={label}>{label}</span>
    <span className="aurora-chip-icon" aria-hidden="true">{removeIcon}</span>
  </button>
}
