import { CompletionFailureKind } from '../../types'
import type { ProviderPolicy } from '../provider-policy'

const SPEND_LIMIT_ERROR = 'enforced_spend_limit_reached'

export const anthropicPolicy: ProviderPolicy = {
  classifyRejection(status, error) {
    const code = error.details?.error_code ?? error.code
    if (status === 429 && (code === SPEND_LIMIT_ERROR || error.type === SPEND_LIMIT_ERROR)) {
      return CompletionFailureKind.Provider
    }

    return undefined
  }
}
