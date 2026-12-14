import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { DESKTOP_PERSONALIZATION_PATH, DESKTOP_SIGN_IN_RETURN_PATH } from '../../../../../bridges/runtime/contracts/desktop-client'
import { isDesktopClient } from '@/data/turn-client'
import { APIError, requestAPI } from '@/data/api'
import { useOnboarding, type ConnectedModel, type Introduction } from '@/data/onboarding'
import { useProfile } from '@/data/profile'
import { Button } from '@/components/button'
import { ConfigurationView } from './configuration'
import { ConnectionPanel, Intelligence, keyConnection, type ModelConnection, type ConnectionScreen } from './intelligence'

interface Attempt extends ConnectedModel {
  choice: ModelConnection
  screen: ConnectionScreen
  url?: string
}

// Window focus and sizing are optional. Keep setup working if the host is unavailable.
function notifyDesktop(path: typeof DESKTOP_PERSONALIZATION_PATH | typeof DESKTOP_SIGN_IN_RETURN_PATH): void {
  if (isDesktopClient()) {
    void fetch(path, { method: 'POST' }).catch(() => undefined)
  }
}

function selected(choice: ModelConnection): Attempt {
  if (choice.method === 'key') {
    return { choice, ...keyConnection(choice) }
  }
  const screen: ConnectionScreen = { stage: 'confirm', action: 'Connect', description: 'I’ll use this connection for our conversations.' }
  if (choice.method === 'local') {
    return { choice, provider: 'llamacpp', name: choice.model!, screen }
  }
  if (choice.method === 'fellow') {
    return { choice, provider: choice.fellow.provider, name: choice.fellow.label, screen }
  }
  const name = choice.provider.accountLabel!
  return { choice, provider: choice.provider.id, name, screen: {
    stage: 'confirm', action: `Continue with ${name}`, description: 'I’ll ask you to approve access in your browser.'
  } }
}

/** Keep credentials out of React state, query keys and mutation caches, even across failures. */
export function Setup() {
  const { key, status } = useOnboarding()
  const profile = useProfile()
  const client = useQueryClient()
  const [attempt, setAttempt] = useState<Attempt>()
  const [selection, setConnected] = useState<ConnectedModel | null>()
  const connected = selection === null ? undefined : selection ?? status?.connected
  const request = useRef<AbortController | null>(null)
  const meet = useMutation({
    networkMode: 'always',
    mutationFn: () => requestAPI<{ introduction: Introduction }>('onboarding', {
      method: 'POST', body: JSON.stringify({ action: 'meet' })
    }),
    onSuccess: ({ introduction }) => {
      // Expand only on the transition, so reopening setup respects later window adjustments.
      notifyDesktop(DESKTOP_PERSONALIZATION_PATH)
      client.setQueryData(key, { ...status, introduction, playOpening: true })
    }
  })
  const waiting = attempt?.screen.stage === 'authorizing'
  const login = useQuery({
    enabled: waiting,
    queryKey: ['onboarding-sign-in', profile, attempt?.provider, waiting],
    queryFn: ({ signal }) => requestAPI<{ waiting: boolean, connected?: ConnectedModel }>('onboarding/sign-in', { signal }),
    // The browser can cover or minimize Desktop during the provider's sign-in.
    refetchIntervalInBackground: isDesktopClient(),
    refetchInterval: 1_000, retry: false, gcTime: 0
  })

  useEffect(() => {
    if (!waiting || login.isFetching || (!login.isError && login.data?.waiting)) {
      return
    }
    if (!login.isError && login.data?.connected && login.data.connected.provider === attempt.provider) {
      notifyDesktop(DESKTOP_SIGN_IN_RETURN_PATH)
      setConnected(login.data.connected)
      setAttempt(undefined)
    } else {
      setAttempt({ ...attempt, screen: { stage: 'failed', message: 'I couldn’t finish signing in. Please try again.' } })
    }
  }, [login.data, login.isError, login.isFetching, attempt, waiting])

  useEffect(() => () => request.current?.abort(), [])

  function back(): void {
    request.current?.abort()
    if (waiting) {
      void requestAPI('onboarding', { method: 'POST', body: JSON.stringify({ action: 'cancel' }) }).catch(() => undefined)
    }
    setAttempt(undefined)
  }

  async function connect(fields?: Record<string, string>): Promise<void> {
    if (!attempt) {
      return
    }
    const { choice } = attempt
    if (choice.method === 'key' && !fields) {
      setAttempt(selected(choice))
      return
    }

    const controller = new AbortController()
    request.current = controller
    setAttempt({ ...attempt, screen: { stage: 'checking', message: 'I’m checking the connection...' } })
    try {
      const result = await requestAPI<{ url?: string, connected?: ConnectedModel }>('onboarding', {
        method: 'POST', signal: controller.signal,
        body: JSON.stringify(choice.method === 'key'
          ? { action: 'key', provider: choice.provider.id, model: choice.model, key: fields?.['api_key'] }
          : choice.method === 'fellow' ? { action: 'fellow', id: choice.fellow.id }
          : choice.method === 'subscription' ? { action: 'subscription', provider: choice.provider.id }
          : { action: 'local', model: choice.model })
      })
      controller.signal.throwIfAborted()
      if (result.url) {
        setAttempt({ ...attempt, url: result.url, screen: { stage: 'authorizing' } })
      } else if (result.connected) {
        setConnected(result.connected)
        setAttempt(undefined)
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        setAttempt({ ...attempt, screen: { stage: 'failed', message: error instanceof APIError
          ? error.message : 'I couldn’t reach my server. Please try again.' } })
      }
    }
  }

  // Only the isolated dev:setup build previews the notice with reporting disabled.
  const showMetricsNotice = status?.shareMetrics === true || import.meta.env.MODE === 'setup-preview'

  return <ConfigurationView showMetricsNotice={showMetricsNotice}
    distribution={status?.distribution} machine={status?.machine ?? 'computer'} step={connected ? 'ready' : 'model'}
    activity={attempt?.screen.stage ?? 'confirm'}
    onBack={() => setConnected(null)} onFinish={() => meet.mutate()} busy={meet.isPending} failed={meet.isError}>
    {status && <Intelligence suggestions={status.suggestions} localModels={status.localModels}
      onChoose={(choice) => setAttempt(selected(choice))}>
      {attempt && <ConnectionPanel {...attempt} onContinue={connect} onBack={back}
        authorizationControls={attempt.url && <Button variant="primary" onClick={() => {
          window.open(attempt.url, '_blank', 'noopener,noreferrer')
        }}>Open sign-in</Button>} />}
    </Intelligence>}
  </ConfigurationView>
}
