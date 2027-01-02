import { useId } from 'react'
import { Loader } from './loader/loader'

import './progress.sass'

export interface ProgressProps {
  label: string
  showLabel?: boolean
  value?: number
  max?: number
}

/**
 * Shows measured progress when available and an indeterminate indicator otherwise.
 */
export function Progress({ label, showLabel = true, value, max = 100 }: ProgressProps) {
  const id = useId()
  const maximum = Number.isFinite(max) && max > 0 ? max : 100
  const measured = value !== undefined && Number.isFinite(value)
  const current = measured ? Math.min(maximum, Math.max(0, value)) : undefined

  // Native values stay immediate; the decorative fill animates consistently across engines.
  return <div className="aurora-progress" aria-live={measured ? undefined : 'polite'}>
    <div className={showLabel ? 'aurora-progress-label' : 'aurora-progress-label aurora-progress-label-unlabeled'}>
      {showLabel && <span id={id}>{label}</span>}
      {current === undefined ? (
        <span role={showLabel ? undefined : 'status'} aria-label={showLabel ? undefined : label}>
          <Loader size="sm" />
        </span>
      ) : <span>{Math.floor(current / maximum * 100)}%</span>}
    </div>
    {current !== undefined && <div className="aurora-progress-track">
      <progress aria-label={showLabel ? undefined : label} aria-labelledby={showLabel ? id : undefined} value={current} max={maximum} />
      <span className="aurora-progress-fill" aria-hidden="true" style={{ width: `${current / maximum * 100}%` }} />
    </div>}
  </div>
}
