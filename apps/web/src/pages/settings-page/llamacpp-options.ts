import { queryOptions } from '@tanstack/react-query'

import { LLMProviders } from '../../../../../server/src/core/llm-manager/inference-contract'
import type { LlamaCPPSettings } from '../../../../../server/src/schemas/llamacpp-settings'
import { requestAPI } from '@/data/api'

export type { LlamaCPPSettings }
export const LLAMACPP_ENDPOINT = `model-providers/${LLMProviders.LlamaCPP}`
const SETTINGS_CACHE_MS = 15_000

/**
 * Keep the local settings read available between hovering the row and opening the form.
 */
export function llamaCPPOptions(profile: string): ReturnType<typeof queryOptions<LlamaCPPSettings>> {
  return queryOptions<LlamaCPPSettings>({
    queryKey: [LLAMACPP_ENDPOINT, profile],
    gcTime: SETTINGS_CACHE_MS,
    staleTime: SETTINGS_CACHE_MS,
    meta: { profile, errorTitle: 'I couldn’t load the llama.cpp settings' },
    queryFn: ({ signal }) => requestAPI<LlamaCPPSettings>(LLAMACPP_ENDPOINT, { signal })
  })
}
