import { useState, type ReactNode } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { useMutation, useQueryClient } from '@tanstack/react-query'

import { ChoiceWidget, type ChoiceOption } from '../../../../../aurora/src/v2/widgets/choice'
import {
  INTRODUCTION_FIELDS, INTRODUCTION_DETAIL_LIMIT, INTRODUCTION_REPLY_LIMIT,
  FELLOW_CONSENT, MUSIC_CHOICES,
  introductionReply, introductionReplyId, introductionField, introductionLabel, introductionSourceLabel,
  type IntroductionResponse, type IntroductionField, type IntroductionKey, type IntroductionSource
} from '../../../../../bridges/runtime/contracts/onboarding'
import { useIntroductionMusic } from './introduction-music'
import { Button } from '@/components/button'
import { Icon } from '@/components/icon'
import { Input } from '@/components/input'
import { QueryInput } from '@/components/query-input'
import { starterOptions, starterQueryKey } from '@/data/starters'
import { useSessionSuggestionsEnabled } from '@/theme'
import { requestAPI } from '@/data/api'
import { beginConversationTurn, conversationQueryOptions } from '@/data/conversation-queries'
import { useProfile } from '@/data/profile'
import { PROFILE_AUTH_QUERY_KEY } from '@/data/profile-query'
import { useOnboarding, useOnboardingView, type Introduction } from '@/data/onboarding'
import { previewCompletionSound } from '@/utils/sounds'

import './personalization.sass'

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

/** Keep replies in the introduction until the owner finishes reviewing their details. */
export function useSessionIntroduction(sessionId: string) {
  const profile = useProfile()
  const client = useQueryClient()
  const { status, key } = useOnboarding()
  const introduction = status?.introduction
  const step = introduction?.step
  const conversation = conversationQueryOptions(profile, sessionId).queryKey
  const navigate = useNavigate()
  const suggestionsEnabled = useSessionSuggestionsEnabled()
  const response = useMutation({
    networkMode: 'always', gcTime: 0, meta: { errorToast: false },
    onMutate: async (input: IntroductionResponse) => {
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
      requestAPI<{ introduction: Introduction | null }>('onboarding', {
        method: 'POST', body: JSON.stringify({ step, ...input })
      }),
    onSuccess: async (result) => {
      await client.invalidateQueries({ queryKey: conversation, exact: true })
      if (result.introduction) {
        client.setQueryData(key, { ...status, introduction: result.introduction })
      } else {
        // Home joins the personalized request without delaying navigation.
        client.removeQueries({ queryKey: [...starterQueryKey, profile] })
        if (profile && suggestionsEnabled) {
          void client.prefetchQuery(starterOptions(profile, null, true))
        }
        previewCompletionSound()
        client.setQueryData(PROFILE_AUTH_QUERY_KEY, { authenticated: true, profile_name: profile })
        client.removeQueries({ queryKey: key })
        await navigate({ to: '/', replace: true })
      }
    }
  })
  return useIntroductionControls(introduction?.sessionId === sessionId ? {
    ...introduction,
    shareMetrics: Boolean(status?.shareMetrics),
    playOpening: Boolean(status?.playOpening),
    suggestedName: introduction.suggestedName,
    failed: response.isError,
    busy: response.isPending,
    onRespond: async (input) => {
      await response.mutateAsync(input)
    },
    memories: introduction.remembered.map((field) => <Button key={field}
      onClick={() => response.mutate({ action: 'undo', step: field })}>Undo · {introductionLabel(field)}</Button>)
  } : undefined)
}

interface IntroductionControlsProps extends Pick<Introduction, 'step' | 'turn' | 'details' | 'sources' | 'origins' | 'coverage'> {
  shareMetrics?: boolean
  playOpening: boolean
  suggestedName?: string | undefined
  memories: ReactNode[]
  onRespond: (input: Exclude<IntroductionResponse, { action: 'undo' }>) => void | Promise<void>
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
    replyLimit={INTRODUCTION_REPLY_LIMIT} placeholder={placeholder}
    onSubmit={(answer) => onRespond({ action: 'reply', answer })} />
  const musicControl = music.playing && <div className="introduction-music">
    <Button variant="secondary" iconName="volume-mute" onClick={music.stop}>Stop music</Button>
  </div>
  const waiting = busy && step !== 'review' && step !== 'home'
  const choices = waiting ? null : <section key={props.turn ?? step}
    className="introduction-choices" aria-label="Personalization" inert={Boolean(busy)}>
    {props.shareMetrics && <QuestionView step={step} />}
    {failed && <p role="alert">I couldn’t finish that step. Please try again or skip it.</p>}
    {music.unavailable && <p role="status">I couldn’t play the music. We can still chat.</p>}
    {step === 'review' ? <ReviewDetails {...props} />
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
    : step === 'fellows' && sources.length ? <FellowChoices sources={sources} onRespond={onRespond} />
    : acceptsText ? <IntroductionChoices title="Reply" options={[
        ...(suggestion ? [{ value: 'confirm', label: 'Yes, call me ' + suggestion }] : []),
        { value: 'skip', label: 'Skip' }
      ]} onChoose={(choice) => {
        return onRespond(choice === 'confirm' && suggestion
          ? { action: 'reply', answer: suggestion } : { action: 'skip' })
      }} />
      : <IntroductionReview memories={memories} finish={() => onRespond({ action: 'finish' })} />}
  </section>

  return { composer, choices, musicControl, playOpening: props.playOpening && step === 'name' }
}

function FellowChoices({ sources, onRespond }: Pick<IntroductionControlsProps, 'onRespond'> & {
  sources: IntroductionSource[]
}) {
  // A single selection covers only the files offered for this app and category.
  const groups = Map.groupBy(sources, ({ fellow, kind }) => introductionSourceLabel(fellow, kind))
  const labels = [...groups.keys()]

  return <>
    <ChoiceWidget unframed multiple title="Sources" submitLabel={FELLOW_CONSENT}
      options={labels.map((label) => ({ label, value: label }))}
      initialValue={labels} onSubmit={(selected) => onRespond({
        action: 'import', sources: selected.flatMap((label) => groups.get(label)?.map(({ id }) => id) ?? [])
      })} />
    <Button onClick={() => onRespond({ action: 'skip' })}>Skip</Button>
  </>
}

const REVIEW_GROUPS = [
  { title: 'A little about you', icon: 'user-settings', fields: ['name', 'fullName', 'city', 'language', 'background', 'email'] },
  { title: 'What you’re building', icon: 'lightbulb', fields: ['work', 'project'] },
  { title: 'Life outside work', icon: 'palette', fields: ['family', 'interest', 'routine'] },
  { title: 'How I can help', icon: 'chat-smile-2', fields: ['communication', 'preference'] }
] satisfies { title: string, icon: string, fields: IntroductionField[] }[]

function ReviewDetails({ details = {}, origins = {}, coverage, onRespond }: IntroductionControlsProps) {
  const [values, setValues] = useState(details)
  const [editing, setEditing] = useState<IntroductionKey[]>([])
  const keys = Object.keys(values) as IntroductionKey[]
  const groups = Map.groupBy(keys, introductionField)
  const counts = []
  if (coverage?.memories) {
    counts.push(coverage.memories.toLocaleString() + (coverage.memories === 1 ? ' note' : ' notes'))
  }
  if (coverage?.messages) {
    counts.push(coverage.messages.toLocaleString() + (coverage.messages === 1 ? ' message' : ' messages'))
  }

  return <form className="introduction-details" onSubmit={(event) => {
    event.preventDefault()
    void Promise.resolve(onRespond({ action: 'confirm', details: values })).catch(() => {
      // The mutation reports failures inline and keeps edits available for retry.
    })
  }}>
    <p aria-live="polite">
      {counts.length > 0 && <>I searched {counts.join(' and ')} on this device. </>}
      {keys.length ? <>I’ll remember {keys.length === 1 ? 'this detail' : 'these ' + keys.length + ' details'} if you save them.</>
        : 'I won’t save any details.'}
    </p>
    {REVIEW_GROUPS.map(({ title, icon, fields }) => {
      const items = fields.flatMap((field) => groups.get(field) ?? [])
      if (!items.length) {
        return null
      }
      return <section key={title} aria-label={title}>
        <h3><Icon name={icon + '-line'} />{title}</h3>
        {items.map((key) => {
          const label = introductionLabel(key)
          const origin = values[key] === details[key] && origins[key]
          return <div className="introduction-fact" key={key}>
            <div>
              {editing.includes(key)
                ? <Input autoFocus ariaLabel={label} type={key === 'email' ? 'email' : 'text'}
                    required maxLength={INTRODUCTION_DETAIL_LIMIT} value={values[key] ?? ''}
                    onChange={(event) => setValues({ ...values, [key]: event.target.value })} />
                : <span>{values[key]}</span>}
              <small>{INTRODUCTION_FIELDS[introductionField(key)]}{origin && <> · From {origin}</>}</small>
            </div>
            {!editing.includes(key) && <Button compact tone="muted" iconName="edit" ariaLabel={'Edit ' + label}
              onClick={() => setEditing([...editing, key])} />}
            <Button compact tone="muted" iconName="close" ariaLabel={'Remove ' + label} onClick={() => {
              const remaining = { ...values }
              delete remaining[key]
              setValues(remaining)
            }} />
          </div>
        })}
      </section>
    })}
    <p>Our conversation stays in your history. To suggest things to do together, I may share app names
      and saved details about your work, interests and city with your chosen model.</p>
    <div className="introduction-actions">
      <Button onClick={() => onRespond({ action: 'skip' })}>Skip</Button>
      {keys.length > 0 && <Button variant="primary" type="submit">Save these details</Button>}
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
