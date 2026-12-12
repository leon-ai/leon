import { hasProviderConnection } from '../provider-requests'
import { CONFIG_MANAGER } from '@/config'
import { LLMProviders } from '@/core/llm-manager/types'
import { MediaKind } from './media-generation-types'
import { getModelAccountCredentials } from '../llm-accounts'

import { MEDIA_PROVIDERS } from './media-providers'
import { getNativeCapabilities } from '../native-capabilities'

export { MEDIA_PROVIDERS }

/**
 * Resolves operations for the selected credential rather than a spare API key.
 */
export async function getMediaProviderCapabilities(provider: LLMProviders): Promise<{
  kinds: MediaKind[]
  models: Partial<Record<MediaKind, string[]>>
  configured: boolean
  auth_kind?: string
  requirement?: string
}> {
  const capabilities = {
    kinds: getNativeCapabilities(provider).generation,
    models: MEDIA_PROVIDERS[provider]?.models || {},
    configured:
      provider === LLMProviders.SGLang
        ? Boolean(CONFIG_MANAGER.getProviderGenerationBaseURL(provider))
        : hasProviderConnection(provider)
  }
  if (provider !== LLMProviders.OpenAI) {
    return capabilities
  }

  try {
    const credentials = await getModelAccountCredentials(provider)
    if (credentials?.['auth_kind'] === 'chatgpt') {
      return {
        kinds: getNativeCapabilities(provider, undefined, true).generation,
        models: {
          // Auto follows the same maintained image catalog for either auth method.
          image: capabilities.models.image || []
        },
        configured: true,
        auth_kind: 'chatgpt'
      }
    }
  } catch (error) {
    return {
      ...capabilities,
      configured: false,
      requirement: error instanceof Error ? error.message : String(error)
    }
  }

  return capabilities
}

/**
 * Exposes supported operations without claiming that an account has model access.
 */
export async function listMediaCapabilities(): Promise<Array<Record<string, unknown>>> {
  return Promise.all(Object.values(LLMProviders).map(async (provider) => {
    const capabilities = await getMediaProviderCapabilities(provider)

    return {
      provider,
      ...capabilities,
      ...(provider === LLMProviders.OpenAI && capabilities.auth_kind !== 'chatgpt'
        ? {
            hosted_image: {
              model: 'gpt-6-astra',
              options: { mode: 'hosted', image_model: 'gpt-image-2.6-flare' }
            }
          }
        : {}),
      ...(provider === LLMProviders.SGLang
        ? { requirement: 'A deployed SGLang Diffusion endpoint.' }
        : {}),
      ...(provider === LLMProviders.LlamaCPP
        ? {
            requirement:
              'The managed chat server has no image or document generation endpoint.'
          }
        : {})
    }
  }))
}
