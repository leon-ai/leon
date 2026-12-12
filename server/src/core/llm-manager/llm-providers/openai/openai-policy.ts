import { OPENAI_VIDEO_MAX_BYTES } from '../../../owner-attachments/owner-attachment-contract'
import { CompletionFailureKind } from '../../types'
import type { ProviderPolicy } from '../provider-policy'

export const OPENAI_VIDEO = {
  name: 'video_read',
  maxBytes: OPENAI_VIDEO_MAX_BYTES
} as const

const BILLING_ERRORS = new Set([
  'insufficient_quota',
  'credit_balance_exhausted',
  'organization_spend_limit_exceeded',
  'organization_usage_limit_exceeded',
  'project_spend_limit_exceeded',
  'api_key_spend_limit_exceeded'
])

export const openAIPolicy: ProviderPolicy = {
  supportsResponses: true,
  classifyRejection(status, error) {
    if (status === 429 && (BILLING_ERRORS.has(String(error.code)) ||
      BILLING_ERRORS.has(error.type ?? ''))) {
      return CompletionFailureKind.Provider
    }

    return undefined
  }
}
