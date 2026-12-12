import {
  postWebRequest, searchBudget,
  type WebContext, type HostedPage, type HostedSearchResult, type HostedWebOptions
} from '../native-web-tools'

const KIMI_SEARCH_TIMEOUT_SECONDS = 30
const KIMI_SEARCH_ENDPOINT = '/tools/search_pro'

interface KimiSearchResponse {
  search_results?: Array<{
    title: string
    url: string
    date?: string
    snippet?: string
    chunks?: Array<{ text: string }>
  }>
}

/**
 * Read page text through the Kimi hosted reader.
 */
export async function fetchPage(context: WebContext, url: string): Promise<HostedPage> {
  const data = await postWebRequest<{ markdown: string, title: string }>(
    context, '/tools/fetch', { url }
  )

  return { content: data.markdown || '', title: data.title }
}

/**
 * Keep Kimi search evidence with its source URLs.
 */
export async function search(
  context: WebContext,
  query: string,
  options: HostedWebOptions
): Promise<HostedSearchResult> {
  const { target } = context

  const data = await postWebRequest<KimiSearchResponse>(
    context,
    KIMI_SEARCH_ENDPOINT,
    {
      text_query: query,
      limit: searchBudget(options)?.results,
      timeout_seconds: KIMI_SEARCH_TIMEOUT_SECONDS
    }
  )
  if (!Array.isArray(data.search_results)) {
    throw new Error('Kimi search returned an invalid search response.')
  }
  const content = data.search_results.map((source) => [
    source.title,
    source.url,
    source.date,
    source.snippet,
    ...(source.chunks || []).map((chunk) => chunk.text)
  ].filter(Boolean).join('\n')).join('\n\n')

  return {
    ...target,
    content: content || 'No web search results were found.',
    format: 'markdown',
    sources: data.search_results.map(({ url, title }) => ({ url, ...(title ? { title } : {}) }))
  }
}
