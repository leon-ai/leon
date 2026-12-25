import { STARTER_TIMEOUT_MS } from '../../../../bridges/runtime/contracts/onboarding'
import { requestAPI } from './api'

export const starterQueryKey = ['session-starters'] as const
// Give the server time to return its fallback after the inference deadline.
const STARTER_REQUEST_TIMEOUT_MS = STARTER_TIMEOUT_MS + 1_000

/**
 * Bound generation time even when the caller lets suggestions finish in the background.
 */
export function requestStarters<T>(path: string, signal?: AbortSignal): Promise<T[]> {
  const timeout = AbortSignal.timeout(STARTER_REQUEST_TIMEOUT_MS)

  return requestAPI<T[]>(path, {
    method: 'POST',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout
  })
}
