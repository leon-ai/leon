import { createContext, useContext, useLayoutEffect, type ReactNode, useRef, useState } from 'react'
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

import { introductionNameQuestion, INTRODUCTION_OPENING, INTRODUCTION_QUESTIONS, INTRODUCTION_SAVES, HOME_MESSAGE } from '../../../../bridges/runtime/contracts/onboarding'
import { AMBIENT_CONDITIONS_QUERY_KEY } from '@/data/ambient-conditions'
import { sessionsQueryOptions, SessionStatus, type SessionsPage } from '@/data/sessions'
import { workspaceListQueryKey } from '@/data/workspaces'
import { FeedTurnStatus, type FeedEntry } from '@/data/feed'
import { Button } from '@/components/button'
import { useIntroductionControls, IntroductionChoices } from '@/components/onboarding/personalization'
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
  remembered?: string | undefined
  saved?: string | undefined
  skipped?: boolean
}

function leonMessage(id: string, finalAnswer: string, saved?: string): FeedEntry {
  return { id, role: 'leon', status: FeedTurnStatus.Completed, activities: saved
    ? [{ type: 'summary', id: 'saved-' + id, iconName: 'brain', content: saved }]
    : [], durationMs: 0, finalAnswer }
}

const PROMPTS = ['name', 'music', 'city', 'interest', 'folder', 'confirm', 'home'] as const
const REVIEW = 'What do you remember about me?'

/** Use the full session view with sample answers, isolated from the owner's history and profile. */
export function PersonalizationPreview({ onRestart, onClose, suggestedName }: {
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
  const [mode, setMode] = useState<'talking' | 'finished' | 'review'>('talking')
  const name = turns[0]?.remembered ? turns[0].answer : undefined
  const questions = {
    ...INTRODUCTION_QUESTIONS,
    name: introductionNameQuestion(suggestedName),
    music: (name ? `Nice to meet you, ${name}. ` : '') + INTRODUCTION_QUESTIONS.music,
    folder: 'Would you like me to look at a sample folder? I’d share what I read with your chosen model. You decide what I remember.',
    confirm: 'I found sketches and planting notes in the sample folder. Should I remember that you’re planning a garden?'
  }
  const stage = PROMPTS[turns.length] ?? 'home'
  // Skipping the sample folder also removes its dependent consent question.
  const step = stage === 'confirm' && turns.at(-1)?.skipped ? 'home' : stage
  const sample = step === 'folder' || step === 'confirm'
  const remembered = turns.flatMap((turn) => turn.remembered ? [turn.remembered] : [])
  const review = remembered.length
    ? `I’ll remember ${new Intl.ListFormat('en').format(remembered)}.`
    : 'I haven’t saved any details about you.'
  const question = mode === 'talking' ? questions[step] : mode === 'finished' ? HOME_MESSAGE : review

  useLayoutEffect(() => {
    const preview = dialog.current!
    preview.showModal()
    return () => preview.close()
  }, [])

  function reply(answer?: string, memory?: string): void {
    // Undo changes what Leon remembers, leaving the original conversation and activity intact.
    const saved = step === 'confirm' && memory ? 'I saved your garden plans in OWNER.md.'
      : memory && (step === 'name' || step === 'city' || step === 'interest') ? INTRODUCTION_SAVES[step] : undefined
    setTurns([...turns, { question, answer: answer ?? 'Skip', skipped: !answer, remembered: memory, saved }])
  }

  const entries: FeedEntry[] = INTRODUCTION_OPENING.map((line, index) => leonMessage(`opening-${index}`, line))
  for (const [index, turn] of turns.entries()) {
    entries.push(leonMessage(`question-${index}`, turn.question, turns[index - 1]?.saved),
      { id: `reply-${index}`, role: 'owner', content: turn.answer })
  }
  const questionId = mode === 'finished' ? 'farewell' : `question-${turns.length}`
  entries.push(leonMessage(questionId, question, turns.at(-1)?.saved))

  const introduction = useIntroductionControls(mode === 'talking' ? {
    step: sample ? 'home' : step,
    playOpening: true,
    suggestedName,
    memories: turns.flatMap((turn, index) => turn.remembered ? [<Button key={index}
      onClick={() => setTurns(turns.map((item, i) => i === index ? { ...item, remembered: undefined } : item))}>
      Undo · {turn.answer}
    </Button>] : []),
    onRespond: (input) => {
      if (input.action === 'finish') {
        previewCompletionSound()
        setMode('finished')
      } else if (input.action === 'skip') {
        reply()
      } else {
        const value = input.answer
        reply(value, step === 'name' ? `to call you ${value}` : step === 'city' ? `your city is ${value}`
          : step === 'interest' ? `your interest in ${value}` : undefined)
      }
    },
    extraChoices: sample ? <IntroductionChoices key={step} title={question} options={[
      { value: 'accept', label: step === 'folder' ? 'Use sample folder' : 'Remember this' },
      { value: 'skip', label: 'Skip' }
    ]} onChoose={(value) => {
      if (value === 'skip') {
        reply()
      } else if (step === 'folder') {
        reply('Use sample folder')
      } else {
        reply('Remember this', 'that you’re planning a garden')
      }
    }} /> : null
  } : undefined)
  const composer = introduction?.composer ?? <div className="configuration-actions">
    <Button onClick={onRestart}>Replay introduction</Button>
    {mode === 'finished' && <Button variant="primary" onClick={() => {
      reply(REVIEW)
      setMode('review')
    }}>{REVIEW}</Button>}
  </div>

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
            <SessionView followLatest playOpening={introduction?.playOpening}
              responseChoices={introduction?.choices} entries={entries} historicalIds={entries.map((entry) => entry.id)} composer={composer} />
          </PageContainer>
        </main>
      </div>
    </QueryClientProvider>
  </dialog>
}
