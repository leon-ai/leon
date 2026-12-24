import { classifyRequestFailure } from '../../helpers/request-failure'
import type { OnboardingFailure } from '../telemetry/onboarding-reasons'

/**
 * Classify structured errors without inspecting messages, URLs or provider response bodies.
 * Fetch wraps network errors in a TypeError with a system error as its cause.
 */
export function classifySetupFailure(error: unknown, context?: 'model'): OnboardingFailure {
  for (const item of [error, (error as Error | null)?.cause]) {
    const detail = item as (NodeJS.ErrnoException & { statusCode?: number, status?: number, response?: { status?: number } }) | null
    switch (detail?.code) {
      case 'ENOSPC':
      case 'EDQUOT':
        return 'disk_space'
      case 'EACCES':
      case 'EPERM':
      case 'EROFS':
        return 'permission'
      case 'EADDRINUSE':
        return 'port_in_use'
      case 'UND_ERR_CONNECT_TIMEOUT':
      case 'UND_ERR_HEADERS_TIMEOUT':
      case 'UND_ERR_BODY_TIMEOUT':
        return 'timeout'
      case 'EAI_AGAIN':
      case 'ENETUNREACH':
      case 'EHOSTUNREACH':
        return 'connection'
    }
    const status = detail?.statusCode ?? detail?.status ?? detail?.response?.status
    if (context === 'model' && status === 404) {
      return 'model_unavailable'
    }
    if (status === 402) {
      return 'insufficient_credits'
    }
    const reason = classifyRequestFailure(item)
    if (reason !== 'unknown') {
      return reason
    }
  }
  return 'unknown'
}
