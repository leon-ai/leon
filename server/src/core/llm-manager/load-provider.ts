import path from 'node:path'

import { SERVER_CORE_PATH } from '@/constants'
import { FileHelper } from '@/helpers/file-helper'
import { LLMProviders } from './types'
import type { Provider } from './llm-provider/llm-provider-types'
import type { ResolvedLLMTarget } from './llm-routing'

/**
 * Construct one adapter with the supplied credentials. Account selection belongs
 * to the caller so an onboarding trial never falls back to a saved account.
 */
export async function loadProvider(target: ResolvedLLMTarget): Promise<Provider> {
  const providerName = target.provider

  if (!providerName) {
    throw new Error('Cannot create an LLM provider for a disabled target.')
  }

  if (!Object.values(LLMProviders).includes(providerName)) {
    throw new Error(
      `The LLM provider "${providerName}" is not supported.`
    )
  }

  const { default: provider } = await FileHelper.dynamicImportFromFile(
    path.join(
      SERVER_CORE_PATH,
      'llm-manager',
      'llm-providers',
      providerName,
      `${providerName}-llm-provider.js`
    )
  )

  return new provider(target) as Provider
}
