import { useCallback, useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { DESKTOP_PERSONALIZATION_PATH, DESKTOP_SIGN_IN_RETURN_PATH } from '../../../../../bridges/runtime/contracts/desktop-client'
import type { LocalModelJob, OnboardingStatus } from '../../../../../bridges/runtime/contracts/onboarding'
import { isOAuthAuthorizationURL } from '../../../../../bridges/runtime/contracts/oauth-popup'
import { reserveAuthorizationWindow } from '@/data/connection-authorization'
import { isDesktopClient } from '@/data/turn-client'
import { APIError, requestAPI } from '@/data/api'
import { requestErrors } from '@/data/request-errors'
import { useOnboarding, useOnboardingView, type ConnectedModel, type Introduction } from '@/data/onboarding'
import { useProfile } from '@/data/profile'
import { Button } from '@/components/button'
import { ConfigurationView } from './configuration'
import {
  CONNECTION_CHECK_MESSAGE, LOCAL_LOADING_MESSAGE, ConnectionPanel, Intelligence,
  initialConnection, type ModelConnection, type ConnectionScreen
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

// Manually entered and discovered API keys go through the same verification.
function usesAPIKey(choice: ModelConnection): boolean {
  return choice.method === 'key' || (choice.method === 'fellow' && !choice.fellow.signIn && !choice.fellow.subscription)
}

function selected(choice: ModelConnection): Attempt {
  return { choice, ...initialConnection(choice) }
}

function openSignIn(url: string): void {
  window.open(url, '_blank', 'noopener,noreferrer')
}

function localAttempt(localJob: LocalModelJob): Attempt {
  const { progress } = localJob
  return {
    ...selected({ method: 'local' }), localJob,
    screen: progress.stage === 'installed' ? { stage: 'checking', message: LOCAL_LOADING_MESSAGE } : progress
  }
}

/** Keep credentials out of React state, query keys and mutation caches, even across failures. */
export function useModelConnection(
  endpoint: 'onboarding' | 'model-providers', key: readonly string[],
  status: Pick<OnboardingStatus, 'connected' | 'localJob' | 'localModels'> | undefined
) {
  const profile = useProfile()
  const client = useQueryClient()
  const [attempt, setAttempt] = useState<Attempt>()
  const [selection, setConnected] = useState<ConnectedModel | null>()
  const connected = selection === null ? undefined : selection ?? status?.connected
  const signingIn = useRef(false)
  const request = useRef<AbortController | null>(null)
  const cancellation = useRef<Promise<unknown> | undefined>(undefined)

  function cancelSetup(): void {
    signingIn.current = false
    cancellation.current = requestAPI(endpoint, {
      method: 'POST', body: JSON.stringify({ action: 'cancel' })
    }).catch(() => undefined)
  }

  const job = attempt?.localJob
  const local = useQuery({
    enabled: Boolean(job),
    queryKey: [endpoint, 'local-model', profile, job?.id],
    queryFn: ({ signal }) => requestAPI<LocalModelJob>(endpoint + '/local-model', { signal }),
    refetchInterval: ({ state }) => {
      const stage = state.data?.progress.stage
      return stage === 'installed' || stage === 'failed' || state.error ? false : stage === 'recommended' ? 2_000 : 350
    },
    networkMode: 'always', retry: 1, gcTime: 0
  })
  const waiting = attempt?.screen.stage === 'authorizing' && Boolean(attempt.url)
  const login = useQuery({
    enabled: waiting,
    queryKey: [endpoint, 'sign-in', profile, attempt?.provider, waiting],
    queryFn: ({ signal }) => requestAPI<{ waiting: boolean, connected?: ConnectedModel, message?: string }>(endpoint + '/sign-in', { signal }),
    // The browser can cover or minimize Desktop during the provider's sign-in.
    refetchIntervalInBackground: isDesktopClient(),
    refetchInterval: 1_000, retry: false, gcTime: 0
  })

  useEffect(() => {
    if (!waiting || login.isFetching || (!login.isError && login.data?.waiting)) {
      return
    }
    signingIn.current = false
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

  useEffect(() => () => {
    request.current?.abort()
    // Closing settings must release an unfinished browser sign-in.
    if (signingIn.current && endpoint === 'model-providers') {
      cancelSetup()
    }
  }, [endpoint])

  // A reload can reattach to an assessment or a large transfer still running on the server.
  useEffect(() => {
    if (status?.localJob) {
      setConnected(null)
      setAttempt(localAttempt(status.localJob))
    }
  }, [status?.localJob])

  function back(): void {
    request.current?.abort()
    if (attempt?.screen.stage === 'authorizing' || (attempt?.choice.method === 'local' && !attempt.choice.model)) {
      // Return immediately, then let the server release its listener or files before retrying.
      cancelSetup()
    }
    setAttempt(undefined)
  }

  const connect = useCallback(async (
    choice: ModelConnection, fields?: Record<string, string>, download?: string
  ): Promise<void> => {
    const pending = selected(choice)
    if (choice.method === 'key') {
      if (!fields) {
        // Settings already renders the key field alongside the method switch.
        setAttempt(endpoint === 'onboarding' ? pending : undefined)
        return
      }
      pending.screen = { stage: 'checking', message: CONNECTION_CHECK_MESSAGE }
    }

    // Desktop routes external URLs to the system browser. Web browsers need
    // the original click to open a window, even if the server takes a while.
    const desktop = isDesktopClient()
    let popup = pending.screen.stage === 'authorizing' && !desktop ? reserveAuthorizationWindow() : null
    const controller = new AbortController()
    request.current = controller
    setAttempt(pending)

    try {
      await cancellation.current
      controller.signal.throwIfAborted()
      const result = await requestAPI<{ url?: string, connected?: ConnectedModel, localJob?: LocalModelJob }>(endpoint, {
        method: 'POST', signal: controller.signal,
        body: JSON.stringify(choice.method === 'key'
          ? { action: 'key', provider: choice.provider.id, model: choice.model, key: fields?.['api_key'] }
          : choice.method === 'fellow' ? { action: 'fellow', id: choice.fellow.id }
          : choice.method === 'subscription' ? { action: 'subscription', provider: choice.provider.id }
          : { action: 'local', model: choice.model, download })
      })
      controller.signal.throwIfAborted()
      if (result.localJob) {
        setAttempt(localAttempt(result.localJob))
      } else if (result.url && isOAuthAuthorizationURL(result.url)) {
        signingIn.current = true
        setAttempt({ ...pending, url: result.url, screen: { stage: 'authorizing' } })
        // A blocked or closed popup can still be opened from the waiting screen.
        try {
          if (desktop) {
            openSignIn(result.url)
          } else if (popup && !popup.closed) {
            popup.location.replace(result.url)
            popup = null
          }
        } catch {
          // The manual sign-in action remains available.
        }
      } else if (result.connected) {
        setConnected(result.connected)
        setAttempt(undefined)
      } else {
        throw new Error('Missing connection result.')
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        const message = error instanceof APIError ? error.message : 'I couldn’t reach my server. Please try again.'
        if (endpoint === 'model-providers' && usesAPIKey(choice)) {
          setAttempt(undefined)
          requestErrors.report(new Error(message), { profile, errorTitle: 'I couldn’t verify the API key' })
        } else {
          setAttempt({ ...pending, screen: { stage: 'failed', message } })
        }
      }
    } finally {
      popup?.close()
    }
  }, [endpoint, profile])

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
      void connect({ method: 'local', model })
    }
  }, [job, local.data, local.isError, connect, client, key])

  const panel = job && local.data?.id === job.id ? localAttempt(local.data) : attempt

  const signInURL = panel?.url

  // Settings keeps the credential field mounted while its submit button is busy.
  const checkingKey = endpoint === 'model-providers' && Boolean(panel && usesAPIKey(panel.choice))
  const content = !checkingKey && panel && <ConnectionPanel {...panel} embedded={endpoint === 'model-providers'} onBack={back}
    onContinue={(fields) => connect(panel.choice, fields,
      panel.screen.stage === 'recommended' ? panel.localJob?.id : undefined)}
    authorizationControls={signInURL && <Button variant="secondary" onClick={() => openSignIn(signInURL)}>
      Open sign-in
    </Button>} />

  return { connected, setConnected, connect, content, checkingKey, activity: panel?.screen.stage ?? 'choosing' as const }
}

/**
 * Only the first-run flow advances to personalization after connecting.
 */
export function Setup() {
  const { key, status } = useOnboarding()
  const client = useQueryClient()
  const { connected, setConnected, connect, content, activity } = useModelConnection('onboarding', key, status)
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

  // Only the isolated dev:setup build previews the notice with reporting disabled.
  const showMetricsNotice = status?.shareMetrics === true || import.meta.env.MODE === 'setup-preview'

  if (preview && connected && !meet.isError) {
    return null
  }

  return <ConfigurationView showMetricsNotice={showMetricsNotice}
    distribution={status?.distribution} machine={status?.machine ?? 'computer'} step={connected ? 'ready' : 'model'}
    activity={activity}
    onBack={() => {
      meet.reset()
      setConnected(null)
    }} onFinish={() => meet.mutate()} busy={meet.isPending || meet.isSuccess} failed={meet.isError}>
    {status && <Intelligence suggestions={status.suggestions} localModels={status.localModels}
      onChoose={(choice) => void connect(choice)}>
      {content}
    </Intelligence>}
  </ConfigurationView>
}
