import { lazyRouteComponent } from '@tanstack/react-router'

import { prefetchModule } from '@/utils/prefetch'
import { queryClient } from '@/query-client'
import { profileAuthQueryOptions } from '@/data/profile-query'

export const SettingsPage = lazyRouteComponent(() => import('@/pages/settings-page/settings-page'), 'SettingsPage')
export const Insights = lazyRouteComponent(() => import('@/pages/insights-page/insights-page'), 'Insights')

/**
 * Fetch the initial reads alongside the dialog code without adding charts to startup.
 */
export function prepareInsights(profile: string): void {
  void Insights.preload?.()
  prefetchModule(async () => {
    const { prefetchOverview } = await import('@/data/insights')
    if (profile && queryClient.getQueryData(profileAuthQueryOptions.queryKey)?.profile_name === profile) {
      prefetchOverview(profile)
    }
  })
}
