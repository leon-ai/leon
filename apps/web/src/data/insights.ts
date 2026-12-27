import { hashKey, keepPreviousData, queryOptions, useMutation, useQuery, useQueryClient, type UseMutationResult, type UseQueryResult } from '@tanstack/react-query'

import { useToast } from '@/components/toast'
import { prefetchDialogQuery } from '@/query-client'
import type { InsightsTab } from '@/layout/app-layout/dialog-navigation'
import { DEFAULT_INSIGHTS_DAYS } from '../../../../server/src/core/insights/insights-contract'
import type {
  InsightsInterval, InsightsLifetime, InsightsUsage, EvaluationHistoryView, EvaluationQuery, PulseInsights, TelemetrySetting,
  UsageBreakdown, UsageBreakdownQuery
} from '../../../../server/src/core/insights/insights-contract'

import { requestAPI } from './api'
import { PROFILE_AUTH_QUERY_KEY, useProfile } from './profile'

const INSIGHTS_STALE_MS = 60_000
const EVALUATION_STALE_MS = 5 * 60_000
const INSIGHTS_ENDPOINT = 'insights'
const PROFILE_HEADER = 'x-leon-insights-profile'

export const DEFAULT_USAGE_FILTERS = {
  days: DEFAULT_INSIGHTS_DAYS, interval: 'day' as InsightsInterval, provider: '', model: '', contextPage: 0
}

type UsageFilters = typeof DEFAULT_USAGE_FILTERS

/**
 * Warm both overview reads independently so the story and charts can render together.
 */
export function prefetchOverview(profile: string, filters = DEFAULT_USAGE_FILTERS): void {
  prefetchDialogQuery(lifetimeOptions(profile))
  prefetchDialogQuery(usageOptions(profile, 'overview', filters))
}

/**
 * Loads lifetime activity once per profile, independently of the overview filters.
 */
export function useInsightsLifetime(): UseQueryResult<InsightsLifetime> {
  return useQuery(lifetimeOptions(useProfile()))
}

function lifetimeOptions(profile: string): ReturnType<typeof queryOptions<InsightsLifetime>> {
  return queryOptions<InsightsLifetime>({
    queryKey: ['insights-lifetime', profile],
    queryFn: ({ signal }) => requestAPI<InsightsLifetime>(`${INSIGHTS_ENDPOINT}/lifetime`, {
      signal, headers: { [PROFILE_HEADER]: profile }
    }),
    staleTime: INSIGHTS_STALE_MS,
    enabled: Boolean(profile)
  })
}

/**
 * Reads only the active owner's activity and cancels obsolete filter requests.
 */
export function usageOptions(profile: string, tab: InsightsTab, filters: UsageFilters): ReturnType<typeof queryOptions<InsightsUsage>> {
  const { days, provider, model, interval } = filters
  const contextPage = tab === 'context-window' ? filters.contextPage : undefined
  const calendar = tab === 'overview'
  const repeated = tab === 'repeated-queries'
  const query = new URLSearchParams({ days: String(days), interval })
  if (provider) {
    query.set('provider', provider)
  }
  if (model) {
    query.set('model', model)
  }
  if (repeated) {
    query.set('repeated', 'true')
  }
  if (contextPage !== undefined) {
    query.set('contextPage', String(contextPage))
  }
  if (calendar) {
    query.set('calendar', 'true')
  }

  return queryOptions<InsightsUsage>({
    queryKey: ['insights-usage', profile, days, provider, model, repeated, interval, contextPage, calendar],
    queryFn: ({ signal }) => requestAPI<InsightsUsage>(`${INSIGHTS_ENDPOINT}?${query}`, { signal, headers: { [PROFILE_HEADER]: profile } }),
    staleTime: INSIGHTS_STALE_MS,
    placeholderData: keepPreviousData,
    enabled: Boolean(profile) && (calendar || repeated || contextPage !== undefined)
  })
}

/**
 * Fetches the selected level of usage with the active profile and URL scope in the cache key.
 */
export function useUsageBreakdown(filters: UsageBreakdownQuery): UseQueryResult<UsageBreakdown> {
  return useQuery(breakdownOptions(useProfile(), filters))
}

/**
 * Share the exact selected period and page with the Sessions tab.
 */
export function breakdownOptions(profile: string, filters: UsageBreakdownQuery): ReturnType<typeof queryOptions<UsageBreakdown>> {
  const { page = 0, chartPage = 0, through, ...selection } = filters
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(filters)) {
    if (value !== undefined) {
      query.set(key, String(value))
    }
  }

  return queryOptions<UsageBreakdown>({
    queryKey: ['insights-breakdown', profile, selection, through, page, chartPage],
    queryFn: ({ signal }) => requestAPI<UsageBreakdown>(`${INSIGHTS_ENDPOINT}/breakdown?${query}`, {
      signal, headers: { [PROFILE_HEADER]: profile }
    }),
    enabled: Boolean(profile),
    staleTime: INSIGHTS_STALE_MS,
    // Keep the disclosure and chart controls mounted while paging the same selection.
    placeholderData: (previous, previousQuery) => {
      const key = previousQuery?.queryKey
      if (key && key[1] === profile && hashKey([key[2]]) === hashKey([selection]) &&
        (key[3] === through || (key[3] === undefined && previous?.through === through))) {
        return previous
      }
      return undefined
    }
  })
}

/**
 * Retrieves one page of recorded Pulse decisions for the active profile.
 */
export function useInsightsPulse(page: number): UseQueryResult<PulseInsights> {
  return useQuery(pulseOptions(useProfile(), page))
}

/**
 * Share the first Pulse page with navigation.
 */
export function pulseOptions(profile: string, page: number): ReturnType<typeof queryOptions<PulseInsights>> {
  return queryOptions<PulseInsights>({
    queryKey: ['insights-pulse', profile, page],
    queryFn: ({ signal }) => requestAPI<PulseInsights>(`${INSIGHTS_ENDPOINT}/pulse?page=${page}`, {
      signal, headers: { [PROFILE_HEADER]: profile }
    }),
    enabled: Boolean(profile),
    staleTime: INSIGHTS_STALE_MS
  })
}

/**
 * Requests only the selected evaluation series and page for the active profile.
 */
export function useInsightsEvaluations(filters: EvaluationQuery): UseQueryResult<EvaluationHistoryView> {
  const profile = useProfile()
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(filters)) {
    if (value !== undefined) {
      query.set(key, String(value))
    }
  }

  return useQuery({
    queryKey: ['insights-evaluations', profile, filters],
    queryFn: ({ signal }) => requestAPI<EvaluationHistoryView>(`${INSIGHTS_ENDPOINT}/evaluations?${query}`, {
      signal, headers: { [PROFILE_HEADER]: profile }
    }),
    enabled: Boolean(profile),
    staleTime: EVALUATION_STALE_MS,
    placeholderData: keepPreviousData,
    refetchOnWindowFocus: false,
    retry: 1
  })
}

/**
 * Reuse the consent read without starting a settings mutation.
 */
export function telemetryOptions(profile: string): ReturnType<typeof queryOptions<TelemetrySetting>> {
  const queryKey = ['telemetry-settings', profile] as const
  return queryOptions<TelemetrySetting>({
    queryKey,
    queryFn: ({ signal }) => requestAPI<TelemetrySetting>(`${INSIGHTS_ENDPOINT}/telemetry`, { signal, headers: { [PROFILE_HEADER]: profile } }),
    enabled: Boolean(profile)
  })
}

/**
 * Applies only consent changes acknowledged by the server for the current profile.
 */
export function useTelemetrySetting(): {
  setting: UseQueryResult<TelemetrySetting>
  change: UseMutationResult<TelemetrySetting, Error, boolean>
} {
  const profile = useProfile()
  const client = useQueryClient()
  const { showToast } = useToast()
  const options = telemetryOptions(profile)
  const setting = useQuery(options)
  const change = useMutation({
    mutationFn: (enabled: boolean) => requestAPI<TelemetrySetting>(`${INSIGHTS_ENDPOINT}/telemetry`, {
      method: 'PUT',
      headers: { [PROFILE_HEADER]: profile },
      body: JSON.stringify({ enabled })
    }),
    onSuccess: (result) => {
      client.setQueryData(options.queryKey, result)
      if (client.getQueryData<{ profile_name: string | null }>(PROFILE_AUTH_QUERY_KEY)?.profile_name !== profile) {
        return
      }
      showToast({
        title: result.enabled ? 'Usage sharing enabled' : 'Usage sharing disabled',
        type: 'success', description: ''
      })
    },
    retry: false, meta: { profile, errorTitle: 'Could not change usage sharing' }
  })
  return { setting, change }
}
