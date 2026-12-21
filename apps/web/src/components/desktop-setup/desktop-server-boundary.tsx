import { useEffect, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { DESKTOP_BOOTSTRAP_META_NAME, DESKTOP_BOOTSTRAP_PATH } from '../../../../../bridges/runtime/contracts/desktop-client'
import { Button } from '@/components/button'
import { DesktopSetupView, SetupPhase, type SetupState } from './desktop-setup'
import { DesktopStartupView } from './desktop-startup'

const RECOVERY_INTERVAL_MS = 15_000
const STATE_KEY = ['desktop-setup'] as const
const bootstrap = document.querySelector<HTMLMetaElement>(`meta[name="${DESKTOP_BOOTSTRAP_META_NAME}"]`)
const startup = bootstrap?.hasAttribute('data-startup')

/**
 * Keeps profile requests behind real server readiness, on the shared root URL.
 * Electron replaces the startup window. An existing main window reloads in place.
 */
export function DesktopServerBoundary({ children }: { children: ReactNode }) {
  if (!bootstrap) {
    return children
  }
  const content = <ManagedCore>{children}</ManagedCore>
  return startup ? <div className="desktop-startup-frame">{content}</div> : content
}

async function request<T>(action: string, body?: object): Promise<T> {
  const response = await fetch(`${DESKTOP_BOOTSTRAP_PATH}${action}`, body === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  })
  if (!response.ok) {
    const value = await response.json() as { message?: string }
    throw new Error(value.message ?? 'I could not prepare my server.')
  }
  return (response.status === 204 ? undefined : await response.json()) as T
}

function ManagedCore({ children }: { children: ReactNode }) {
  const cache = useQueryClient()
  const query = useQuery({ queryKey: STATE_KEY, queryFn: () => request<SetupState>('state'),
    retry: false, refetchOnWindowFocus: false, staleTime: Infinity,
    // Incoming snapshots reset the interval. Recheck a silent stream until setup settles.
    refetchInterval: ({ state }) => !state.data || state.data.phase === SetupPhase.Running ||
      state.data.phase === SetupPhase.Idle ? RECOVERY_INTERVAL_MS : false
  })
  const action = useMutation({
    mutationFn: (name: 'start' | 'logs') => request(name, {})
  })
  const data = query.data
  const ready = data?.phase === SetupPhase.Complete

  useEffect(() => {
    const events = new EventSource(`${DESKTOP_BOOTSTRAP_PATH}events`)
    events.onmessage = (event) => {
      // A slower state request must not overwrite a newer event.
      void cache.cancelQueries({ queryKey: STATE_KEY }, { silent: true, revert: false })
      cache.setQueryData(STATE_KEY, JSON.parse(event.data) as SetupState)
    }
    return () => events.close()
  }, [cache])
  useEffect(() => {
    if (ready && bootstrap?.content === 'pending' && !startup) {
      window.location.reload()
    }
  }, [ready])

  if (bootstrap?.content === 'complete' && (ready || query.isPending)) {
    return children
  }
  if (!data && query.error) {
    return <main className="setup">
      <p role="alert">{query.error.message}</p>
      <Button variant="primary" disabled={query.isFetching} onClick={() => void query.refetch()}>Retry</Button>
    </main>
  }
  if (!data || (ready && !startup) || (startup && data.phase === SetupPhase.Idle)) {
    return <DesktopStartupView />
  }
  return <DesktopSetupView data={data} pending={action.isPending} error={action.error?.message ?? null}
    onStart={() => action.mutate('start')}
    onLogs={() => action.mutate('logs')} />
}
