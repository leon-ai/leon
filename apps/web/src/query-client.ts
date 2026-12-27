import { QueryClient, type FetchQueryOptions } from '@tanstack/react-query'
import { APIError, requestErrors } from '@/data/request-errors'

const QUERY_STALE_TIME = 60_000

export const queryClient = new QueryClient({
  queryCache: requestErrors.queryCache,
  mutationCache: requestErrors.mutationCache,
  defaultOptions: {
    queries: {
      staleTime: QUERY_STALE_TIME,
      gcTime: 5 * 60_000,
      retry: (count, error): boolean => !(error instanceof APIError && error.status < 500) && count < 1
    }
  }
})

/**
 * Share fresh and in-flight reads with the next view. A speculative failure
 * must not trigger a toast or background retries before that view opens.
 */
export function prefetchDialogQuery<T>(options: FetchQueryOptions<T>): void {
  void queryClient.prefetchQuery({
    ...options, retry: false, meta: { ...options.meta, errorToast: false }
  })
}
