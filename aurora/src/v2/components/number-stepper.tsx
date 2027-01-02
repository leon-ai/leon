import { useCallback, useEffect, useId, useRef, useState, type PointerEvent } from 'react'
import { Button } from './button/button'
import { Input } from './input/input'

import './controls.sass'

const REPEAT_DELAY_MS = 400
const REPEAT_INTERVAL_MS = 90

export interface NumberStepperProps {
  label: string
  name?: string
  value?: string
  defaultValue?: string
  min?: number
  max?: number
  step?: number
  disabled?: boolean
  onValueChange?: (value: string) => void
}

/**
 * Delegates numeric stepping, bounds and decimal precision to the native input.
 */
export function NumberStepper({ label, name, value, defaultValue = '', min, max, step = 1, disabled, onValueChange }: NumberStepperProps) {
  const inputRef = useRef<HTMLInputElement | HTMLTextAreaElement>(null)
  const id = useId()
  const [localValue, setLocalValue] = useState(defaultValue)
  const current = value ?? localValue
  const timer = useRef<number | undefined>(undefined)
  const suppressClick = useRef(false)

  const stop = useCallback((): void => {
    window.clearTimeout(timer.current)
    window.removeEventListener('blur', stop)
  }, [])

  useEffect(() => stop, [stop])

  function start(event: PointerEvent<HTMLSpanElement>): void {
    const button = event.target instanceof Element ? event.target.closest('button') : null
    if (!event.isPrimary || event.button !== 0) {
      return
    }

    suppressClick.current = false
    if (!button || button.disabled) {
      return
    }

    const pointer = event.pointerId
    button.setPointerCapture(pointer)

    // Reuse the live button handler so controlled values and bounds stay current.
    function repeat(): void {
      if (!button?.isConnected || button.disabled || !button.hasPointerCapture(pointer)) {
        stop()
        return
      }

      suppressClick.current = true
      button.click()
      timer.current = window.setTimeout(repeat, REPEAT_INTERVAL_MS)
    }

    window.addEventListener('blur', stop)
    timer.current = window.setTimeout(repeat, REPEAT_DELAY_MS)
  }

  function update(next: string): void {
    setLocalValue(next)
    onValueChange?.(next)
  }

  function advance(direction: number): void {
    const input = inputRef.current
    if (!(input instanceof HTMLInputElement)) {
      return
    }

    input.stepUp(direction)
    update(input.value)
  }

  return <div className="aurora-field">
    <label htmlFor={id}>{label}</label>
    <span className="aurora-number-stepper"
      onPointerDown={start} onPointerUp={stop} onPointerCancel={stop} onLostPointerCapture={stop}
      onPointerMove={(event) => {
        const button = event.target instanceof Element ? event.target.closest('button') : null
        if (button?.hasPointerCapture(event.pointerId) && !button.contains(document.elementFromPoint(event.clientX, event.clientY))) {
          suppressClick.current = true
          stop()
        }
      }}
      onClickCapture={(event) => {
        if (suppressClick.current && event.detail > 0) {
          suppressClick.current = false
          event.stopPropagation()
        }
      }}>
      <Button ariaLabel={`Decrease ${label}`} disabled={disabled || current !== '' && min !== undefined && Number(current) <= min}
        variant="secondary" onClick={() => advance(-1)}>−</Button>
      <Input id={id} ariaLabel={label} type="number" name={name} value={current} min={min} max={max} step={step}
        disabled={disabled} fieldRef={inputRef} onChange={(event) => update(event.target.value)} />
      <Button ariaLabel={`Increase ${label}`} disabled={disabled || current !== '' && max !== undefined && Number(current) >= max}
        variant="secondary" onClick={() => advance(1)}>+</Button>
    </span>
  </div>
}
