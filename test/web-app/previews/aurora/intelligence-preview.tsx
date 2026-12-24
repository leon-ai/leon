import { useEffect, useState } from 'react'

import { LOCAL_LOAD_FAILURE, modelFailureMessage } from '../../../../server/src/core/onboarding/model-messages'
import type { OnboardingFailure } from '../../../../server/src/core/telemetry/onboarding-reasons'
import { Button } from '@/components/button'
import type { ConnectionActivity } from '@/components/onboarding/machine'
import {
  CONNECTION_CHECK_MESSAGE, LOCAL_LOADING_MESSAGE, ConnectionPanel, Intelligence,
  keyConnection, type ConnectionScreen, type ModelConnection
} from '@/components/onboarding/intelligence'
import { getModelProviderLabel } from '@/data/model-catalog'
import type { ConnectedModel } from '@/data/onboarding'

declare const AURORA_LOCAL_MODEL: {
  name: string
  precisions: string[]
  projectorFileName: string
  weightFileName: string
}

export const FELLOWS = [
  { id: 'claude-code', provider: 'anthropic', label: 'Use my Claude Code subscription' },
  { id: 'codex', provider: 'openai', label: 'Connect my ChatGPT account', description: 'Found through Codex' },
  { id: 'opencode', provider: 'openrouter', label: 'Reuse my OpenRouter API key', description: 'Found through OpenCode' }
]
export const CHECK_FAILURES = {
  authorization: 'Invalid key or denied sign-in',
  insufficient_credits: 'Insufficient credits',
  rate_limit: 'Rate limit',
  model_unavailable: 'Model unavailable or failed to load',
  timeout: 'Timeout',
  connection: 'Connection failed',
  unexpected_reply: 'Unexpected reply'
} satisfies Partial<Record<OnboardingFailure, string>>

const CHECK_MS = 900
const DOWNLOAD_INTERVAL_MS = 160
const DOWNLOAD_STEP = 10
const MODEL = AURORA_LOCAL_MODEL
const PRECISION = MODEL.precisions.at(-1)!
const ASSESSMENTS = [
  'Checking memory and graphics hardware...',
  ...MODEL.precisions.map((name) => `Assessing ${MODEL.name} ${name}...`)
]
const WEIGHTS = {
  kind: 'weights', fileName: MODEL.weightFileName, sizeBytes: 5_500_000_000
} as const
const VISION = { kind: 'vision', fileName: MODEL.projectorFileName, sizeBytes: 500_000_000 } as const

interface Example extends ConnectedModel {
  signIn?: boolean
  screen: ConnectionScreen
}

function exampleFor(choice: ModelConnection): Example {
  switch (choice.method) {
    case 'local':
      return { provider: 'llamacpp', name: MODEL.name, screen: { stage: 'fitting', steps: ASSESSMENTS.slice(0, 1) } }
    case 'fellow': {
      const { provider, id } = choice.fellow
      if (id === 'codex') {
        return account(provider, 'ChatGPT')
      }
      const claude = id === 'claude-code'
      return { provider, name: claude ? 'Claude Code' : getModelProviderLabel(provider), screen: {
        stage: 'confirm', action: 'Connect',
        description: claude ? 'I’ll use the account you’re signed in to with Claude Code.'
          : 'I’ll use the key I found in OpenCode. You won’t need to paste it here.'
      } }
    }
    case 'subscription':
      return account(choice.provider.id, choice.provider.accountLabel!)
    case 'key':
      return keyConnection(choice)
  }
}

function account(provider: string, name: string): Example {
  return { provider, name, signIn: true, screen: {
    stage: 'confirm', description: 'I’ll open your browser so you can sign in and approve my access.',
    action: `Continue with ${name}`
  } }
}

interface PreviewProps {
  onActivity: (activity: ConnectionActivity) => void
  count: number
  failure: keyof typeof CHECK_FAILURES | undefined
  onFailure: () => void
  onReady: () => void
}

/** The gallery owns every simulated transition. No credentials enter preview state. */
export function IntelligencePreview({ count, failure, onFailure, onReady, onActivity }: PreviewProps) {
  const [example, setExample] = useState<Example>()
  const [screen, setScreen] = useState<ConnectionScreen>()
  const local = example?.provider === 'llamacpp'

  useEffect(() => {
    onActivity(!example ? 'confirm' : screen?.stage ?? 'confirm')
  }, [example, screen?.stage, onActivity])

  function choose(choice: ModelConnection): void {
    const next = exampleFor(choice)
    setExample(next)
    setScreen(next.screen)
  }

  function check(): void {
    setScreen({ stage: 'checking', message: local ? LOCAL_LOADING_MESSAGE : CONNECTION_CHECK_MESSAGE })
  }

  useEffect(() => {
    if (!example || !screen) {
      return
    }
    if (screen.stage === 'fitting') {
      const timer = window.setTimeout(() => {
        setScreen(screen.steps.length < ASSESSMENTS.length
          ? { stage: 'fitting', steps: ASSESSMENTS.slice(0, screen.steps.length + 1) }
          : { stage: 'recommended', name: MODEL.name, precision: PRECISION,
            sizeBytes: WEIGHTS.sizeBytes + VISION.sizeBytes, vision: true })
      }, CHECK_MS / 2)
      return () => window.clearTimeout(timer)
    }
    if (screen.stage === 'downloading') {
      const timer = window.setTimeout(() => {
        if (screen.downloadedBytes < screen.sizeBytes) {
          setScreen({ ...screen, downloadedBytes: screen.downloadedBytes + screen.sizeBytes / DOWNLOAD_STEP })
        } else if (screen.kind === 'weights') {
          setScreen({ stage: 'downloading', ...VISION, downloadedBytes: 0 })
        } else {
          check()
        }
      }, DOWNLOAD_INTERVAL_MS)
      return () => window.clearTimeout(timer)
    }
    if (screen.stage !== 'checking') {
      return
    }
    const timer = window.setTimeout(() => {
      if (failure) {
        const message = local ? LOCAL_LOAD_FAILURE
          : modelFailureMessage(failure, example.signIn ? 'subscription' : 'key')
        onFailure()
        setScreen({ stage: 'failed', message })
      } else {
        onReady()
      }
    }, CHECK_MS)
    return () => window.clearTimeout(timer)
  }, [example, failure, local, onFailure, onReady, screen])

  return <Intelligence suggestions={FELLOWS.slice(0, count)} onChoose={choose}>
    {example && screen && <>
      {screen.stage === 'credentials' && <p>Preview only. Enter a made-up key.</p>}
      <ConnectionPanel name={example.name} provider={example.provider} screen={screen}
        authorizationControls={<Button variant="primary" onClick={check}>Finish sign-in</Button>}
        onBack={() => setExample(undefined)} onContinue={async () => {
          if (screen.stage === 'failed' && example.screen.stage === 'credentials') {
            setScreen(example.screen)
          } else if (example.signIn) {
            setScreen({ stage: 'authorizing' })
          } else if (screen.stage === 'recommended') {
            setScreen({ stage: 'downloading', ...WEIGHTS, downloadedBytes: 0 })
          } else {
            check()
          }
        }} />
    </>}
  </Intelligence>
}
