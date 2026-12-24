import { useEffect } from 'react'
import { useQuery, type UseQueryResult } from '@tanstack/react-query'

import type { IntroductionStep, OnboardingStatus as ServerStatus } from '../../../../bridges/runtime/contracts/onboarding'
import { requestAPI } from './api'
import { useProfile } from './profile'
import { profileAuthQueryOptions } from './profile-query'

// Only the Meet Leon transition plays the opening. Restoring a profile shows its existing history.
export type OnboardingStatus = ServerStatus & { playOpening?: boolean }
export type ConnectedModel = NonNullable<ServerStatus['connected']>
export type { Introduction } from '../../../../bridges/runtime/contracts/onboarding'

/** Normal sessions make no setup requests. Scope pending progress to the active profile. */
export function useOnboarding(): {
  pending: boolean
  key: string[]
  query: UseQueryResult<OnboardingStatus>
  status: OnboardingStatus | undefined
} {
  const profile = useProfile()
  const auth = useQuery({ ...profileAuthQueryOptions, enabled: false })
  const pending = Boolean(profile && auth.data?.onboarding)
  const key = ['onboarding', profile]
  const query = useQuery({
    queryKey: key, enabled: pending, staleTime: Infinity,
    queryFn: ({ signal }) => requestAPI<OnboardingStatus>('onboarding', { signal })
  })

  return { pending, key, query, status: pending ? query.data : undefined }
}

/**
 * Report only mounted onboarding screens. The collector counts a returning
 * installation once, even after a reload or a retried request.
 */
export function useOnboardingView(view?: IntroductionStep | 'meet' | 'reached_home'): void {
  useEffect(() => {
    if (view) {
      void requestAPI('onboarding/view', {
        method: 'POST', body: JSON.stringify({ view })
      }).catch(() => {
        // Reporting must never interrupt setup.
      })
    }
  }, [view])
}
