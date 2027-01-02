import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'

import {
  CONNECTION_SETUP_MESSAGES, ConnectionSetupActionId, ConnectionSetupStep,
  type ConnectionSetupView
} from '../../../../../aurora/src/contracts/connection-setup'
import { LLMProviders } from '../../../../../server/src/core/llm-manager/inference-contract'
import { SetupPhase } from '../../../../../bridges/runtime/contracts/desktop-setup'
import type { LocalModelProgress, OnboardingStatus } from '../../../../../bridges/runtime/contracts/onboarding'
import { formatBytes } from '../../../../../aurora/src/v2/utils/format-bytes'
import { Progress } from '../../../../../aurora/src/v2/components/progress'
import { ScrollContainer } from '../../../../../aurora/src/v2/components/scroll-container'
import { animateScroll } from '../../../../../aurora/src/v2/utils/animate-scroll'
import { ChoiceWidget, type ChoiceOption } from '../../../../../aurora/src/v2/widgets/choice'
import { ConnectionSetupWidget } from '../../../../../aurora/src/v2/widgets/connection-setup'
import { getAnimationVisibility, subscribeAnimationVisibility } from '@/utils/animation-visibility'
import { Button } from '@/components/button'
import { CopyButton } from '@/components/copy-button'
import { Icon } from '@/components/icon'
import { LLMProviderIcon } from '@/components/llm-provider-icon'
import { modelProviders, type ModelProvider } from '@/data/model-catalog'
import { SetupPlan } from './setup-plan'

export const GROQ_PLAN_NOTICE = 'I need a paid Groq plan. The free plan’s token limit is too low for my requests.'
export const LOCAL_LOADING_MESSAGE = 'I’m loading the local model...'
export const CONNECTION_CHECK_MESSAGE = 'I’m checking the connection...'

const FIND_MODEL = 'recommend'
const DOWNLOAD_LABELS = {
  weights: 'Downloading model',
  vision: 'Downloading vision file',
  draft: 'Downloading draft model'
}
const SCROLL_HINT_BASE_MS = 740
const SCROLL_HINT_PER_PAGE_MS = 110
const SCROLL_HINT_MAX_MS = 1_600
const METHODS = [
  { value: 'subscription', label: 'Connect a subscription' },
  { value: 'key', label: 'Use an API key' },
  { value: 'local', label: 'Run a local model' }
] as const
const OTHER_METHOD = { value: 'other', label: 'Connect another way' }

export type FellowSuggestion = OnboardingStatus['suggestions'][number]

export type ModelConnection =
  | { method: 'fellow', fellow: FellowSuggestion }
  | { method: 'subscription', provider: ModelProvider }
  | { method: 'key', provider: ModelProvider, model: string }
  | { method: 'local', model?: string }

export type ConnectionScreen =
  | { stage: 'credentials', view: ConnectionSetupView }
  | { stage: 'authorizing' }
  | Exclude<LocalModelProgress, { stage: 'installed' }>

/**
 * Start with the action implied by the choice. Only a new key needs more input.
 */
export function initialConnection(choice: ModelConnection): {
  provider: string
  name: string
  screen: ConnectionScreen
} {
  switch (choice.method) {
    case 'key':
      return keyConnection(choice)
    case 'local':
      return {
        provider: 'llamacpp', name: choice.model ?? 'Local model',
        screen: choice.model ? { stage: 'checking', message: LOCAL_LOADING_MESSAGE } : { stage: 'fitting', steps: [] }
      }
    case 'subscription':
      return { provider: choice.provider.id, name: choice.provider.accountLabel!, screen: { stage: 'authorizing' } }
    case 'fellow':
      return {
        provider: choice.fellow.provider, name: choice.fellow.label,
        screen: choice.fellow.signIn ? { stage: 'authorizing' } : { stage: 'checking', message: CONNECTION_CHECK_MESSAGE }
      }
  }
}

function keyConnection(choice: Extract<ModelConnection, { method: 'key' }>) {
  const model = choice.provider.models.find((item) => item.model === choice.model)!
  const view: ConnectionSetupView = {
    state: { method: 'api_key', step: ConnectionSetupStep.Credentials },
    title: choice.provider.label, description: model.label,
    fields: [{ name: 'api_key', label: 'API key', type: 'password', required: true, value: '', maxLength: 4_096 }],
    links: [],
    messages: CONNECTION_SETUP_MESSAGES,
    actions: [{ id: ConnectionSetupActionId.Connect, label: 'Connect', submit: true }]
  }
  return { provider: choice.provider.id, name: model.label, screen: { stage: 'credentials' as const, view } }
}

interface ConnectionPanelProps {
  provider: string
  name: string
  screen: ConnectionScreen
  onBack: () => void
  onContinue: (fields?: Record<string, string>) => Promise<void>
  embedded?: boolean
  checkingKey?: boolean
  authorizationControls?: ReactNode
}

/** Shows only the actions offered by the host for the current connection attempt. */
export function ConnectionPanel({
  provider, name, screen, onBack, onContinue, authorizationControls, embedded, checkingKey = false
}: ConnectionPanelProps) {
  const icon = <LLMProviderIcon provider={provider} />
  if (screen.stage === 'credentials') {
    return <ConnectionSetupWidget title={name} view={screen.view} busy={checkingKey} loading={false}
      inlineSubmit={embedded ? <Icon name="arrow-right-line" /> : false}
      renderCredentials={(fields, submit) => <>
        <h2 className="configuration-provider">{icon}{screen.view.title}</h2>
        <p>{name}</p>
        {provider === LLMProviders.Groq && <p>{GROQ_PLAN_NOTICE}</p>}
        {fields}
        <div className="configuration-actions"><Button onClick={onBack}>Back</Button>{submit}</div>
      </>}
      onAction={(_action, _state, fields) => onContinue(fields)} onRefresh={onBack}
      renderCopyButton={(item) => <CopyButton text={item.value} label={item.copyLabel} size="sm" />} />
  }

  const busy = screen.stage === 'authorizing' || screen.stage === 'downloading' ||
    screen.stage === 'checking' || screen.stage === 'fitting'
  const title = screen.stage === 'recommended' ? `${screen.name} · ${screen.precision}`
    : screen.stage === 'fitting' ? 'I’m finding a model that fits...' : name
  return <>
    {(!embedded || provider === LLMProviders.LlamaCPP) && <h2 className="configuration-provider">{icon}{title}</h2>}
    {screen.stage === 'fitting' && <SetupPlan tasks={screen.steps.map((label, index) => ({
      id: label, label, phase: index === screen.steps.length - 1 ? SetupPhase.Running : SetupPhase.Complete
    }))} />}
    {screen.stage === 'recommended' && <p>
      I recommend this model for your computer. It takes {formatBytes(screen.sizeBytes)}
      {screen.vision && ' including the vision file'}
      {screen.draft && (screen.vision ? ' and draft model' : ' including the draft model')}.
    </p>}
    {screen.stage === 'authorizing' && <p role="status">
      {authorizationControls ? 'I’m waiting for you to finish signing in through your browser...' : 'I’m opening sign-in...'}
    </p>}
    {screen.stage === 'checking' && <p role="status">{screen.message}</p>}
    {screen.stage === 'downloading' && <>
      <p>{screen.fileName} · {formatBytes(screen.sizeBytes)}</p>
      <Progress label={DOWNLOAD_LABELS[screen.kind]}
        value={screen.downloadedBytes} max={screen.sizeBytes} />
    </>}
    {screen.stage === 'failed' && <p role="alert">{screen.message}</p>}
    <div className="configuration-actions">
      <Button onClick={onBack}>{busy ? 'Cancel' : screen.stage === 'failed' ? 'Choose another' : 'Back'}</Button>
      {screen.stage === 'authorizing' && authorizationControls}
      {!busy && <Button variant="primary" onClick={() => void onContinue()}>
        {screen.stage === 'recommended' ? 'Download model' : 'Retry'}
      </Button>}
    </div>
  </>
}

interface IntelligenceProps {
  localModels?: readonly string[]
  suggestions: readonly FellowSuggestion[]
  onChoose: (connection: ModelConnection) => void
  children?: ReactNode
}

function providerIcon(provider: string) {
  return <LLMProviderIcon provider={provider} size={20} />
}

/** Reveal the extent of a long list once, yielding immediately to deliberate input. */
function ChoiceList({ children }: { children: ReactNode }) {
  const viewport = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const list = viewport.current
    if (!getAnimationVisibility() || !list || list.scrollHeight <= list.clientHeight) {
      return
    }

    const distance = list.scrollHeight - list.clientHeight
    const pages = distance / list.clientHeight
    const duration = Math.min(SCROLL_HINT_MAX_MS, SCROLL_HINT_BASE_MS + pages * SCROLL_HINT_PER_PAGE_MS)
    list.scrollTop = distance
    const stop = animateScroll(list, 'scrollTop', 0, duration)
    const unsubscribe = subscribeAnimationVisibility(stop)
    return () => {
      unsubscribe()
      stop()
    }
  }, [])

  return <ScrollContainer scrollRef={viewport} className="configuration-choices">{children}</ScrollContainer>
}

/** Keep the last picker mounted in the flow so cancelling returns to the same choice. */
export function Intelligence({ suggestions, onChoose, children, localModels }: IntelligenceProps) {
  const [manual, setManual] = useState(false)
  const [method, setMethod] = useState<'key' | 'subscription' | 'local'>()
  const [provider, setProvider] = useState<ModelProvider>()

  if (children) {
    return children
  }

  function picker(title: string, options: readonly ChoiceOption[], select: (value: string) => void, back?: () => void) {
    return <>
      <ChoiceList key={title}>
        <ChoiceWidget unframed title={title} options={options} onSubmit={([value]) => {
          if (value) {
            select(value)
          }
        }} />
      </ChoiceList>
      {back && <div className="configuration-actions"><Button onClick={back}>Back</Button></div>}
    </>
  }

  if (provider) {
    const models = provider.models.map((entry) => ({
      value: entry.model, label: entry.label, ...(entry.recommended ? { description: 'Recommended' } : {})
    }))
    return <>
      <h2 className="configuration-provider">{providerIcon(provider.id)}{provider.label}</h2>
      <p>Which model should I use?</p>
      {picker('Model', models, (model) => onChoose({ method: 'key', provider, model }), () => setProvider(undefined))}
    </>
  }

  if (method === 'local' && localModels) {
    const options = localModels.map((model) => ({ value: model, label: model, icon: providerIcon('llamacpp') }))
    return <>
      <h2>Which local model should I use?</h2>
      {picker('Local models', [...options, { value: FIND_MODEL, label: 'Find a model for this computer' }],
        (model) => onChoose(model === FIND_MODEL ? { method } : { method, model }), () => setMethod(undefined))}
    </>
  }

  if (method && method !== 'local') {
    const account = method === 'subscription'
    const providers = modelProviders.filter((item) => !account || item.accountLabel)
    const options = providers.map((item) => ({
      value: item.id, label: account ? item.accountLabel! : item.label, icon: providerIcon(item.id)
    }))
    return <>
      <h2>{account ? 'Which account should I use?' : 'Which provider do you use?'}</h2>
      {picker(account ? 'Account' : 'Provider', options, (value) => {
        const selected = providers.find((item) => item.id === value)
        if (!selected) {
          return
        }
        if (account) {
          onChoose({ method, provider: selected })
        } else if (selected.models.length === 1) {
          onChoose({ method: 'key', provider: selected, model: selected.models[0]!.model })
        } else {
          setProvider(selected)
        }
      }, () => setMethod(undefined))}
    </>
  }

  if (suggestions.length && !manual) {
    const options = suggestions.map(({ id, provider, ...copy }) => ({ ...copy, value: id, icon: providerIcon(provider) }))
    return <>
      <h2>I found {suggestions.length === 1 ? 'an AI fellow' : 'some AI fellows'}.</h2>
      <p>I can use a connection you already have. You choose which one.</p>
      {picker('Suggested connections', [...options, OTHER_METHOD], (id) => {
        const fellow = suggestions.find((item) => item.id === id)
        if (fellow) {
          onChoose({ method: 'fellow', fellow })
        } else {
          setManual(true)
        }
      })}
    </>
  }

  return <>
    <h2>Let’s get my brain ready.</h2>
    <p>How would you like me to connect to a model?</p>
    {picker('Connection method', METHODS, (value) => {
      if (value === 'local') {
        if (localModels?.length) {
          setMethod(value)
        } else {
          onChoose({ method: value })
        }
      } else if (value === 'subscription' || value === 'key') {
        setMethod(value)
      }
    }, suggestions.length ? () => setManual(false) : undefined)}
  </>
}
