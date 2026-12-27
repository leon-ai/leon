import { createContext, useContext, useLayoutEffect, type ReactNode, useRef, useState } from 'react'
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

import {
  introductionFellowsQuestion, introductionQuestion, introductionReply, nextIntroductionStep, INTRODUCTION_OPENING,
  homeMessage, introductionSourceLabel, INTRODUCTION_REPLY_LIMIT, type IntroductionDetails, type IntroductionStep
} from '../../../../bridges/runtime/contracts/onboarding'
import { AMBIENT_CONDITIONS_QUERY_KEY } from '@/data/ambient-conditions'
import { sessionsQueryOptions, SessionStatus, type SessionsPage } from '@/data/sessions'
import { workspaceListQueryKey } from '@/data/workspaces'
import { FeedTurnStatus, type FeedEntry } from '@/data/feed'
import { starterOptions } from '@/data/starters'
import { SessionStarters } from '@/pages/new-session-page/session-starters'
import '@/pages/new-session-page/new-session-page.sass'
import { QueryInput, type QueryInputHandle } from '@/components/query-input'
import { Button } from '@/components/button'
import { useIntroductionControls } from '@/components/onboarding/personalization'
import { Vibes } from '@/components/vibes'
import { useMobileLayout } from '@/layout/app-layout/mobile-layout'
import { Sidebar } from '@/layout/sidebar'
import { PageContainer } from '@/layout/page-container'
import { SessionView } from '@/pages/session-page/session-view'
import { previewCompletionSound } from '@/utils/sounds'

import '@/layout/app-layout/app-layout.sass'

const Navigation = createContext<ReactNode>(null)

function PreviewSidebar() {
  return useContext(Navigation)
}

// Use a local route so the sidebar can read the active conversation without leaving Aurora.
function PreviewNavigation({ children }: { children: ReactNode }) {
  const [router] = useState(() => createRouter({
    history: createMemoryHistory(),
    routeTree: createRootRoute({ component: PreviewSidebar })
  }))

  return <Navigation value={children}><RouterProvider router={router} /></Navigation>
}

function previewClient(): QueryClient {
  const client = new QueryClient()
  client.setQueryData(starterOptions('', null).queryKey, [
    { theme: 'writing', message: 'Draft a reusable Obsidian note for planning third-grade science lessons.' },
    { theme: 'art', message: 'Suggest a few birds I might see in Vancouver and a watercolor palette for each.' }
  ])
  const now = Date.now()
  const page: SessionsPage = {
    sessions: [{
      id: 'introduction', title: 'Getting to know each other', isTitleGenerated: true,
      createdAt: now, updatedAt: now, lastMessageAt: now, isPinned: false,
      status: SessionStatus.Idle, modelTarget: null, messageCount: INTRODUCTION_OPENING.length + 1
    }],
    next_cursor: null, event_cursor: 0
  }

  // The preview has no active profile, so the sidebar never requests the owner's history.
  client.setQueryData(workspaceListQueryKey(''), { workspaces: [] })
  client.setQueryData([...AMBIENT_CONDITIONS_QUERY_KEY, ''], { mood: 'default' })
  client.setQueryData(sessionsQueryOptions('').queryKey, { pages: [page], pageParams: [null] })
  return client
}

interface IntroductionTurn {
  question: string
  answer: string
  saved?: string | undefined
}

function leonMessage(id: string, finalAnswer: string, saved?: string): FeedEntry {
  return { id, role: 'leon', status: FeedTurnStatus.Completed, activities: saved
    ? [{ type: 'summary', id: 'saved-' + id, iconName: 'brain', content: saved }]
    : [], durationMs: 0, finalAnswer }
}

const SOURCES = [
  {
    id: 'hermes', kind: 'memories' as const, fellow: 'Hermes Agent', count: 3,
    details: { interest: 'planning a garden', language: 'Norwegian', routine: 'Sunday walks by the fjord' }
  },
  {
    id: 'codex', kind: 'messages' as const, fellow: 'Codex', count: 148,
    details: {
      work: 'illustration', 'interest.2': 'sketching', project: 'A field guide to Nordic birds',
      communication: 'Show me a visual example before walking me through the details'
    }
  }
]
const REVIEW = 'What do you remember about me?'
/** Use the full session view with sample answers, isolated from the owner's history and profile. */
export function PersonalizationPreview({ onRestart, onClose, suggestedName, home }: {
  home: boolean
  suggestedName: string | undefined
  onRestart: () => void
  onClose: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [client] = useState(previewClient)
  const mobile = useMobileLayout()
  const [drawer, setDrawer] = useState(false)
  const drawerOpen = mobile && drawer
  const closeDrawer = (): void => {
    setDrawer(false)
  }
  const [turns, setTurns] = useState<IntroductionTurn[]>([])
  const [mode, setMode] = useState<'talking' | 'finished' | 'review' | 'sent'>(home ? 'finished' : 'talking')
  const composerRef = useRef<QueryInputHandle>(null)
  const [occupied, setOccupied] = useState(false)
  const [selected, setSelected] = useState<string[]>([])
  const coverage = { memories: 0, messages: 0 }
  const origins: IntroductionDetails = {}
  for (const source of SOURCES) {
    if (selected.includes(source.id)) {
      coverage[source.kind] += source.count
      for (const key of Object.keys(source.details) as (keyof IntroductionDetails)[]) {
        origins[key] = introductionSourceLabel(source.fellow, source.kind)
      }
    }
  }
  const [searched, setSearched] = useState(false)
  const [step, setStep] = useState<IntroductionStep>('name')
  const [details, setDetails] = useState<IntroductionDetails>(home
    ? { name: 'Alex', interest: 'drawing birds in watercolor', work: 'I teach third grade science', city: 'Vancouver' }
    : {})
  const review = Object.keys(details).length
    ? 'I’ll remember ' + new Intl.ListFormat('en').format(Object.values(details).filter((value) => value !== undefined)) + '.'
    : 'I haven’t saved any details about you.'
  const greeting = step === 'music' && details.name ? 'Nice to meet you, ' + details.name + '.\n\n' : ''
  const question = mode === 'finished' ? homeMessage(details.name) : mode === 'review' ? review
    : mode === 'sent' ? 'This is a preview. I haven’t sent your message.'
    : step === 'fellows' ? introductionFellowsQuestion(SOURCES.map(({ fellow }) => fellow), searched)
    : greeting + introductionQuestion(step, details, suggestedName)

  useLayoutEffect(() => {
    const preview = dialog.current!
    preview.showModal()
    return () => preview.close()
  }, [])

  const entries: FeedEntry[] = INTRODUCTION_OPENING.map((line, index) => leonMessage(`opening-${index}`, line))
  for (const [index, turn] of turns.entries()) {
    entries.push(leonMessage(`question-${index}`, turn.question, turns[index - 1]?.saved),
      { id: `reply-${index}`, role: 'owner', content: turn.answer })
  }
  const questionId = mode === 'finished' ? 'farewell' : `question-${turns.length}`
  entries.push(leonMessage(questionId, question, turns.at(-1)?.saved))

  const introduction = useIntroductionControls(mode === 'talking' ? {
    step, details, sources: SOURCES, turn: turns.length,
    origins, coverage,
    playOpening: true,
    suggestedName,
    memories: Object.entries(details).map(([field, value]) => <Button key={field}
      onClick={() => setDetails(Object.fromEntries(Object.entries(details).filter(([id]) => id !== field)))}>
      Undo · {value}
    </Button>),
    onRespond: (input) => {
      if (input.action === 'finish') {
        previewCompletionSound()
        setMode('finished')
        return
      }

      let next = { ...details }
      const answer = introductionReply(step, input)
      if (input.action === 'confirm') {
        next = input.details
      } else if (step === 'review') {
        next = {}
      } else if (input.action === 'import') {
        setSelected(input.sources)
        for (const source of SOURCES) {
          if (input.sources.includes(source.id)) {
            Object.assign(next, source.details)
          }
        }
      } else if (input.action === 'reply') {
        if (step === 'fellows') {
          setSearched(true)
          setTurns([...turns, { question, answer }])
          return
        } else if (step === 'about') {
          // Simulate one reply with multiple facts without sending preview text to a model.
          next = { family: 'My sister Mia', email: 'alex@example.com', ...next }
        } else if (step === 'name' || step === 'city') {
          next[step] = answer
        }
      }
      const saved = input.action === 'confirm' ? 'I saved your details in OWNER.md.' : undefined
      setTurns([...turns, { question, answer, saved }])
      setDetails(next)
      setStep(nextIntroductionStep(step, next))
    }
  } : undefined)
  const composer = introduction?.composer ?? <Button onClick={onRestart}>Replay introduction</Button>
  const homePage = <div className="new-session-page">
    <div className="new-session-page-composer">
      <QueryInput ref={composerRef} autoFocus introWave onOccupancyChange={setOccupied}
        replyLimit={INTRODUCTION_REPLY_LIMIT} onSubmit={(answer) => {
          setTurns([...turns, { question, answer }])
          setMode('sent')
        }} />
      {!occupied && <SessionStarters profile="" workspaceId={null} onChoose={(message) => {
        composerRef.current?.suggest(message)
      }} />}
    </div>
  </div>

  const actions = (
    <div className="configuration-actions">
      <Button onClick={onRestart}>Replay introduction</Button>
      <Button variant="primary" onClick={() => {
        setTurns([...turns, { question, answer: REVIEW }])
        setMode('review')
      }}>{REVIEW}</Button>
    </div>
  )

  return <dialog ref={dialog} className="personalization-preview" aria-label="Personalization preview" onCancel={onClose}>
    <div className="preview-exit">
      <Button ariaLabel="Exit preview" iconName="close" onClick={onClose} />
    </div>
    <QueryClientProvider client={client}>
      <div className="app-layout" data-onboarding={mode === 'talking' || undefined}
        data-welcome={mode !== 'talking' || undefined} data-drawer-open={drawerOpen || undefined}>
        {mode !== 'talking' && <>
          <Vibes animateTransitions={false} />
          <header className="mobile-app-bar" inert={drawerOpen}>
            <Button className="mobile-app-menu" iconName="sidebar-unfold" tone="muted"
              ariaLabel="Open navigation" ariaExpanded={drawerOpen} ariaControls="app-sidebar"
              onClick={() => setDrawer(true)} />
          </header>
          {drawerOpen && <div className="mobile-sidebar-backdrop" onClick={closeDrawer} aria-hidden="true" />}
          <PreviewNavigation>
            <Sidebar inert={!drawerOpen} mobile={mobile} drawerOpen={drawerOpen}
              onDrawerClose={closeDrawer} onSettings={closeDrawer} onInsights={closeDrawer} />
          </PreviewNavigation>
        </>}
        <main className="app-main" inert={drawerOpen}>
          <PageContainer>
            {mode === 'finished' && actions}
            {mode === 'finished' ? homePage : <SessionView playOpening={introduction?.playOpening}
              responseChoices={introduction?.choices} entries={entries} historicalIds={entries.map((entry) => entry.id)} composer={composer}>
              {introduction?.musicControl}
            </SessionView>}
          </PageContainer>
        </main>
      </div>
    </QueryClientProvider>
  </dialog>
}
