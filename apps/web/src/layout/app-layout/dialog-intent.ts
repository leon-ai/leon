import { useRouter } from '@tanstack/react-router'
import { useEffect, useRef, type DOMAttributes } from 'react'

import { canPrefetch } from '@/utils/prefetch'

export type IntentHandlers = Pick<DOMAttributes<HTMLElement>, 'onPointerMove' | 'onPointerLeave' | 'onPointerDown' | 'onFocus' | 'onBlur'>

/**
 * Masked dialogs keep the conversation route mounted. Warm the selected panel
 * with its live filters using the router's intent delay, without navigating.
 */
export function useDialogIntent() {
  const router = useRouter()
  const target = useRef<HTMLElement | null>(null)
  const timer = useRef<number | undefined>(undefined)

  function cancel(): void {
    window.clearTimeout(timer.current)
    target.current = null
  }

  useEffect(() => cancel, [])

  return (prepare: () => void): IntentHandlers => {
    function schedule(element: HTMLElement): void {
      if (target.current === element) {
        return
      }
      cancel()
      target.current = element
      timer.current = window.setTimeout(() => {
        if (element.isConnected && canPrefetch()) {
          prepare()
        }
      }, router.options.defaultPreloadDelay)
    }

    return {
      // Scrolling a list beneath a stationary pointer is not navigation intent.
      onPointerMove: (event): void => {
        if (event.pointerType === 'mouse' && !event.buttons) {
          schedule(event.currentTarget)
        }
      },
      onFocus: (event): void => {
        if (event.currentTarget.matches(':focus-visible')) {
          schedule(event.currentTarget)
        }
      },
      onPointerLeave: cancel,
      onPointerDown: cancel,
      onBlur: cancel
    }
  }
}
