import { LogHelper } from '@/helpers/log-helper'
import { CompletionFailureKind } from '../../types'
import type { ProviderPolicy } from '../provider-policy'

const BUSY_REASON = 'in_flight_budget_exhausted'

export const openRouterPolicy: ProviderPolicy = {
  supportsResponses: true,
  classifyRejection(status, error) {
    // A concurrent request can temporarily reserve the remaining balance.
    if (status === 402 && error.metadata?.reason === BUSY_REASON) {
      return CompletionFailureKind.Unavailable
    }

    return undefined
  },
  prepareTools(params) {
    // Forced choices can exclude every upstream endpoint for a routed model.
    if (params.toolChoice === 'required' || typeof params.toolChoice !== 'string') {
      delete params.toolChoice
      LogHelper.title('LLM Provider')
      LogHelper.debug('OpenRouter compatibility: omitted forced tool_choice (tool list remains constrained).')
    }
  }
}
