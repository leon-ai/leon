import { STARTER_TIMEOUT_MS } from '../../../../bridges/runtime/contracts/onboarding'
import { requestAPI } from './api'

export const starterQueryKey = ['session-starters'] as const
// Give the server time to return its fallback after the inference deadline.
const STARTER_REQUEST_TIMEOUT_MS = STARTER_TIMEOUT_MS + 1_000

/**
 * Cancel optional inference when its composer goes away or the server stops responding.
 */
export function requestStarters<T>(path: string, signal: AbortSignal): Promise<T[]> {
  return requestAPI<T[]>(path, {
    method: 'POST',
    signal: AbortSignal.any([signal, AbortSignal.timeout(STARTER_REQUEST_TIMEOUT_MS)])
  })
}
