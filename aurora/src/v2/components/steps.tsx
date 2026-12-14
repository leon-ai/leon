import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { clsx } from 'clsx'

import { SELECTION_CHECK_PATH } from '../contracts/selection'
import { animateScroll } from '../utils/animate-scroll'
import { Loader } from './loader/loader'

import './steps.sass'

const STEP_SCROLL_MS = 820

export type StepStatus = 'pending' | 'in_progress' | 'completed' | 'error'

/** Keeps progress markers identical in horizontal steps and vertical activity plans. */
export function StepMarker({ status, className, children }: {
  status: StepStatus
  className?: string
  children?: ReactNode
}) {
  return <span aria-hidden="true" className={clsx('aurora-step-marker', className)} data-status={status}>
    {status === 'completed' ? <svg viewBox="0 0 24 24" width="1em" height="1em" fill="currentColor">
      <path d={SELECTION_CHECK_PATH} />
    </svg> : status === 'in_progress' ? <Loader size="xs" /> : children}
  </span>
}

export interface StepsProps {
  label: string
  steps: readonly { id: string, label: string }[]
  current: string
  complete?: boolean
}

/** Follows the current step without scrolling the surrounding page or moving focus. */
export function Steps({ label, steps, current, complete = false }: StepsProps) {
  const viewport = useRef<HTMLDivElement>(null)
  const active = useRef<HTMLLIElement>(null)
  const index = steps.findIndex((step) => step.id === current)

  useLayoutEffect(() => {
    const container = viewport.current
    const item = active.current
    if (!container || !item) {
      return
    }
    let stop: (() => void) | undefined
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')
    const center = (): void => {
      stop?.()
      const left = item.offsetLeft + (item.offsetWidth - container.clientWidth) / 2
      const target = Math.max(0, Math.min(left, container.scrollWidth - container.clientWidth))
      if (reduced.matches || document.hidden) {
        container.scrollLeft = target
      } else if (Math.abs(container.scrollLeft - target) >= 1) {
        stop = animateScroll(container, 'scrollLeft', target, STEP_SCROLL_MS)
      }
    }

    // ResizeObserver also delivers the initial position after layout.
    const observer = new ResizeObserver(center)
    observer.observe(container)
    observer.observe(item)
    reduced.addEventListener('change', center)
    return () => {
      stop?.()
      observer.disconnect()
      reduced.removeEventListener('change', center)
    }
  }, [current, index])

  return <div className="aurora-steps" ref={viewport}>
    <ol aria-label={label}>
      {steps.map((step, position) => {
        const selected = position === index
        const status = complete || position < index ? 'completed' : selected ? 'in_progress' : 'pending'

        return <li key={step.id} ref={selected ? active : null}
          aria-current={selected ? 'step' : undefined} data-status={status}>
          <StepMarker status={status} />
          <span>{step.label}</span>
        </li>
      })}
    </ol>
  </div>
}
