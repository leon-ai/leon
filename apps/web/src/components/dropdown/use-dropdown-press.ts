import { useEffect, useRef, type DOMAttributes } from 'react'

const TOUCH_HOLD_MS = 350
const TOUCH_SLOP_PX = 8

/**
 * Track one press across portalled menus. Mouse opens immediately, while a
 * touch can still become a normal tap or scroll before the hold is recognized.
 */
export function useDropdownPress(owner: string, open: boolean, setOpen: (value: boolean) => void,
  disabled = false): DOMAttributes<HTMLElement> {
  const tracking = useRef<AbortController | null>(null)
  const handled = useRef(false)

  useEffect(() => (): void => tracking.current?.abort(), [])
  useEffect(() => {
    if (!open || disabled) {
      tracking.current?.abort()
    }
  }, [open, disabled])

  return {
    onPointerDownCapture(event): void {
      if (!event.isPrimary || event.button !== 0 || event.ctrlKey) {
        return
      }

      handled.current = false
      if (disabled || open || (event.target as Element).closest(':disabled, [aria-disabled="true"]')) {
        return
      }

      const trigger = event.currentTarget
      const { pointerId, clientX, clientY, pointerType } = event
      const controller = new AbortController()
      const { signal } = controller
      tracking.current?.abort()
      tracking.current = controller
      let highlighted: HTMLElement | null = null

      function show(): void {
        handled.current = true
        setOpen(true)
      }

      function cancel(): void {
        controller.abort()
        if (handled.current) {
          setOpen(false)
        }
      }

      function track(pointer: PointerEvent): void {
        if (pointer.pointerId !== pointerId) {
          return
        }

        if (!handled.current) {
          if (pointer.type === 'pointerup' || Math.hypot(pointer.clientX - clientX, pointer.clientY - clientY) > TOUCH_SLOP_PX) {
            controller.abort()
          }
          return
        }

        // Touch implicitly captures the trigger, so event.target cannot identify the row.
        const hit = document.elementFromPoint(pointer.clientX, pointer.clientY)
        const row = hit?.closest<HTMLElement>('.dropdown-item')
        const item = row?.closest<HTMLElement>('[data-dropdown-owner]')?.dataset['dropdownOwner'] === owner &&
          !row.matches(':disabled, [aria-disabled="true"]') ? row : null

        if (pointer.type === 'pointerup') {
          controller.abort()
          if (item) {
            item.click()
          } else if (!trigger.contains(hit)) {
            setOpen(false)
          }
          return
        }

        if (item !== highlighted) {
          highlighted?.removeAttribute('data-drag-over')
          highlighted = item
          item?.setAttribute('data-drag-over', '')
        }
      }

      const timer = pointerType === 'touch' ? window.setTimeout(show, TOUCH_HOLD_MS) : undefined
      if (pointerType !== 'touch') {
        show()
      } else {
        trigger.addEventListener('touchmove', (move) => {
          if (handled.current && move.cancelable) {
            move.preventDefault()
          }
        }, { signal, passive: false })
        trigger.addEventListener('contextmenu', (menu) => menu.preventDefault(), { signal })
      }
      signal.addEventListener('abort', () => {
        window.clearTimeout(timer)
        highlighted?.removeAttribute('data-drag-over')
        tracking.current = null
      }, { once: true })
      window.addEventListener('pointermove', track, { signal, capture: true })
      window.addEventListener('pointerup', track, { signal, capture: true })
      window.addEventListener('pointercancel', cancel, { signal })
      window.addEventListener('blur', cancel, { signal })
    },
    onMouseDown(event): void {
      // A popup can focus its search field before the browser focuses the trigger.
      if (handled.current && (event.target as Element).closest('[aria-haspopup="dialog"]')) {
        event.preventDefault()
      }
    },
    onClickCapture(event): void {
      // The release may dispatch a compatibility click on the original trigger.
      if (event.detail > 0 && handled.current) {
        handled.current = false
        event.preventDefault()
        event.stopPropagation()
      }
    }
  }
}
