import { LogHelper } from '@/helpers/log-helper'
import { CompletionFailureKind } from '../../types'
import type { ProviderPolicy } from '../provider-policy'

// Z.AI reports entitlement failures and exhausted plan windows with HTTP 429.
const PLAN_ERRORS = new Set([
  '1113', '1308', '1309', '1310', '1311', '1313', '1314', '1315',
  '1316', '1317', '1318', '1319', '1320', '1321'
])

export const zaiPolicy: ProviderPolicy = {
  classifyRejection(status, error) {
    if (status === 429 && PLAN_ERRORS.has(String(error.code))) {
      return CompletionFailureKind.Provider
    }

    return undefined
  },
  prepareTools(params) {
    if (params.toolChoice !== 'auto') {
      delete params.toolChoice
      LogHelper.title('LLM Provider')
      LogHelper.debug('Z.AI compatibility: omitted unsupported tool_choice to use the provider default.')
    }
  }
}
