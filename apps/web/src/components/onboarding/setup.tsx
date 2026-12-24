import { useCallback, useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { DESKTOP_PERSONALIZATION_PATH, DESKTOP_SIGN_IN_RETURN_PATH } from '../../../../../bridges/runtime/contracts/desktop-client'
import type { LocalModelJob } from '../../../../../bridges/runtime/contracts/onboarding'
import { isDesktopClient } from '@/data/turn-client'
import { APIError, requestAPI } from '@/data/api'
import { useOnboarding, useOnboardingView, type ConnectedModel, type Introduction } from '@/data/onboarding'
import { useProfile } from '@/data/profile'
import { Button } from '@/components/button'
import { ConfigurationView } from './configuration'
import {
  CONNECTION_CHECK_MESSAGE, LOCAL_LOADING_MESSAGE, ConnectionPanel, Intelligence,
  keyConnection, type ModelConnection, type ConnectionScreen
} from './intelligence'

interface Attempt extends ConnectedModel {
  choice: ModelConnection
  screen: ConnectionScreen
  url?: string
  localJob?: LocalModelJob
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
    return { choice, provider: 'llamacpp', name: choice.model ?? 'Local model', screen }
  }
  if (choice.method === 'fellow') {
    return { choice, provider: choice.fellow.provider, name: choice.fellow.label, screen }
  }
  const name = choice.provider.accountLabel!
  return { choice, provider: choice.provider.id, name, screen: {
    stage: 'confirm', action: `Continue with ${name}`, description: 'I’ll ask you to approve access in your browser.'
  } }
}

function localAttempt(localJob: LocalModelJob): Attempt {
  const { progress } = localJob
  return {
    ...selected({ method: 'local' }), localJob,
    screen: progress.stage === 'installed' ? { stage: 'checking', message: LOCAL_LOADING_MESSAGE } : progress
  }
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
  const cancellation = useRef<Promise<unknown> | undefined>(undefined)

  function cancelSetup(): void {
    cancellation.current = requestAPI('onboarding', {
      method: 'POST', body: JSON.stringify({ action: 'cancel' })
    }).catch(() => undefined)
  }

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
  const preview = import.meta.env.MODE === 'personalization-preview'
  useOnboardingView(!preview && connected && status?.shareMetrics ? 'meet' : undefined)
  const started = useRef(false)
  useEffect(() => {
    if (preview && connected && !started.current) {
      started.current = true
      meet.mutate()
    }
  }, [preview, connected, meet.mutate])

  const job = attempt?.localJob
  const local = useQuery({
    enabled: Boolean(job),
    queryKey: ['onboarding-local-model', profile, job?.id],
    queryFn: ({ signal }) => requestAPI<LocalModelJob>('onboarding/local-model', { signal }),
    refetchInterval: ({ state }) => {
      const stage = state.data?.progress.stage
      return stage === 'installed' || stage === 'failed' || state.error ? false : stage === 'recommended' ? 2_000 : 350
    },
    networkMode: 'always', retry: 1, gcTime: 0
  })
  const waiting = attempt?.screen.stage === 'authorizing'
  const login = useQuery({
    enabled: waiting,
    queryKey: ['onboarding-sign-in', profile, attempt?.provider, waiting],
    queryFn: ({ signal }) => requestAPI<{ waiting: boolean, connected?: ConnectedModel, message?: string }>('onboarding/sign-in', { signal }),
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
      if (login.isError) {
        // A polling failure can leave the browser listener running.
        cancelSetup()
      }
      const message = login.isError ? 'I lost contact with my server. Please try signing in again.'
        : login.data?.message ?? 'I couldn’t finish signing in. Please try again.'
      setAttempt({ ...attempt, screen: { stage: 'failed', message } })
    }
  }, [login.data, login.isError, login.isFetching, attempt, waiting])

  useEffect(() => () => request.current?.abort(), [])

  // A reload can reattach to an assessment or a large transfer still running on the server.
  useEffect(() => {
    if (status?.localJob) {
      setConnected(null)
      setAttempt(localAttempt(status.localJob))
    }
  }, [status?.localJob])

  function back(): void {
    request.current?.abort()
    if (waiting || (attempt?.choice.method === 'local' && !attempt.choice.model)) {
      // Return to the picker immediately, but let the installer release its files before retrying.
      cancelSetup()
    }
    setAttempt(undefined)
  }

  const connect = useCallback(async (current: Attempt, fields?: Record<string, string>): Promise<void> => {
    const { choice } = current
    if (choice.method === 'key' && !fields) {
      setAttempt(selected(choice))
      return
    }

    const controller = new AbortController()
    request.current = controller
    const pending = { choice, provider: current.provider, name: current.name }
    const assessing = choice.method === 'local' && !choice.model
    const message = choice.method === 'local' ? LOCAL_LOADING_MESSAGE : CONNECTION_CHECK_MESSAGE
    setAttempt({ ...pending, screen: assessing ? { stage: 'fitting', steps: [] }
      : { stage: 'checking', message } })
    try {
      await cancellation.current
      controller.signal.throwIfAborted()
      const result = await requestAPI<{ url?: string, connected?: ConnectedModel, localJob?: LocalModelJob }>('onboarding', {
        method: 'POST', signal: controller.signal,
        body: JSON.stringify(choice.method === 'key'
          ? { action: 'key', provider: choice.provider.id, model: choice.model, key: fields?.['api_key'] }
          : choice.method === 'fellow' ? { action: 'fellow', id: choice.fellow.id }
          : choice.method === 'subscription' ? { action: 'subscription', provider: choice.provider.id }
          : { action: 'local', model: choice.model,
            download: current.screen.stage === 'recommended' ? current.localJob?.id : undefined })
      })
      controller.signal.throwIfAborted()
      if (result.localJob) {
        setAttempt(localAttempt(result.localJob))
      } else if (result.url) {
        setAttempt({ ...current, url: result.url, screen: { stage: 'authorizing' } })
      } else if (result.connected) {
        setConnected(result.connected)
        setAttempt(undefined)
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        setAttempt({ ...pending, screen: { stage: 'failed', message: error instanceof APIError
          ? error.message : 'I couldn’t reach my server. Please try again.' } })
      }
    }
  }, [])

  useEffect(() => {
    if (!job) {
      return
    }
    if (local.isError || (local.data && local.data.id !== job.id)) {
      setAttempt({ ...selected({ method: 'local' }),
        screen: { stage: 'failed', message: 'I lost track of the download. Please retry.' } })
    } else if (local.data?.progress.stage === 'installed') {
      const { model } = local.data.progress
      // Keep the installed file selectable even if native startup fails.
      client.setQueryData<typeof status>(key, (current) => {
        if (!current || current.localModels.includes(model)) {
          return current
        }
        return { ...current, localModels: [...current.localModels, model] }
      })
      void connect(selected({ method: 'local', model }))
    }
  }, [job, local.data, local.isError, connect, client, key])

  const panel = job && local.data?.id === job.id ? localAttempt(local.data) : attempt

  // Only the isolated dev:setup build previews the notice with reporting disabled.
  const showMetricsNotice = status?.shareMetrics === true || import.meta.env.MODE === 'setup-preview'

  if (preview && connected && !meet.isError) {
    return null
  }

  return <ConfigurationView showMetricsNotice={showMetricsNotice}
    distribution={status?.distribution} machine={status?.machine ?? 'computer'} step={connected ? 'ready' : 'model'}
    activity={panel?.screen.stage ?? 'confirm'}
    onBack={() => {
      meet.reset()
      setConnected(null)
    }} onFinish={() => meet.mutate()} busy={meet.isPending} failed={meet.isError}>
    {status && <Intelligence suggestions={status.suggestions} localModels={status.localModels}
      onChoose={(choice) => {
        if (choice.method === 'local' && !choice.model) {
          void connect(selected(choice))
        } else {
          setAttempt(selected(choice))
        }
      }}>
      {panel && <ConnectionPanel {...panel} onContinue={(fields) => connect(panel, fields)} onBack={back}
        authorizationControls={panel.url && <Button variant="primary" onClick={() => {
          window.open(panel.url, '_blank', 'noopener,noreferrer')
        }}>Open sign-in</Button>} />}
    </Intelligence>}
  </ConfigurationView>
}
