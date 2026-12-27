import type { CSSProperties, ReactNode } from 'react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { clsx } from 'clsx'
import { useExitCleanup } from '@/hooks/use-exit-cleanup'
import { isRestoringOverlayFocus } from '@/utils/overlay-focus'

import './tooltip.sass'

export type TooltipPosition = 'top' | 'right' | 'bottom' | 'left'

interface TooltipProps {
  children: ReactNode
  hint?: ReactNode | (() => ReactNode)
  message: string | ((target: HTMLElement) => string)
  targetSelector?: string
  position?: TooltipPosition
  className?: string
  truncate?: boolean
  multiline?: boolean
  blurOnClick?: boolean
  closeOnClick?: boolean
  disabled?: boolean
}

const TOOLTIP_OFFSET = 8

function getTooltipStyle(
  triggerRect: DOMRect,
  position: TooltipPosition
): CSSProperties {
  if (position === 'top') {
    return {
      bottom: window.innerHeight - triggerRect.top + TOOLTIP_OFFSET,
      left: triggerRect.left + (triggerRect.width / 2)
    }
  }

  if (position === 'right') {
    return {
      top: triggerRect.top + (triggerRect.height / 2),
      left: triggerRect.right + TOOLTIP_OFFSET
    }
  }

  if (position === 'left') {
    return {
      top: triggerRect.top + (triggerRect.height / 2),
      right: window.innerWidth - triggerRect.left + TOOLTIP_OFFSET
    }
  }

  return {
    top: triggerRect.bottom + TOOLTIP_OFFSET,
    left: triggerRect.left + (triggerRect.width / 2)
  }
}

/**
 * Uses one live tooltip for a trigger or a collection of delegated targets.
 */
export function Tooltip({
  children,
  hint,
  message,
  targetSelector,
  position = 'bottom',
  className,
  truncate = false,
  multiline = false,
  blurOnClick = true,
  closeOnClick = true,
  disabled = false
}: TooltipProps) {
  const [rendered, setRendered] = useState(false)
  const [open, setOpen] = useState(false)
  const [tooltipStyle, setTooltipStyle] = useState<CSSProperties>()
  const triggerRef = useRef<HTMLSpanElement>(null)
  const anchorRef = useRef<HTMLElement | null>(null)
  const hoveredRef = useRef(false)
  const waitForMouseMoveRef = useRef(false)
  const contentRef = useRef<HTMLSpanElement>(null)
  const [content, setContent] = useState<{ message: string, hint: ReactNode }>({ message: '', hint: null })
  useExitCleanup(contentRef, rendered && !open, () => setRendered(false))

  function openTooltip(target: HTMLElement | null = triggerRef.current): void {
    if (disabled || target === null) {
      return
    }

    anchorRef.current = target
    setTooltipStyle(getTooltipStyle(target.getBoundingClientRect(), position))
    setRendered(true)
    setContent({
      message: typeof message === 'function' ? message(target) : message,
      hint: typeof hint === 'function' ? hint() : hint
    })
    setOpen(true)
  }

  function delegatedTarget(target: EventTarget | null): HTMLElement | null {
    if (!(target instanceof Element) || targetSelector === undefined) {
      return null
    }

    const match = target.closest<HTMLElement>(targetSelector)
    return match && triggerRef.current?.contains(match) ? match : null
  }

  function closeTooltip(): void {
    setOpen(false)
  }

  function openHoveredTooltip(): void {
    hoveredRef.current = true
    openTooltip()
  }

  function closeTooltipAndBlurTrigger(): void {
    if (closeOnClick) {
      waitForMouseMoveRef.current = true
      closeTooltip()
    }

    if (
      blurOnClick && document.activeElement instanceof HTMLElement &&
      triggerRef.current?.contains(document.activeElement)
    ) {
      document.activeElement.blur()
    }
  }

  function closeInactiveTooltip(): void {
    const activeElement = document.activeElement

    // Persistent action feedback follows hover or keyboard focus, not the focus
    // left behind by a pointer click after the pointer has moved away.
    if (!closeOnClick && (
      hoveredRef.current || activeElement instanceof HTMLElement &&
      triggerRef.current?.contains(activeElement) && activeElement.matches(':focus-visible')
    )) {
      return
    }

    closeTooltip()
  }

  const updateTooltipPosition = useCallback((): void => {
    const anchor = anchorRef.current
    if (anchor === null) {
      return
    }

    const style = getTooltipStyle(anchor.getBoundingClientRect(), position)
    if (multiline && (position === 'top' || position === 'bottom')) {
      const halfWidth = (contentRef.current?.offsetWidth ?? 0) / 2
      style.left = Math.max(TOOLTIP_OFFSET + halfWidth, Math.min(
        Number(style.left), window.innerWidth - TOOLTIP_OFFSET - halfWidth
      ))
    }
    setTooltipStyle(style)
  }, [position, multiline])

  useLayoutEffect(() => {
    if (open) {
      updateTooltipPosition()
    }
  }, [content, open, updateTooltipPosition])

  useEffect(() => {
    if (!open) {
      return
    }

    window.addEventListener('resize', updateTooltipPosition)
    window.addEventListener('scroll', updateTooltipPosition, true)

    return () => {
      window.removeEventListener('resize', updateTooltipPosition)
      window.removeEventListener('scroll', updateTooltipPosition, true)
    }
  }, [open, updateTooltipPosition])

  return (
    <>
      <span
        ref={triggerRef}
        className={clsx('tooltip', className)}
        onMouseOver={targetSelector === undefined ? undefined : (event) => {
          const target = delegatedTarget(event.target)
          if (target && target !== delegatedTarget(event.relatedTarget)) {
            hoveredRef.current = true
            openTooltip(target)
          }
        }}
        onMouseOut={targetSelector === undefined ? undefined : (event) => {
          const target = delegatedTarget(event.target)
          if (target && target !== delegatedTarget(event.relatedTarget)) {
            hoveredRef.current = false
            closeInactiveTooltip()
          }
        }}
        onMouseEnter={targetSelector !== undefined ? undefined : () => {
          if (!waitForMouseMoveRef.current) {
            openHoveredTooltip()
          }
        }}
        onMouseMove={targetSelector !== undefined ? undefined : () => {
          // Closing an overlay can uncover the trigger under a stationary mouse.
          if (waitForMouseMoveRef.current && !hoveredRef.current) {
            waitForMouseMoveRef.current = false
            openHoveredTooltip()
          }
        }}
        onMouseLeave={targetSelector !== undefined ? undefined : () => {
          hoveredRef.current = false
          closeInactiveTooltip()
        }}
        onFocus={(event) => {
          if (isRestoringOverlayFocus(event.target)) {
            waitForMouseMoveRef.current = true
            return
          }

          openTooltip(targetSelector === undefined ? triggerRef.current : delegatedTarget(event.target))
        }}
        onBlur={closeInactiveTooltip}
        onClick={closeTooltipAndBlurTrigger}
      >
        {children}
      </span>
      {rendered && createPortal(
        <span
          ref={contentRef}
          className={clsx(
            'tooltip-content',
            `tooltip-content-${position}`,
            {
              'tooltip-content-open': open,
              'tooltip-content-multiline': multiline,
              'tooltip-content-truncate': truncate
            }
          )}
          role="tooltip"
          style={tooltipStyle}
        >
          <span className="tooltip-message">{typeof message === 'function' ? content.message : message}</span>
          {hint !== undefined && (
            <span className="tooltip-hint">{typeof hint === 'function' ? content.hint : hint}</span>
          )}
        </span>,
        // Fullscreen excludes body-level overlays outside the active element.
        document.fullscreenElement ?? document.body
      )}
    </>
  )
}
