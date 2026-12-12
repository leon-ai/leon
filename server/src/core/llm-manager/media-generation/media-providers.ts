import { getRequiredLLMProviderAccountConfig } from '../llm-provider-account-configs'
import { LLMProviders } from '../types'
import { MediaKind } from './media-generation-types'

/**
 * Endpoint capabilities are distinct from the text-model catalog. Model access
 * is still checked by the provider; image understanding never implies output.
 */
export const MEDIA_PROVIDERS: Partial<
  Record<
    LLMProviders,
    {
      base_url: string
      kinds: MediaKind[]
      models: Partial<Record<MediaKind, string[]>>
    }
  >
> = {
  [LLMProviders.OpenAI]: {
    base_url: getRequiredLLMProviderAccountConfig(LLMProviders.OpenAI).baseURL,
    kinds: [MediaKind.Image, MediaKind.Document],
    models: {
      image: ['gpt-image-2.6-flare', 'gpt-image-2.6-sunburst'],
      document: ['gpt-6-astra']
    }
  },
  [LLMProviders.Anthropic]: {
    base_url: getRequiredLLMProviderAccountConfig(LLMProviders.Anthropic).baseURL,
    kinds: [MediaKind.Document],
    models: { document: ['claude-opus-5-5'] }
  },
  [LLMProviders.OpenRouter]: {
    base_url: getRequiredLLMProviderAccountConfig(LLMProviders.OpenRouter).baseURL,
    kinds: [MediaKind.Image],
    models: {
      image: ['google/gemini-3.1-flash-image']
    }
  },
  [LLMProviders.ZAI]: {
    base_url: getRequiredLLMProviderAccountConfig(LLMProviders.ZAI).baseURL,
    kinds: [MediaKind.Image],
    models: { image: ['glm-image'] }
  },
  [LLMProviders.MiniMax]: {
    base_url: getRequiredLLMProviderAccountConfig(LLMProviders.MiniMax).baseURL,
    kinds: [MediaKind.Image],
    models: {
      image: ['image-01']
    }
  },
  [LLMProviders.HuggingFace]: {
    base_url: new URL(
      getRequiredLLMProviderAccountConfig(LLMProviders.HuggingFace).baseURL
    ).origin,
    kinds: [MediaKind.Image],
    models: {}
  },
  [LLMProviders.SGLang]: {
    base_url: '',
    kinds: [MediaKind.Image],
    models: {}
  }
}
