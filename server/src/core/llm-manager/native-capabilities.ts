import { getLLMModelCatalogEntry } from './llm-model-catalog'
import { MEDIA_PROVIDERS } from './media-generation/media-providers'
import { MediaKind } from './media-generation/media-generation-types'
import { OPENAI_VIDEO } from './llm-providers/openai/openai-policy'
import { LLMProviders } from './types'
import type { HostedPage, HostedSearchResult, HostedWebOptions, WebContext } from './llm-providers/native-web-tools'

interface WebAdapter {
  search(context: WebContext, query: string, options: HostedWebOptions): Promise<HostedSearchResult>
  fetchPage(context: WebContext, url: string): Promise<HostedPage>
}

export interface NativeCapabilities {
  inputMediaTypes: readonly string[] | undefined
  hostedVideo: { name: string, maxBytes: number } | undefined
  web: (() => Promise<WebAdapter>) | undefined
  generation: MediaKind[]
}

// Keep SDK clients out of catalog discovery. Each adapter implements both
// search and URL reading through the same profile-bound provider transport.
const WEB_ADAPTERS: Partial<Record<LLMProviders, NativeCapabilities['web']>> = {
  [LLMProviders.OpenAI]: () => import('./llm-providers/openai/openai-native-web-tools'),
  [LLMProviders.Anthropic]: () => import('./llm-providers/anthropic/anthropic-native-web-tools'),
  [LLMProviders.OpenRouter]: () => import('./llm-providers/openrouter/openrouter-native-web-tools'),
  [LLMProviders.DeepSeek]: () => import('./llm-providers/deepseek/deepseek-native-web-tools'),
  [LLMProviders.MoonshotAI]: () => import('./llm-providers/moonshotai/moonshotai-native-web-tools'),
  [LLMProviders.ZAI]: () => import('./llm-providers/zai/zai-native-web-tools')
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
  const web = provider ? WEB_ADAPTERS[provider] : undefined
  const kinds = provider ? MEDIA_PROVIDERS[provider]?.kinds ?? [] : []
  const generation = usesChatGPTSubscription
    ? kinds.filter((kind) => kind === MediaKind.Image)
    : kinds

  return { inputMediaTypes, hostedVideo, web, generation }
}
