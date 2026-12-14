import { useEffect, useState } from 'react'

import { Button } from '@/components/button'
import type { ConnectionActivity } from '@/components/onboarding/machine'
import {
  ConnectionPanel, Intelligence, keyConnection, type ConnectionScreen, type ModelConnection
} from '@/components/onboarding/intelligence'
import { getModelProviderLabel } from '@/data/model-catalog'
import type { ConnectedModel } from '@/data/onboarding'

declare const AURORA_LOCAL_MODEL: string

export const FELLOWS = [
  { id: 'claude-code', provider: 'anthropic', label: 'Use my Claude Code subscription' },
  { id: 'codex', provider: 'openai', label: 'Connect my ChatGPT account', description: 'Found through Codex' },
  { id: 'opencode', provider: 'openrouter', label: 'Reuse my OpenRouter API key', description: 'Found through OpenCode' }
]
const CHECK_MS = 900
const DOWNLOAD_INTERVAL_MS = 160
const DOWNLOAD_STEP = 5

interface Example extends ConnectedModel {
  signIn?: boolean
  screen: ConnectionScreen
}

function exampleFor(choice: ModelConnection): Example {
  switch (choice.method) {
    case 'local':
      return { provider: 'llamacpp', name: AURORA_LOCAL_MODEL, screen: {
        stage: 'confirm', action: 'Download model',
        description: 'I found a model that fits this computer. I’ll download about 6 GB and run it here.'
      } }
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
  failNext: boolean
  onFailure: () => void
  onReady: () => void
}

/** The gallery owns every simulated transition. No credentials enter preview state. */
export function IntelligencePreview({ count, failNext, onFailure, onReady, onActivity }: PreviewProps) {
  const [example, setExample] = useState<Example>()
  const [screen, setScreen] = useState<ConnectionScreen>()
  const [fitting, setFitting] = useState(false)

  useEffect(() => {
    onActivity(!example ? 'confirm' : fitting ? 'fitting' : screen?.stage ?? 'confirm')
  }, [example, fitting, screen?.stage, onActivity])

  function choose(choice: ModelConnection): void {
    const next = exampleFor(choice)
    setExample(next)
    setFitting(choice.method === 'local')
    setScreen(choice.method === 'local'
      ? { stage: 'checking', message: 'I’m checking memory and available disk space...' } : next.screen)
  }

  function check(): void {
    setScreen({ stage: 'checking', message: 'I’m checking that the model responds...' })
  }

  useEffect(() => {
    if (!example || !screen) {
      return
    }
    if (screen.stage === 'downloading') {
      const timer = window.setTimeout(() => {
        if (screen.percent === 100) {
          check()
        } else {
          setScreen({ stage: 'downloading', percent: screen.percent + DOWNLOAD_STEP })
        }
      }, DOWNLOAD_INTERVAL_MS)
      return () => window.clearTimeout(timer)
    }
    if (screen.stage !== 'checking') {
      return
    }
    const timer = window.setTimeout(() => {
      if (fitting) {
        setFitting(false)
        setScreen(example.screen)
      } else if (failNext) {
        onFailure()
        setScreen({ stage: 'failed', message: 'I couldn’t reach the model. Try again or choose another connection.' })
      } else {
        onReady()
      }
    }, CHECK_MS)
    return () => window.clearTimeout(timer)
  }, [example, failNext, fitting, onFailure, onReady, screen])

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
          } else if (example.provider === 'llamacpp' && screen.stage === 'confirm') {
            setScreen({ stage: 'downloading', percent: 0 })
          } else {
            check()
          }
        }} />
    </>}
  </Intelligence>
}
