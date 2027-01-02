import { Icon } from '@/components/icon'
import type { CSSProperties, ReactNode, RefObject, KeyboardEvent as ReactKeyboardEvent } from 'react'
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { clsx } from 'clsx'

import { useExitCleanup } from '@/hooks/use-exit-cleanup'
import { getListNavigationIndex } from '@/utils/list-navigation'
import { restoreOverlayFocus } from '@/utils/overlay-focus'
import { useDropdownPress } from './use-dropdown-press'
import { DropdownItem, type DropdownItemVariant } from './dropdown-item'

import './dropdown.sass'

type DropdownPlacement = 'top' | 'bottom'
interface DropdownItemDefinition {
  key?: string | number
  iconName?: string
  label: string
  variant?: DropdownItemVariant
  selected?: boolean
  onSelect?: () => void
}

interface DropdownProps {
  // An existing field can trigger suggestions while its container sets their width.
  externalTrigger?: RefObject<HTMLElement | null>
  anchorRef?: RefObject<HTMLElement | null>
  children?: ReactNode | ((open: boolean, contentId: string) => ReactNode)
  items?: DropdownItemDefinition[]
  content?: (close: () => void, open: boolean) => ReactNode
  contentLabel?: string
  className?: string
  matchTriggerWidth?: boolean
  singleChoice?: boolean
  openOnFocus?: boolean
  width?: number
  height?: number
  preferredPlacement?: DropdownPlacement
  disabled?: boolean
  open?: boolean
  onOpenChange?: (open: boolean) => void
}

const MENU_ITEM_SELECTOR = '[role="menuitem"], [role="menuitemradio"]'
const TYPEAHEAD_RESET_MS = 700
const DROPDOWN_OFFSET = 6
const DROPDOWN_WIDTH = 180
const DROPDOWN_ESTIMATED_ITEM_HEIGHT = 40
const DROPDOWN_VERTICAL_PADDING = 8

function getDropdownHeight(itemCount: number): number {
  return (itemCount * DROPDOWN_ESTIMATED_ITEM_HEIGHT) + DROPDOWN_VERTICAL_PADDING
}

function getDropdownPosition(
  triggerRect: DOMRect,
  dropdownWidth: number,
  estimatedHeight: number,
  fitContent: boolean,
  preferredPlacement?: DropdownPlacement
): {
  placement: DropdownPlacement
  style: CSSProperties
} {
  const viewport = window.visualViewport
  const viewportTop = viewport?.offsetTop ?? 0
  const viewportLeft = viewport?.offsetLeft ?? 0
  const viewportWidth = viewport?.width ?? window.innerWidth
  const viewportBottom = viewportTop + (viewport?.height ?? window.innerHeight)
  const viewportRight = viewportLeft + viewportWidth
  const width = Math.min(dropdownWidth, viewportWidth - DROPDOWN_OFFSET * 2)
  const spaceBelow = viewportBottom - triggerRect.bottom
  const spaceAbove = triggerRect.top - viewportTop
  const placement = preferredPlacement === 'top'
    ? spaceAbove >= estimatedHeight + DROPDOWN_OFFSET || spaceAbove >= spaceBelow
      ? 'top' : 'bottom'
    : spaceBelow >= estimatedHeight + DROPDOWN_OFFSET || spaceBelow >= spaceAbove
      ? 'bottom' : 'top'
  const availableHeight = Math.max(
    0, (placement === 'top' ? spaceAbove : spaceBelow) - DROPDOWN_OFFSET * 2
  )
  const dropdownHeight = Math.min(estimatedHeight, availableHeight)
  const preferredTop = placement === 'bottom'
    ? triggerRect.bottom + DROPDOWN_OFFSET
    : triggerRect.top - dropdownHeight - DROPDOWN_OFFSET
  const top = Math.min(
    Math.max(preferredTop, viewportTop + DROPDOWN_OFFSET),
    viewportBottom - dropdownHeight - DROPDOWN_OFFSET
  )
  const left = Math.min(
    Math.max(triggerRect.right - width, viewportLeft + DROPDOWN_OFFSET),
    viewportRight - width - DROPDOWN_OFFSET
  )

  return {
    placement,
    style: {
      top,
      left,
      width,
      // Rounded content measurements can clip a row at fractional zoom.
      // Let the browser size menus naturally until they reach the viewport edge.
      maxHeight: fitContent ? availableHeight : dropdownHeight
    }
  }
}

/**
 * Anchors a popup with local visibility or a controlled open/onOpenChange pair.
 * Closing content stays mounted until its own exit transition completes.
 */
export function Dropdown({
  children,
  anchorRef,
  externalTrigger,
  items = [],
  content,
  contentLabel,
  className,
  width = DROPDOWN_WIDTH,
  matchTriggerWidth = false,
  singleChoice = false,
  openOnFocus = false,
  height,
  preferredPlacement,
  disabled = false,
  open: controlledOpen,
  onOpenChange
}: DropdownProps) {
  const contentId = useId()
  const internalTrigger = useRef<HTMLSpanElement>(null)
  const triggerRef = externalTrigger ?? internalTrigger
  const positionRef = anchorRef ?? triggerRef
  const dropdownRef = useRef<HTMLDivElement>(null)
  const typeahead = useRef({ text: '', time: 0 })
  const openedWithPointerRef = useRef(false)
  const pendingMenuFocusRef = useRef<'first' | 'last' | 'selected' | null>(null)
  const [mounted, setMounted] = useState(false)
  const [isPointerFocusRestored, setIsPointerFocusRestored] = useState(false)
  const [internalOpen, setInternalOpen] = useState(false)
  const open = controlledOpen ?? internalOpen
  const controlled = controlledOpen !== undefined
  const isMenu = content === undefined
  const [placement, setPlacement] = useState<DropdownPlacement>('bottom')
  const [dropdownStyle, setDropdownStyle] = useState<CSSProperties>()

  const setOpen = useCallback((next: boolean): void => {
    if (!controlled) {
      setInternalOpen(next)
    }

    onOpenChange?.(next)
  }, [controlled, onOpenChange])

  const press = useDropdownPress(contentId, open, (next) => {
    openedWithPointerRef.current = true
    pendingMenuFocusRef.current = null
    setIsPointerFocusRestored(false)
    setOpen(next)
  }, disabled || openOnFocus)

  useExitCleanup(dropdownRef, mounted && !open, () => setMounted(false))

  const updateDropdownPosition = useCallback((): void => {
    if (positionRef.current === null) {
      return
    }

    const rect = positionRef.current.getBoundingClientRect()
    if (rect.width === 0 || rect.height === 0) {
      setOpen(false)
      return
    }

    const popup = isMenu ? dropdownRef.current : null
    const estimatedHeight = popup?.scrollHeight
      ? popup.scrollHeight + (popup.offsetHeight - popup.clientHeight)
      : getDropdownHeight(items.length)
    const nextPosition = getDropdownPosition(
      rect,
      matchTriggerWidth ? rect.width : width,
      height ?? estimatedHeight,
      isMenu && height === undefined,
      preferredPlacement
    )

    if (height !== undefined) {
      nextPosition.style.height = nextPosition.style.maxHeight
    }

    setPlacement(nextPosition.placement)
    setDropdownStyle(nextPosition.style)
  }, [isMenu, height, items.length, preferredPlacement, width, matchTriggerWidth, setOpen, positionRef])

  const closeDropdown = useCallback((restoreFocus = false): void => {
    if (!open) {
      return
    }

    if (restoreFocus || dropdownRef.current?.contains(document.activeElement)) {
      // Escape changes the browser's focus-visible heuristic, not the owner's
      // original input method. Keep keyboard restoration visible without a
      // lingering ring on a pointer-opened control.
      setIsPointerFocusRestored(openedWithPointerRef.current)
      restoreOverlayFocus(externalTrigger?.current ?? internalTrigger.current?.querySelector<HTMLElement>('button, a, input, textarea'))
    }

    setOpen(false)
  }, [open, setOpen, externalTrigger])

  // Controlled and local opening both position and mount before the next paint.
  useLayoutEffect(() => {
    if (open) {
      updateDropdownPosition()
      if (!mounted) {
        setMounted(true)
      }
    }
  }, [mounted, open, updateDropdownPosition])

  useLayoutEffect(() => {
    if (!open || !mounted || !isMenu || !pendingMenuFocusRef.current) {
      return
    }
    const options = dropdownRef.current?.querySelectorAll<HTMLButtonElement>(MENU_ITEM_SELECTOR)
    const index = pendingMenuFocusRef.current === 'last' ? (options?.length ?? 0) - 1
      : pendingMenuFocusRef.current === 'selected' ? Math.max(0, items.findIndex((item) => item.selected)) : 0
    options?.[index]?.focus({ preventScroll: true })
    options?.[index]?.scrollIntoView({ block: 'nearest' })
    pendingMenuFocusRef.current = null
  }, [isMenu, items, mounted, open])

  function handleMenuKeyDown(event: ReactKeyboardEvent<HTMLElement>): void {
    if (!isMenu) {
      return
    }
    if (event.key === 'Tab') {
      closeDropdown()
      return
    }
    const options = Array.from(dropdownRef.current?.querySelectorAll<HTMLButtonElement>(MENU_ITEM_SELECTOR) ?? [])
    const currentIndex = options.indexOf(document.activeElement as HTMLButtonElement)
    let next = getListNavigationIndex(event, { count: options.length, currentIndex, loop: true })
    if (event.key.length === 1 && event.key !== ' ' && !event.ctrlKey && !event.altKey &&
      !event.metaKey && !event.nativeEvent.isComposing) {
      const key = event.key.toLocaleLowerCase()
      const prior = typeahead.current
      const text = event.timeStamp - prior.time > TYPEAHEAD_RESET_MS || prior.text === key ? key : prior.text + key
      typeahead.current = { text, time: event.timeStamp }

      // Repeated letters cycle matches. A longer prefix can keep the current option.
      const start = Math.max(0, currentIndex + Number(text === key))
      for (let offset = 0; offset < options.length; offset++) {
        const index = (start + offset) % options.length
        if (items[index]?.label.toLocaleLowerCase().startsWith(text)) {
          next = index
          break
        }
      }
    }
    if (next !== undefined) {
      event.preventDefault()
      options[next]?.focus({ preventScroll: true })
      options[next]?.scrollIntoView({ block: 'nearest' })
    }
  }

  function toggleDropdown(): void {
    if (disabled) {
      return
    }

    if (mounted && open) {
      closeDropdown()
      return
    }

    setOpen(true)
  }

  useEffect(() => {
    if (disabled) {
      closeDropdown()
    }
  }, [closeDropdown, disabled])

  useEffect(() => {
    if (!open) {
      typeahead.current.text = ''
      return undefined
    }

    function handlePointerDown(event: PointerEvent): void {
      const target = event.target

      if (!(target instanceof Node)) {
        return
      }

      if (
        triggerRef.current?.contains(target) ||
        dropdownRef.current?.contains(target)
      ) {
        return
      }

      closeDropdown()
    }

    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape') {
        event.preventDefault()
        closeDropdown(true)
      }
    }

    function handleFocusIn(event: FocusEvent): void {
      if (
        event.target instanceof Node &&
        !triggerRef.current?.contains(event.target) &&
        !dropdownRef.current?.contains(event.target)
      ) {
        closeDropdown()
      }
    }

    updateDropdownPosition()
    const observer = new ResizeObserver(updateDropdownPosition)
    const viewport = window.visualViewport
    let frame: number | undefined

    function scheduleViewportUpdate(): void {
      frame ??= requestAnimationFrame(() => {
        frame = undefined
        updateDropdownPosition()
      })
    }

    if (positionRef.current !== null) {
      observer.observe(positionRef.current)
    }

    // A layout transition may move the trigger without a resize or scroll.
    document.addEventListener('transitionend', updateDropdownPosition)
    document.addEventListener('pointerdown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    document.addEventListener('focusin', handleFocusIn)
    window.addEventListener('resize', updateDropdownPosition)
    window.addEventListener('scroll', updateDropdownPosition, true)
    viewport?.addEventListener('resize', scheduleViewportUpdate)
    viewport?.addEventListener('scroll', scheduleViewportUpdate)

    return () => {
      observer.disconnect()
      document.removeEventListener('transitionend', updateDropdownPosition)
      document.removeEventListener('pointerdown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
      document.removeEventListener('focusin', handleFocusIn)
      window.removeEventListener('resize', updateDropdownPosition)
      window.removeEventListener('scroll', updateDropdownPosition, true)
      viewport?.removeEventListener('resize', scheduleViewportUpdate)
      viewport?.removeEventListener('scroll', scheduleViewportUpdate)
      if (frame !== undefined) {
        cancelAnimationFrame(frame)
      }
    }
  }, [closeDropdown, open, updateDropdownPosition, triggerRef, positionRef])

  return (
    <>
      {!externalTrigger && <span
        ref={internalTrigger}
        {...press}
        onFocusCapture={() => {
          if (openOnFocus && !disabled) {
            setOpen(true)
          }
        }}
        className={clsx('dropdown-trigger', {
          'dropdown-trigger-field': openOnFocus,
          'dropdown-trigger-pointer-focus': isPointerFocusRestored
        })}
        onBlurCapture={() => setIsPointerFocusRestored(false)}
        onKeyDownCapture={(event) => {
          if (event.key !== 'Escape') {
            setIsPointerFocusRestored(false)
          }
          if (open && isMenu && event.key.length === 1) {
            handleMenuKeyDown(event)
            return
          }
          if (isMenu && !disabled &&
            (event.key === 'ArrowDown' || event.key === 'ArrowUp') &&
            getListNavigationIndex(event, { count: items.length, currentIndex: -1 }) !== undefined) {
            event.preventDefault()
            openedWithPointerRef.current = false
            pendingMenuFocusRef.current = event.key === 'ArrowUp' ? 'last' : 'first'
            if (open) {
              const options = dropdownRef.current?.querySelectorAll<HTMLButtonElement>(MENU_ITEM_SELECTOR)
              const item = options?.[event.key === 'ArrowUp' ? options.length - 1 : 0]
              item?.focus({ preventScroll: true })
              item?.scrollIntoView({ block: 'nearest' })
              pendingMenuFocusRef.current = null
            } else {
              setOpen(true)
            }
          }
        }}
        onClick={(event) => {
          event.stopPropagation()
          openedWithPointerRef.current = event.detail > 0
          pendingMenuFocusRef.current = event.detail === 0 && isMenu ? (singleChoice ? 'selected' : 'first') : null
          setIsPointerFocusRestored(false)
          if (openOnFocus) {
            setOpen(!disabled)
          } else {
            toggleDropdown()
          }
        }}
      >
        {typeof children === 'function' ? children(open, contentId) : children}
      </span>}
      {mounted && createPortal(
        <div
          ref={dropdownRef}
          id={contentId}
          data-dropdown-owner={contentId}
          className={clsx(
            'dropdown-content',
            { 'list-items': isMenu },
            className,
            `dropdown-content-${placement}`,
            { 'dropdown-content-open': open }
          )}
          role={isMenu ? 'menu' : 'dialog'}
          aria-label={contentLabel}
          aria-hidden={!open}
          inert={!open}
          onKeyDown={handleMenuKeyDown}
          style={dropdownStyle}
        >
          {content === undefined ? items.map((item) => (
            <DropdownItem
              key={item.key ?? item.label}
              role={singleChoice ? 'menuitemradio' : 'menuitem'}
              variant={item.variant ?? 'default'}
              {...(item.selected === undefined ? {} : { selected: item.selected })}
              icon={item.iconName && <Icon name={`${item.iconName}-line`} className="dropdown-item-icon" />}
              tabIndex={-1}
              onClick={() => {
                item.onSelect?.()
                closeDropdown(true)
              }}
            >
              {item.label}
            </DropdownItem>
          )) : content(() => closeDropdown(true), open)}
        </div>,
        document.body
      )}
    </>
  )
}
