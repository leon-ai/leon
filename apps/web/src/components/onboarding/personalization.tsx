import { useState, type ReactNode } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'

import { ChoiceWidget, type ChoiceOption } from '../../../../../aurora/src/v2/widgets/choice'
import { INTRODUCTION_REPLY_LIMIT, MUSIC_CHOICES } from '../../../../../bridges/runtime/contracts/onboarding'
import { useIntroductionMusic } from './introduction-music'
import { Button } from '@/components/button'
import { QueryInput } from '@/components/query-input'
import { requestAPI } from '@/data/api'
import { conversationQueryOptions } from '@/data/conversation-queries'
import { useProfile } from '@/data/profile'
import { PROFILE_AUTH_QUERY_KEY } from '@/data/profile-query'
import { useOnboarding, type Introduction } from '@/data/onboarding'
import { previewCompletionSound } from '@/utils/sounds'

import './personalization.sass'

const LABELS = { name: 'Your preferred name', city: 'City', interest: 'Something you enjoy' }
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

/** Refresh the same session after each reply, including the last one. */
export function useSessionIntroduction(sessionId: string) {
  const profile = useProfile()
  const client = useQueryClient()
  const { status, key } = useOnboarding()
  const introduction = status?.introduction
  const step = introduction?.step
  const response = useMutation({
    networkMode: 'always', gcTime: 0, meta: { errorToast: false },
    mutationFn: (input: ResponseAction) =>
      requestAPI<{ introduction: Introduction | null }>('onboarding', {
        method: 'POST', body: JSON.stringify({ step, ...input })
      }),
    onSuccess: async (result) => {
      await client.invalidateQueries({ queryKey: conversationQueryOptions(profile, sessionId).queryKey })
      if (result.introduction) {
        client.setQueryData(key, { ...status, introduction: result.introduction })
      } else {
        previewCompletionSound()
        client.setQueryData(PROFILE_AUTH_QUERY_KEY, { authenticated: true, profile_name: profile })
        client.removeQueries({ queryKey: key })
      }
    }
  })
  return useIntroductionControls(introduction?.sessionId === sessionId ? {
    step: introduction.step,
    playOpening: Boolean(status?.playOpening),
    suggestedName: introduction.suggestedName,
    failed: response.isError,
    busy: response.isPending,
    onRespond: async (input) => {
      await response.mutateAsync(input)
    },
    memories: introduction.remembered.map((field) => <Button key={field}
      onClick={() => response.mutate({ action: 'undo', step: field })}>Undo · {LABELS[field]}</Button>)
  } : undefined)
}

type ResponseAction =
  | { action: 'reply', answer: string }
  | { action: 'skip' }
  | { action: 'finish' }
  | { action: 'undo', step: Introduction['remembered'][number] }

interface IntroductionControlsProps {
  step: Introduction['step']
  playOpening: boolean
  suggestedName?: string | undefined
  memories: ReactNode[]
  onRespond: (input: Exclude<ResponseAction, { action: 'undo' }>) => void | Promise<void>
  busy?: boolean
  failed?: boolean
  extraChoices?: ReactNode
}

/** Keep choices and music identical in a session and the local Aurora preview. */
export function useIntroductionControls(props?: IntroductionControlsProps) {
  const music = useIntroductionMusic(Boolean(props))
  if (!props) {
    return undefined
  }

  const { step, memories, onRespond, busy, failed, extraChoices } = props
  const suggestion = step === 'name' ? props.suggestedName : undefined
  const acceptsText = step !== 'music' && step !== 'home'
  const composer = <QueryInput key={step} autoFocus disabled={!acceptsText || Boolean(busy)}
    replyLimit={INTRODUCTION_REPLY_LIMIT} placeholder={suggestion ? 'Or type another name' : acceptsText ? LABELS[step] : 'Choose a reply above'}
    onSubmit={(answer) => onRespond({ action: 'reply', answer })} />
  const choices = <section key={step} className="introduction-choices" aria-label="Personalization" inert={Boolean(busy)}>
    {failed && <p role="alert">I couldn’t save that. Please try again.</p>}
    {music.playing && <Button iconName="volume-mute" onClick={music.stop}>Stop music</Button>}
    {music.unavailable && <p role="status">I couldn’t play the music. We can still chat.</p>}
    {extraChoices ?? (step === 'music' ?
      <IntroductionChoices title="Music" options={MUSIC_CHOICES} onChoose={async (choice) => {
        if (choice === 'play') {
          music.play()
        }
        try {
          await onRespond(choice === 'play' ? { action: 'reply', answer: MUSIC_CHOICES[0]!.label } : { action: 'skip' })
        } catch (error) {
          music.stop()
          throw error
        }
      }} />
    : acceptsText ? <IntroductionChoices title="Reply" options={[
        ...(suggestion ? [{ value: 'confirm', label: 'Yes, call me ' + suggestion }] : []),
        { value: 'skip', label: 'Skip' }
      ]} onChoose={(choice) => onRespond(choice === 'confirm' && suggestion
        ? { action: 'reply', answer: suggestion } : { action: 'skip' })} />
      : <IntroductionReview memories={memories} finish={() => onRespond({ action: 'finish' })} />)}
  </section>

  return { composer, choices, playOpening: props.playOpening && step === 'name' }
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
