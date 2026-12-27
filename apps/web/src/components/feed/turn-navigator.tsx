import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'

import { ScrollContainer, SCROLL_CONTAINER_MASK_HEIGHT_PX } from '@/components/scroll-container'
import { useAnimateOnce } from '@/components/streaming-text'
import { Tooltip } from '@/components/tooltip'
import type { OwnerFeedEntry } from '@/data/feed'
import { COARSE_POINTER_QUERY } from '@/layout/app-layout/mobile-layout'
import { getListNavigationIndex } from '@/utils/list-navigation'

import './turn-navigator.sass'

const TURN_HEIGHT = 16
const TOUCH_TURN_HEIGHT = 24
const PREVIEW_LENGTH = 320

interface TurnNavigatorProps {
  turns: { owner: OwnerFeedEntry, index: number }[]
  activeTurn: number
  arrivingTurnId: string | undefined
  onNavigate: (index: number) => void
}

// Start at mount so the dot is already growing while the feed scrolls to it.
function ArrivingDot({ id }: { id: string }) {
  const animate = useAnimateOnce(`${id}:turn-dot`)

  return <span className="turn-dot" data-arriving={animate || undefined} />
}

/**
 * Keeps navigation independent of the feed's mounted rows and scroll position.
 */
export const TurnNavigator = memo(function TurnNavigator({
  turns, activeTurn, arrivingTurnId, onNavigate
}: TurnNavigatorProps) {
  const [turnHeight] = useState(() => {
    return window.matchMedia(COARSE_POINTER_QUERY).matches ? TOUCH_TURN_HEIGHT : TURN_HEIGHT
  })
  const viewport = useRef<HTMLDivElement>(null)
  const [pendingFocus, setPendingFocus] = useState<number | null>(null)
  const current = useMemo(() => {
    return turns.findIndex((turn) => turn.index === activeTurn)
  }, [turns, activeTurn])
  const getItemKey = useCallback((index: number) => turns[index]!.owner.id, [turns])
  const list = useVirtualizer({
    count: turns.length,
    getScrollElement: () => viewport.current,
    getItemKey,
    estimateSize: () => turnHeight,
    scrollPaddingStart: SCROLL_CONTAINER_MASK_HEIGHT_PX,
    scrollPaddingEnd: SCROLL_CONTAINER_MASK_HEIGHT_PX
  })
  const items = list.getVirtualItems()

  useLayoutEffect(() => {
    if (current >= 0) {
      list.scrollToIndex(current, { align: 'auto' })
    }
  }, [current, list])

  useLayoutEffect(() => {
    if (pendingFocus === null) {
      return
    }

    const target = viewport.current?.querySelector<HTMLButtonElement>(`[data-turn="${pendingFocus}"]`)
    if (target) {
      setPendingFocus(null)
      target.focus({ preventScroll: true })
    }
  }, [items, pendingFocus])

  function handleKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number): void {
    const next = getListNavigationIndex(event, { count: turns.length, currentIndex: index })
    if (next === undefined) {
      return
    }

    event.preventDefault()
    setPendingFocus(next)
    list.scrollToIndex(next, { align: 'auto' })
  }

  return (
    <ScrollContainer
      className="turn-navigator"
      scrollRef={viewport}
      role="navigation"
      aria-label="Conversation turns"
    >
      <Tooltip
        position="right"
        multiline
        truncate
        targetSelector="button"
        blurOnClick={false}
        message={(target) => target.getAttribute('aria-label') ?? ''}>
        <span className="turn-navigator-list" style={{ height: list.getTotalSize() }}>
          {items.map((item) => {
            const { owner, index } = turns[item.index]!
            const label = owner.content.trim() || owner.artifacts?.[0]?.filename || 'Owner message'

            return (
              <button
                type="button"
                key={item.key}
                data-turn={item.index}
                aria-label={label.slice(0, PREVIEW_LENGTH)}
                aria-current={item.index === current ? 'location' : undefined}
                style={{ height: item.size, transform: `translateY(${item.start}px)` }}
                onKeyDown={(event) => handleKeyDown(event, item.index)}
                onClick={() => onNavigate(index)}
              >
                {owner.id === arrivingTurnId
                  ? <ArrivingDot id={owner.id} />
                  : <span className="turn-dot" />}
              </button>
            )
          })}
        </span>
      </Tooltip>
    </ScrollContainer>
  )
})
