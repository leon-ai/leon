import { useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react'

import { INTRODUCTION_OPENING } from '../../../../../bridges/runtime/contracts/onboarding'
import { GuidedConversation } from '@/data/conversation-details'
import { getAnimationVisibility } from '@/utils/animation-visibility'
import { Feed } from '@/components/feed'

import './session-page.sass'

const OPENING_MESSAGE_INTERVAL_MS = 2_000

interface SessionViewProps extends ComponentProps<typeof Feed> {
  children?: ReactNode
  composer: ReactNode
  firstMessages?: ReactNode
  navigationKey?: string
  playOpening?: boolean | undefined
}

/** Share the live session's scroll viewport and measured composer position with previews. */
export function SessionView({
  navigationKey, children, composer, playOpening, entries, responseChoices, firstMessages, ...feed
}: SessionViewProps) {
  // The server has already saved the opening messages. Reveal them here without holding a request open.
  const [visible, setVisible] = useState(() =>
    playOpening && getAnimationVisibility() ? 1 : INTRODUCTION_OPENING.length + 1
  )
  const opening = playOpening && entries[0]?.role === 'leon' &&
    entries[0].finalAnswer === INTRODUCTION_OPENING[0]
  const waiting = opening && visible <= INTRODUCTION_OPENING.length
  const hideControls = waiting || (playOpening && !entries.length)

  useEffect(() => {
    if (!waiting) {
      return
    }
    const timer = window.setTimeout(() => setVisible(visible + 1), OPENING_MESSAGE_INTERVAL_MS)
    return () => window.clearTimeout(timer)
  }, [waiting, visible])

  const shown = waiting ? entries.slice(0, visible) : entries
  const latest = shown.at(-1)
  const guided = Boolean(hideControls || responseChoices !== undefined)
  const answerId = latest?.role === 'leon' && latest.finalAnswer ? latest.id : undefined
  const prior = useRef<{ id: string | undefined, key: string | undefined } | null>(null)
  const [arrival, setArrival] = useState<string>()

  // Saved introductions open at the current question. Only animate newly revealed replies.
  useLayoutEffect(() => {
    const previous = prior.current
    prior.current = guided && latest ? { id: answerId, key: navigationKey } : null
    const appended = previous && previous.key === navigationKey && previous.id !== answerId
    if (answerId && (waiting || appended) && getAnimationVisibility()) {
      setArrival(answerId)
    }
  }, [guided, latest, answerId, navigationKey, waiting])

  const greeting = waiting && visible === 1
  return <div className="session-page" onAnimationEnd={arrival ? (event) => {
    if (event.animationName === 'introduction-reply') {
      setArrival(undefined)
    }
  } : undefined}>
    {children}
    <GuidedConversation value={greeting ? 'greeting' : guided ? 'guided' : null}>
      <Feed key={navigationKey} {...feed} entries={shown} enteringId={arrival}
        responseChoices={hideControls ? null : responseChoices ?? firstMessages} />
    </GuidedConversation>
    <div className="session-page-composer">{!hideControls && composer}</div>
  </div>
}
