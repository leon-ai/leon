import { queryOptions } from '@tanstack/react-query'

import { STARTER_TIMEOUT_MS, type SessionStarter } from '../../../../bridges/runtime/contracts/session-starters'
import { requestAPI } from './api'

export const starterQueryKey = ['session-starters'] as const
const STARTER_CACHE_MS = 30 * 60_000
// Give the server time to return its fallback after the inference deadline.
const STARTER_REQUEST_TIMEOUT_MS = STARTER_TIMEOUT_MS + 1_000

/**
 * Share the first personalized drafts with ordinary visits to the same Home page.
 */
export function starterOptions(
  profile: string, workspaceId: string | null, onboarding = false
): ReturnType<typeof queryOptions<SessionStarter[]>> {
  return queryOptions<SessionStarter[]>({
    queryKey: [...starterQueryKey, profile, workspaceId],
    // Leave the query signal unused so generation can finish after navigation.
    queryFn: () => {
      const search = workspaceId ? '?workspace_id=' + encodeURIComponent(workspaceId)
        : onboarding ? '?onboarding=true' : ''
      return requestAPI<SessionStarter[]>('sessions/starters' + search, {
        method: 'POST', signal: AbortSignal.timeout(STARTER_REQUEST_TIMEOUT_MS)
      })
    },
    meta: { profile, errorToast: false },
    staleTime: STARTER_CACHE_MS,
    gcTime: STARTER_CACHE_MS,
    refetchOnWindowFocus: false,
    networkMode: 'always',
    retry: false
  })
}
