import { useRef, type DOMAttributes } from 'react'

const DRAG_THRESHOLD_PX = 4

/**
 * Preview a horizontal slide without changing form state until release.
 * Keep tracking the original press even when the pointer leaves the control.
 */
export function useChoiceDrag(): DOMAttributes<HTMLElement> {
  const start = useRef<{ input: HTMLInputElement, x: number, pointer: number } | null>(null)
  const preview = useRef<HTMLInputElement | null>(null)
  const dragged = useRef(false)

  function clear(): void {
    preview.current?.removeAttribute('data-drag-over')
    start.current?.input.parentElement?.style.removeProperty('--switch-drag')
    preview.current = null
    start.current = null
  }

  return {
    onPointerDown(event): void {
      if (!event.isPrimary || event.button !== 0) {
        return
      }

      dragged.current = false
      const input = event.target
      if (input instanceof HTMLInputElement && !input.matches(':disabled')) {
        start.current = { input, x: event.clientX, pointer: event.pointerId }
        input.setPointerCapture(event.pointerId)
      }
    },
    onPointerMove(event): void {
      const press = start.current
      if (!press || press.pointer !== event.pointerId) {
        return
      }

      const distance = event.clientX - press.x
      if (!dragged.current && Math.abs(distance) < DRAG_THRESHOLD_PX) {
        return
      }

      dragged.current = true
      const { input } = press
      if (input.type === 'checkbox') {
        const rect = input.getBoundingClientRect()
        const fraction = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width))
        input.parentElement?.style.setProperty('--switch-drag', String(fraction))
        return
      }

      const target = document.elementFromPoint(event.clientX, event.clientY)
      if (target === preview.current) {
        return
      }

      preview.current?.removeAttribute('data-drag-over')
      preview.current = target instanceof HTMLInputElement && event.currentTarget.contains(target) &&
        !target.matches(':disabled') ? target : null
      preview.current?.setAttribute('data-drag-over', '')
    },
    onPointerUp(event): void {
      const press = start.current
      if (!press || press.pointer !== event.pointerId) {
        return
      }

      const { input } = press
      const target = input.type === 'checkbox' ? input : preview.current
      clear()
      if (!dragged.current || !target || target.matches(':disabled')) {
        return
      }

      const rect = target.getBoundingClientRect()
      const checked = target.type === 'radio' || event.clientX >= rect.left + rect.width / 2
      if (event.clientY >= rect.top && event.clientY <= rect.bottom && checked !== target.checked) {
        target.focus({ preventScroll: true })
        target.click()
      }
    },
    onLostPointerCapture(event): void {
      if (start.current?.pointer === event.pointerId) {
        clear()
      }
    },
    onClickCapture(event): void {
      // Let keyboard activation and the committed input click through.
      if (dragged.current && event.detail > 0) {
        event.preventDefault()
        event.stopPropagation()
      }
    }
  }
}
