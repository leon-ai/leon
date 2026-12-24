import { useRef, useState, type ReactNode } from 'react'
import { queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { ChoiceWidget, type ChoiceOption } from '../../../../../aurora/src/v2/widgets/choice'
import {
  INTRODUCTION_FIELDS, INTRODUCTION_DETAIL_LIMIT, INTRODUCTION_REPLY_LIMIT,
  FELLOW_CONSENT, MUSIC_CHOICES, STARTER_TIMEOUT_MS,
  introductionReply, introductionReplyId,
  type IntroductionResponse, type IntroductionDetails, type IntroductionField
} from '../../../../../bridges/runtime/contracts/onboarding'
import { useIntroductionMusic } from './introduction-music'
import { Button } from '@/components/button'
import { Input } from '@/components/input'
import { QueryInput, type QueryInputHandle } from '@/components/query-input'
import { WorkingMessage } from '@/components/working-message'
import { requestAPI } from '@/data/api'
import { beginConversationTurn, conversationQueryOptions } from '@/data/conversation-queries'
import { useProfile } from '@/data/profile'
import { PROFILE_AUTH_QUERY_KEY } from '@/data/profile-query'
import { useOnboarding, useOnboardingView, type Introduction } from '@/data/onboarding'
import { previewCompletionSound } from '@/utils/sounds'

import './personalization.sass'

// Give the server time to return its fallback after the inference deadline.
const STARTER_REQUEST_TIMEOUT_MS = STARTER_TIMEOUT_MS + 1_000
const HOME_CHOICES = [
  { value: 'home', label: 'Let’s go home' },
  { value: 'review', label: 'Review what I shared' }
]

/** Use the ordinary single-choice widget without adding another card to the conversation. */
export function IntroductionChoices({ title, options, onChoose }: {
  title: string
  options: ChoiceOption[]
  onChoose: (choice: string) => void | Promise<void>
}) {
  return <ChoiceWidget unframed title={title} options={options} onSubmit={([value]) => {
    if (value) {
      return onChoose(value)
    }
  }} />
}

/**
 * Offer an editable first message in the last turn. Starting a draft clears the choices.
 */
export function useFirstMessages(messages?: string[]) {
  const ref = useRef<QueryInputHandle>(null)
  const [dismissed, setDismissed] = useState(false)

  function dismiss(): void {
    setDismissed(true)
  }

  function choose(message: string): void {
    dismiss()
    ref.current?.suggest(message)
  }

  const choices = messages?.length && !dismissed
    ? <div className="introduction-choices">
        <IntroductionChoices title="Suggested messages" onChoose={choose}
          options={messages.map((label) => ({ label, value: label }))} />
      </div>
    : undefined

  const composerProps = choices ? { ref, onDraftOccupied: dismiss } : {}
  return { choices, composerProps }
}

/** Refresh the same session after each reply, including the last one. */
export function useSessionIntroduction(sessionId: string) {
  const profile = useProfile()
  const client = useQueryClient()
  const { status, key } = useOnboarding()
  const introduction = status?.introduction
  const step = introduction?.step
  const conversation = conversationQueryOptions(profile, sessionId).queryKey
  const [revision, setRevision] = useState(0)
  const prepare = introduction?.sessionId === sessionId && step === 'home'
  const starterOptions = queryOptions({
    queryKey: ['first-query-suggestions', profile, sessionId, revision],
    queryFn: ({ signal }) => requestAPI<string[]>('onboarding/starters', {
      method: 'POST',
      signal: AbortSignal.any([signal, AbortSignal.timeout(STARTER_REQUEST_TIMEOUT_MS)])
    }),
    networkMode: 'always', retry: false, staleTime: Infinity, gcTime: 0, meta: { errorToast: false }
  })
  const starters = useQuery({ ...starterOptions, enabled: prepare })
  const response = useMutation({
    networkMode: 'always', gcTime: 0, meta: { errorToast: false },
    onMutate: async (input: IntroductionResponse) => {
      // Join the review’s in-flight request before finishing setup. A failed
      // prefetch leaves the finish response’s fallback choices available.
      if (input.action === 'finish' && prepare && !starters.isError) {
        await client.prefetchQuery(starterOptions)
      }

      // Review edits and undo stay mounted on failure. Only conversational replies start a turn.
      if (step && step !== 'review' && step !== 'home' && input.action !== 'undo') {
        await beginConversationTurn(profile, sessionId, {
          id: introductionReplyId(introduction?.turn ?? 0),
          query: introductionReply(step, input)
        })
      }
    },
    onError: () => client.invalidateQueries({ queryKey: conversation, exact: true }),
    mutationFn: (input: IntroductionResponse) =>
      requestAPI<{ introduction: Introduction | null, starters?: string[] }>('onboarding', {
        method: 'POST', body: JSON.stringify({ step, ...input })
      }),
    onSuccess: async (result, input) => {
      await client.invalidateQueries({ queryKey: conversation, exact: true })
      if (result.introduction) {
        client.setQueryData(key, { ...status, introduction: result.introduction })
        if (input.action === 'undo') {
          // A delayed result must never put a removed detail back on screen.
          setRevision((value) => value + 1)
        }
      } else {
        previewCompletionSound()
        client.setQueryData(PROFILE_AUTH_QUERY_KEY, { authenticated: true, profile_name: profile })
        client.removeQueries({ queryKey: key })
      }
    }
  })
  const controls = useIntroductionControls(introduction?.sessionId === sessionId ? {
    ...introduction,
    shareMetrics: Boolean(status?.shareMetrics),
    playOpening: Boolean(status?.playOpening),
    suggestedName: introduction.suggestedName,
    failed: response.isError,
    busy: response.isPending,
    // Keep the same activity visible through the final session refresh.
    preparing: response.isPending && response.variables?.action === 'finish',
    onRespond: async (input) => {
      await response.mutateAsync(input)
    },
    memories: introduction.remembered.map((field) => <Button key={field}
      onClick={() => response.mutate({ action: 'undo', step: field })}>Undo · {INTRODUCTION_FIELDS[field]}</Button>)
  } : undefined)

  const finished = response.data?.introduction === null
  return {
    controls,
    starters: finished ? starters.data ?? response.data?.starters : undefined
  }
}

interface IntroductionControlsProps extends Pick<Introduction, 'step' | 'turn' | 'details' | 'sources'> {
  shareMetrics?: boolean
  playOpening: boolean
  suggestedName?: string | undefined
  memories: ReactNode[]
  onRespond: (input: Exclude<IntroductionResponse, { action: 'undo' }>) => void | Promise<void>
  preparing?: boolean
  busy?: boolean
  failed?: boolean
}

// SessionView holds the first question back until the opening has played.
function QuestionView({ step }: Pick<Introduction, 'step'>): null {
  useOnboardingView(step)
  return null
}

/** Keep choices and music identical in a session and the local Aurora preview. */
export function useIntroductionControls(props?: IntroductionControlsProps) {
  const music = useIntroductionMusic(props?.step)
  if (!props) {
    return undefined
  }

  const { step, memories, onRespond, busy, failed, sources = [] } = props
  const suggestion = step === 'name' ? props.suggestedName : undefined
  const acceptsText = step !== 'music' && step !== 'home' && step !== 'review'
  const placeholder = step === 'fellows' || step === 'about' ? 'Message Leon'
    : step === 'name' ? (suggestion ? 'Or type your preferred or full name' : 'Preferred or full name')
    : acceptsText ? INTRODUCTION_FIELDS[step] : 'Choose a reply above'
  const composer = <QueryInput key={props.turn ?? step} autoFocus disabled={!acceptsText || Boolean(busy)}
    replyLimit={INTRODUCTION_REPLY_LIMIT} placeholder={props.preparing ? '' : placeholder}
    onSubmit={(answer) => onRespond({ action: 'reply', answer })} />
  const musicControl = music.playing && <div className="introduction-music">
    <Button variant="secondary" iconName="volume-mute" onClick={music.stop}>Stop music</Button>
  </div>
  const waiting = busy && step !== 'review' && step !== 'home'
  const choices = props.preparing ? <div role="status">
    <WorkingMessage phaseId="onboarding-starters" label="I’m getting a few ideas ready for you…" />
  </div> : waiting ? null : <section key={props.turn ?? step}
    className="introduction-choices" aria-label="Personalization" inert={Boolean(busy)}>
    {props.shareMetrics && <QuestionView step={step} />}
    {failed && <p role="alert">I couldn’t finish that step. Please try again or skip it.</p>}
    {music.unavailable && <p role="status">I couldn’t play the music. We can still chat.</p>}
    {step === 'review' ? <ReviewDetails details={props.details ?? {}} onRespond={onRespond} />
    : step === 'music' ?
      <IntroductionChoices title="Music" options={MUSIC_CHOICES} onChoose={async (choice) => {
        if (choice === 'play') {
          music.play()
        } else {
          music.stop()
        }
        try {
          await onRespond(choice === 'play' ? { action: 'reply', answer: MUSIC_CHOICES[0]!.label } : { action: 'skip' })
        } catch (error) {
          music.stop()
          throw error
        }
      }} />
    : acceptsText ? <IntroductionChoices title="Reply" options={[
        ...(step === 'fellows' && sources.length ? [{ value: 'import', label: FELLOW_CONSENT }] : []),
        ...(suggestion ? [{ value: 'confirm', label: 'Yes, call me ' + suggestion }] : []),
        { value: 'skip', label: 'Skip' }
      ]} onChoose={(choice) => {
        if (choice === 'import') {
          return onRespond({ action: 'import', sources: sources.map(({ id }) => id) })
        }
        return onRespond(choice === 'confirm' && suggestion
          ? { action: 'reply', answer: suggestion } : { action: 'skip' })
      }} />
      : <IntroductionReview memories={memories} finish={() => onRespond({ action: 'finish' })} />}
  </section>

  return { composer, choices, musicControl, playOpening: props.playOpening && step === 'name' }
}

function ReviewDetails({ details, onRespond }: Pick<IntroductionControlsProps, 'onRespond'> & { details: IntroductionDetails }) {
  const [values, setValues] = useState(details)

  return <form className="introduction-details" onSubmit={(event) => {
    event.preventDefault()
    void Promise.resolve(onRespond({ action: 'confirm', details: values })).catch(() => {
      // The mutation reports failures inline and keeps edits available for retry.
    })
  }}>
    <p>I’ll save only the details you keep. Our conversation stays in your history.</p>
    <p>To suggest things we can do together, I may share app names and saved details about
      your work, interests and city with your chosen model.</p>
    {(Object.keys(values) as IntroductionField[]).map((field) => <div key={field}>
      <label>{INTRODUCTION_FIELDS[field]}
        <Input ariaLabel={INTRODUCTION_FIELDS[field]} type={field === 'email' ? 'email' : 'text'}
          required maxLength={INTRODUCTION_DETAIL_LIMIT} value={values[field] ?? ''}
          onChange={(event) => setValues({ ...values, [field]: event.target.value })} />
      </label>
      <Button iconName="close" ariaLabel={'Remove ' + INTRODUCTION_FIELDS[field]} onClick={() => {
        const remaining = { ...values }
        delete remaining[field]
        setValues(remaining)
      }} />
    </div>)}
    <div>
      <Button onClick={() => onRespond({ action: 'skip' })}>Skip</Button>
      {Object.keys(values).length > 0 && <Button variant="primary" type="submit">Save these details</Button>}
    </div>
  </form>
}

function IntroductionReview({ memories, finish }: {
  memories: ReactNode[]
  finish: () => void | Promise<void>
}) {
  const [review, setReview] = useState(false)

  if (!review) {
    return <IntroductionChoices title="Go home" options={HOME_CHOICES}
      onChoose={(value) => value === 'home' ? finish() : setReview(true)} />
  }

  return <>
    <p>{memories.length ? 'Undo removes a detail from my memory. Our conversation stays here.'
      : 'I haven’t saved any personal details.'}</p>
    {memories.length > 0 && <div className="introduction-memories">{memories}</div>}
    <IntroductionChoices title="Go home" options={HOME_CHOICES.slice(0, 1)} onChoose={finish} />
  </>
}
