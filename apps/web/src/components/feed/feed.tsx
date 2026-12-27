import {
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
  type Ref
} from 'react'
import { observeElementOffset, useVirtualizer } from '@tanstack/react-virtual'
import { clsx } from 'clsx'

import type { FeedEntry } from '@/data/feed'
import { LeonMessage } from '@/components/leon-message'
import { Message } from '@/components/message'
import { OwnerMessage } from '@/components/owner-message'
import { FeedAnimationProvider } from '@/components/streaming-text'
import { ConversationDetailsProvider } from '@/data/conversation-details'
import { ActivityDetailsProvider } from '@/components/activity-details/activity-details-provider'
import { VisualPreviewProvider } from '@/components/visual-preview/visual-preview'
import { Button } from '@/components/button'
import { Loader } from '@/components/loader'
import { TurnNavigator } from './turn-navigator'
import { createFastScrollDriver } from './fast-scroll'

import './feed-scrim.sass'
import './feed.sass'

const FEED_TURN_ESTIMATED_HEIGHT = 608
const FEED_OVERSCAN_COUNT = 1
// Keep short turns active when their owner message is aligned at the top.
const MAX_READING_LINE_PX = 160
const OWNER_MESSAGE_REVEAL_SCROLL_PROGRESS = .33
const REDUCED_MOTION_MEDIA_QUERY = '(prefers-reduced-motion: reduce)'
const SCROLL_POSITION_TOLERANCE_PX = 1
const SCROLL_SETTLE_DELAY_MS = 100
const SCROLL_TO_BOTTOM_THRESHOLD_PX = 64
const HISTORY_PREFETCH_DISTANCE_PX = 600

/**
 * Exposes feed navigation without duplicating its virtualized scroll lifecycle.
 */
export interface FeedHandle {
  scrollToBottom: () => void
}

interface FeedProps {
  entries: FeedEntry[]
  enteringId?: string | undefined
  onScrollToBottomVisibilityChange?: (visible: boolean) => void
  ref?: Ref<FeedHandle>
  historicalIds?: readonly string[]
  responseChoices?: ReactNode
  sessionId?: string
  history?: {
    canLoad: boolean
    isLoading: boolean
    isError: boolean
    onLoad: () => void
    onRetry: () => void
  }
}

interface FeedTurn {
  entries: FeedEntry[]
  id: string
}

function groupEntriesByTurn(entries: FeedEntry[]): FeedTurn[] {
  const turns: FeedTurn[] = []

  for (const entry of entries) {
    const currentTurn = turns.at(-1)

    if (entry.role === 'owner' || entry.origin === 'pulse' || currentTurn === undefined) {
      turns.push({
        id: entry.id,
        entries: [entry]
      })
      continue
    }

    currentTurn.entries.push(entry)
  }

  return turns
}

// Keep scroll-range updates outside unchanged message content and providers.
const FeedEntryContent = memo(function FeedEntryContent({ entry, entering, sessionId, latestOwnerMessageId }: {
  entering: boolean
  entry: FeedEntry
  sessionId: string | undefined
  latestOwnerMessageId: string | undefined
}) {
  return (
    <div className={clsx('feed-entry', { 'introduction-reply': entering })}>
      <Message role={entry.role}>
        {entry.role === 'owner' ? (
          <OwnerMessage animationId={`${entry.id}:owner`} timestamp={entry.sentAt}
            attachments={entry.artifacts?.map((file) => ({
              id: file.id, filename: file.filename, mediaType: file.mime_type, url: file.url
            }))}>
            {entry.content}
          </OwnerMessage>
        ) : (
          <ConversationDetailsProvider sessionId={sessionId} messageId={entry.responseId ?? entry.id} latestOwnerMessageId={latestOwnerMessageId}>
            <LeonMessage entry={entry} />
          </ConversationDetailsProvider>
        )}
      </Message>
    </div>
  )
})

export function Feed({
  entries,
  enteringId,
  onScrollToBottomVisibilityChange,
  ref,
  historicalIds,
  responseChoices,
  sessionId,
  history
}: FeedProps) {
  const feedRef = useRef<HTMLElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const [activeTurn, setActiveTurn] = useState(0)
  const [arrivingTurnId, setArrivingTurnId] = useState<string>()
  const bottomMaskRef = useRef<HTMLDivElement>(null)
  const previousTurnCountRef = useRef<number | null>(null)
  const previousFirstTurnRef = useRef<string | undefined>(undefined)
  const scrimRef = useRef<HTMLDivElement>(null)
  const topMaskRef = useRef<HTMLDivElement>(null)
  const scrollToBottomVisibleRef = useRef(false)
  const requestedHistoryRef = useRef(false)
  const inspectingDetailsRef = useRef(false)
  const [isInspectingDetails, setIsInspectingDetails] = useState(false)
  const [isScrollToBottomVisible, setIsScrollToBottomVisible] = useState(false)
  const fastScroll = useMemo(createFastScrollDriver, [])
  const turns = useMemo(() => groupEntriesByTurn(entries), [entries])
  const latestOwnerMessageId = useMemo(() => entries.findLast((entry) => entry.role === 'owner')?.id, [entries])
  const destinations = useMemo(() => turns.flatMap((turn, index) => {
    const owner = turn.entries[0]

    return owner?.role === 'owner' ? [{ owner, index }] : []
  }), [turns])
  const getTurnKey = useCallback((index: number) => turns[index]?.id ?? index, [turns])
  const turnCount = turns.length
  const historyRef = useRef(history)
  const resumeFollowing = useCallback((): void => {
    inspectingDetailsRef.current = false
    setIsInspectingDetails(false)
  }, [])

  useLayoutEffect(() => {
    // The virtualizer keeps its offset subscription for the scroll element's
    // lifetime; page completions must reach that subscription without rebinding it.
    historyRef.current = history
  }, [history])

  const virtualizer = useVirtualizer({
    count: turnCount,
    scrollToFn: fastScroll.scrollToFn,
    // The page owns vertical scrolling so its scrollbar remains at the
    // viewport edge instead of being constrained to the content column.
    getScrollElement: () =>
      feedRef.current?.closest<HTMLElement>('.app-main') ?? null,
    getItemKey: getTurnKey,
    estimateSize: () => FEED_TURN_ESTIMATED_HEIGHT,
    overscan: FEED_OVERSCAN_COUNT,
    // Manual disclosures grow below their headings. History prepends and new
    // turns retain TanStack's key-preserving end anchor.
    anchorTo: isInspectingDetails && previousFirstTurnRef.current === turns[0]?.id &&
      previousTurnCountRef.current === turnCount ? 'start' : 'end',
    // ResizeObserver already runs before paint. Deferring it another frame
    // lets streamed content outgrow the virtual height and scroll anchor.
    useAnimationFrameWithResizeObserver: false,
    observeElementOffset: (instance, onOffsetChange) =>
      observeElementOffset(instance, (offset, isScrolling) => {
        // Read geometry before TanStack synchronously commits a new row range.
        // Reading it afterwards forces layout for the rows that just mounted.
        const element = instance.scrollElement
        const distanceFromEnd = element
          ? Math.max(0, element.scrollHeight - element.clientHeight - offset)
          : Infinity

        const readingLine = Math.min((element?.clientHeight ?? 0) / 3, MAX_READING_LINE_PX)
        // The feed padding and history loader sit above the virtual rows.
        const position = offset + Math.max(0, readingLine - (contentRef.current?.offsetTop ?? 0))

        onOffsetChange(offset, isScrolling)
        if (instance.options.count > 1) {
          setActiveTurn(instance.getVirtualItemForOffset(position)?.index ?? 0)
        }

        if (inspectingDetailsRef.current && isScrolling &&
          instance.scrollDirection === 'forward' && distanceFromEnd <= SCROLL_POSITION_TOLERANCE_PX) {
          resumeFollowing()
        }

        const currentHistory = historyRef.current
        if (
          currentHistory?.canLoad && isScrolling &&
          instance.scrollDirection === 'backward' && offset < HISTORY_PREFETCH_DISTANCE_PX
        ) {
          requestedHistoryRef.current = true
          currentHistory.onLoad()
        }

        // Reuse the virtualizer's observer; only visibility changes enter React.
        // Once revealed, keep the control available until the owner reaches the end.
        const visible = instance.options.count > 0 &&
          distanceFromEnd > SCROLL_TO_BOTTOM_THRESHOLD_PX &&
          (scrollToBottomVisibleRef.current ||
            (isScrolling && instance.scrollDirection === 'backward'))

        if (visible !== scrollToBottomVisibleRef.current) {
          scrollToBottomVisibleRef.current = visible
          setIsScrollToBottomVisible(visible)
        }
      })
  })
  const totalSize = virtualizer.getTotalSize()

  function handleDisclosureClick(event: MouseEvent<HTMLElement>): void {
    if (!(event.target instanceof Element) || !event.target.closest('button[aria-expanded]')) {
      return
    }

    fastScroll.cancel()
    virtualizer.cancelScroll()
    inspectingDetailsRef.current = true
    setIsInspectingDetails(true)
  }

  useEffect(() => {
    const scroller = virtualizer.scrollElement
    if (!history?.canLoad || history.isLoading || history.isError || !scroller ||
      (virtualizer.scrollOffset ?? Infinity) >= HISTORY_PREFETCH_DISTANCE_PX) {
      return
    }
    // Recheck after a page or measurement arrives, even without another scroll.
    // Short windows can fill themselves; opening a tall session still starts at its end.
    if (requestedHistoryRef.current || scroller.scrollHeight <= scroller.clientHeight + SCROLL_POSITION_TOLERANCE_PX) {
      requestedHistoryRef.current = true
      history.onLoad()
    }
  }, [history?.canLoad, history?.isLoading, history?.isError, history?.onLoad, totalSize, virtualizer])

  const navigate = useCallback((index?: number): void => {
    resumeFollowing()
    fastScroll.cancel()

    const behavior = window.matchMedia(REDUCED_MOTION_MEDIA_QUERY).matches
      ? 'auto'
      : 'smooth'

    if (index === undefined) {
      virtualizer.scrollToEnd({ behavior })
    } else {
      virtualizer.scrollToIndex(index, { align: 'start', behavior })
    }
  }, [fastScroll, virtualizer, resumeFollowing])

  useImperativeHandle(ref, () => ({
    scrollToBottom: () => navigate()
  }), [navigate])

  useLayoutEffect(() => {
    if (isInspectingDetails && !scrollToBottomVisibleRef.current &&
      !virtualizer.isAtEnd(SCROLL_TO_BOTTOM_THRESHOLD_PX)) {
      scrollToBottomVisibleRef.current = true
      setIsScrollToBottomVisible(true)
    }

    // Disclosure resizing can reach the end without emitting a scroll event.
    if (
      scrollToBottomVisibleRef.current &&
      (previousTurnCountRef.current !== turnCount ||
        virtualizer.isAtEnd(SCROLL_TO_BOTTOM_THRESHOLD_PX))
    ) {
      scrollToBottomVisibleRef.current = false
      setIsScrollToBottomVisible(false)
    }
  }, [isInspectingDetails, totalSize, turnCount, virtualizer])

  useLayoutEffect(() => {
    onScrollToBottomVisibilityChange?.(isScrollToBottomVisible)
  }, [isScrollToBottomVisible, onScrollToBottomVisibilityChange])

  useLayoutEffect(() => {
    const feed = feedRef.current
    const bottomMask = bottomMaskRef.current
    const scrollElement = feed?.closest<HTMLElement>('.app-main')
    const scrim = scrimRef.current
    const topMask = topMaskRef.current

    if (
      feed === null ||
      bottomMask === null ||
      scrollElement === undefined ||
      scrollElement === null ||
      scrim === null ||
      topMask === null
    ) {
      return undefined
    }

    const observedFeed = feed
    const observedLayers = [bottomMask, topMask, scrim]
    const observedScrollElement = scrollElement
    const sessionPage = feed.closest<HTMLElement>('.session-page')
    const composer = sessionPage?.querySelector<HTMLElement>('.session-page-composer')

    // Fixed elements use the viewport as their containing block, so measure
    // the feed to account for the main scrollbar and sidebar transitions.
    function updateLayerBounds(): void {
      const feedBounds = observedFeed.getBoundingClientRect()
      if (composer) {
        sessionPage?.style.setProperty('--session-composer-height', `${composer.getBoundingClientRect().height}px`)
      }

      for (const layer of observedLayers) {
        layer.style.left = `${feedBounds.left}px`
        layer.style.width = `${feedBounds.width}px`
      }
    }

    const resizeObserver = new ResizeObserver(updateLayerBounds)
    resizeObserver.observe(observedFeed)
    resizeObserver.observe(observedScrollElement)
    if (composer) {
      resizeObserver.observe(composer)
    }
    updateLayerBounds()

    return () => resizeObserver.disconnect()
  }, [])

  useLayoutEffect(() => {
    return () => {
      // A detached virtualizer drops its pending scroll. Reattachment must
      // establish the initial position even when the turn data is unchanged.
      previousTurnCountRef.current = null
      previousFirstTurnRef.current = undefined
      fastScroll.cancel()
    }
  }, [fastScroll])

  useLayoutEffect(() => {
    const previousTurnCount = previousTurnCountRef.current
    const previousFirstTurn = previousFirstTurnRef.current
    previousFirstTurnRef.current = turns[0]?.id

    if (previousFirstTurn && previousFirstTurn !== turns[0]?.id) {
      const previousFirstIndex = turns.findIndex((turn) => turn.id === previousFirstTurn)
      if (previousFirstIndex > 0) {
        previousTurnCountRef.current = turnCount
        // Preserve the visible anchor when older history is prepended.
        return
      }
    }

    if (turnCount === 0) {
      // An empty loading frame is not an initial conversation position.
      previousTurnCountRef.current = null
      return
    }

    if (previousTurnCount === turnCount) {
      return
    }

    const isInitialPosition = previousTurnCount === null
    const latestTurnIndex = turnCount - 1
    previousTurnCountRef.current = turnCount
    resumeFollowing()

    if (isInitialPosition) {
      virtualizer.scrollToEnd({ behavior: 'auto' })
      return
    }

    if (turnCount > previousTurnCount) {
      setArrivingTurnId(turns[latestTurnIndex]?.id)
    }

    // Each turn owns its reveal scroll; an older virtualizer target must not
    // keep correcting the viewport after a new turn takes over.
    fastScroll.cancel()
    virtualizer.cancelScroll()

    const feedElement = feedRef.current
    const scrollElement = feedElement?.closest<HTMLElement>('.app-main')
    const previousTurnElement = feedElement?.querySelector<HTMLElement>(
      `[data-index="${latestTurnIndex - 1}"]`
    )
    const latestTurnElement = feedElement?.querySelector<HTMLElement>(
      `[data-index="${latestTurnIndex}"]`
    )

    if (
      feedElement === null ||
      scrollElement === undefined ||
      scrollElement === null ||
      latestTurnElement === undefined ||
      latestTurnElement === null
    ) {
      return
    }

    const observedLatestTurnElement = latestTurnElement
    const observedScrollElement = scrollElement

    // The former latest turn just lost its viewport minimum. Refresh that
    // measurement before deriving the new turn's final scroll destination.
    if (previousTurnElement !== undefined && previousTurnElement !== null) {
      virtualizer.resizeItem(
        latestTurnIndex - 1,
        previousTurnElement.getBoundingClientRect().height
      )
    }

    virtualizer.resizeItem(
      latestTurnIndex,
      observedLatestTurnElement.getBoundingClientRect().height
    )

    // Pausing the existing entrance animation keeps the owner message at its
    // initial invisible frame while still reserving its full layout space.
    observedLatestTurnElement.classList.add('feed-turn-awaiting-owner')

    let ownerMessageRevealed = false
    let scrollStartOffset: number
    let scrollTargetOffset: number
    let scrollSettleTimeout: number | undefined

    function revealOwnerMessage(): void {
      if (ownerMessageRevealed) {
        return
      }

      ownerMessageRevealed = true
      observedLatestTurnElement.classList.remove('feed-turn-awaiting-owner')
      observedScrollElement.removeEventListener('scroll', handleScroll)
      observedScrollElement.removeEventListener('scrollend', revealOwnerMessage)
      window.clearTimeout(scrollSettleTimeout)
    }

    function scheduleOwnerReveal(): void {
      window.clearTimeout(scrollSettleTimeout)
      scrollSettleTimeout = window.setTimeout(revealOwnerMessage, SCROLL_SETTLE_DELAY_MS)
    }

    function handleScroll(): void {
      const totalDistance = Math.abs(scrollTargetOffset - scrollStartOffset)
      const travelledDistance = Math.abs(
        observedScrollElement.scrollTop - scrollStartOffset
      )

      if (
        totalDistance <= SCROLL_POSITION_TOLERANCE_PX ||
        travelledDistance / totalDistance >=
          OWNER_MESSAGE_REVEAL_SCROLL_PROGRESS
      ) {
        revealOwnerMessage()
        return
      }

      scheduleOwnerReveal()
    }

    const animationFrame = window.requestAnimationFrame(() => {
      const feedTopClearance = Number.parseFloat(
        window.getComputedStyle(feedElement).paddingTop
      )
      const currentOffset = scrollElement.scrollTop
      // Measure inside the scroll viewport so window chrome and scroll limits
      // are accounted for when deciding whether the turn needs to move.
      const desiredOffset = currentOffset +
        observedLatestTurnElement.getBoundingClientRect().top -
        scrollElement.getBoundingClientRect().top -
        scrollElement.clientTop -
        feedTopClearance
      const targetOffset = Math.max(0, Math.min(
        desiredOffset,
        scrollElement.scrollHeight - scrollElement.clientHeight
      ))
      const shouldReduceMotion = window.matchMedia(
        REDUCED_MOTION_MEDIA_QUERY
      ).matches

      if (
        shouldReduceMotion ||
        Math.abs(targetOffset - currentOffset) <=
          SCROLL_POSITION_TOLERANCE_PX
      ) {
        scrollElement.scrollTo({ top: targetOffset, behavior: 'auto' })
        revealOwnerMessage()
        return
      }

      scrollStartOffset = currentOffset
      scrollTargetOffset = targetOffset
      observedScrollElement.addEventListener('scroll', handleScroll, {
        passive: true
      })
      observedScrollElement.addEventListener('scrollend', revealOwnerMessage, {
        once: true
      })

      // A scroll interrupted before its first movement can emit no events.
      scheduleOwnerReveal()
      scrollElement.scrollTo({
        top: targetOffset,
        behavior: 'smooth'
      })
    })

    return () => {
      window.cancelAnimationFrame(animationFrame)
      revealOwnerMessage()
    }
  }, [turnCount, fastScroll, virtualizer, resumeFollowing])

  return (
    <FeedAnimationProvider live={Boolean(sessionId)} {...(historicalIds ? { historicalIds } : {})}>
      <VisualPreviewProvider key={sessionId}>
        <ActivityDetailsProvider entries={entries} sessionId={sessionId}>
          {destinations.length > 1 && (
            <TurnNavigator
              turns={destinations}
              activeTurn={activeTurn}
              arrivingTurnId={arrivingTurnId}
              onNavigate={navigate}
            />
          )}
          <section ref={feedRef} className={clsx('feed', {
            'feed-with-history': history?.canLoad || requestedHistoryRef.current
          })} aria-label="Session messages" onClickCapture={handleDisclosureClick}>
            <div
              ref={scrimRef}
              className="feed-scrim"
              aria-hidden="true"
            />
            {(history?.canLoad || requestedHistoryRef.current) && (
              <div className="feed-history">
                {history?.isLoading ? <Loader size="sm" label="Loading earlier messages…" /> : history?.isError ? (
                  <>
                    <span>I couldn’t load earlier messages.</span>
                    <Button size="sm" ariaLabel="Retry loading earlier messages" onClick={history.onRetry}>Retry</Button>
                  </>
                ) : null}
              </div>
            )}
            <div
              ref={contentRef}
              className="feed-virtual-content"
              style={{ height: `${totalSize}px` }}
            >
              {virtualizer.getVirtualItems().map((virtualItem) => {
                const turn = turns[virtualItem.index]

                if (turn === undefined) {
                  return null
                }

                const isLatestTurn = virtualItem.index === turnCount - 1

                return (
                  <div
                    key={turn.id}
                    ref={virtualizer.measureElement}
                    className={clsx('feed-turn', {
                      'feed-turn-latest': isLatestTurn
                    })}
                    data-index={virtualItem.index}
                    style={{ transform: `translateY(${virtualItem.start}px)` }}
                  >
                    {turn.entries.map((entry) => (
                      <FeedEntryContent key={entry.id} entry={entry} entering={entry.id === enteringId}
                        sessionId={sessionId} latestOwnerMessageId={latestOwnerMessageId} />
                    ))}
                    {isLatestTurn && turn.entries.at(-1)?.role === 'leon' && responseChoices}
                  </div>
                )
              })}
            </div>
            <div
              ref={topMaskRef}
              className="feed-mask feed-mask-top"
              aria-hidden="true"
            />
            <div
              ref={bottomMaskRef}
              className="feed-mask feed-mask-bottom"
              aria-hidden="true"
            />
          </section>
        </ActivityDetailsProvider>
      </VisualPreviewProvider>
    </FeedAnimationProvider>
  )
}
