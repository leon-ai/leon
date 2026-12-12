import { getLLMModelCatalogEntry } from './llm-model-catalog'
import { MEDIA_PROVIDERS } from './media-generation/media-providers'
import { MediaKind } from './media-generation/media-generation-types'
import { OPENAI_VIDEO } from './llm-providers/openai/openai-policy'
import { LLMProviders } from './types'

const HOSTED_SEARCH_PROVIDERS = new Set<LLMProviders>([
  LLMProviders.OpenAI,
  LLMProviders.Anthropic,
  LLMProviders.DeepSeek,
  LLMProviders.OpenRouter,
  LLMProviders.ZAI,
  LLMProviders.MoonshotAI
])

export interface NativeCapabilities {
  inputMediaTypes: readonly string[] | undefined
  hostedVideo: { name: string, maxBytes: number } | undefined
  web: boolean
  generation: MediaKind[]
}

/**
 * Project model inputs separately from provider services. An account can
 * support generation without the chat model accepting that media as input.
 */
export function getNativeCapabilities(
  provider: LLMProviders | null,
  model?: string,
  usesChatGPTSubscription = false
): NativeCapabilities {
  const entry = model ? getLLMModelCatalogEntry(provider, model) : null
  const inputMediaTypes = usesChatGPTSubscription
    ? entry?.inputMediaTypes?.filter((type) => !type.startsWith('video/'))
    : entry?.inputMediaTypes ?? undefined
  const hostedVideo = provider === LLMProviders.OpenAI &&
    inputMediaTypes?.some((type) => type.startsWith('video/'))
    ? OPENAI_VIDEO : undefined
  const web = provider !== null && HOSTED_SEARCH_PROVIDERS.has(provider)
  const kinds = provider ? MEDIA_PROVIDERS[provider]?.kinds ?? [] : []
  const generation = usesChatGPTSubscription
    ? kinds.filter((kind) => kind === MediaKind.Image)
    : kinds

  return { inputMediaTypes, hostedVideo, web, generation }
}
