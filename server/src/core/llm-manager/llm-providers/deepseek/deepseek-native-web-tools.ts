import {
  postWebRequest, searchBudget, MAX_CONTENT_CHARS,
  type WebContext, type HostedPage, type HostedSearchResult, type HostedWebOptions
} from '../native-web-tools'

const DEEPSEEK_SEARCH_ENDPOINT = '/tools/search'
const DEEPSEEK_MAX_QUERY_CHARS = 128

interface DeepSeekSearchResponse {
  results: Array<{
    title: string
    url: string
    summary: string
    snippet: string
    date?: string | null
  }>
}

/**
 * Read page text through the DeepSeek hosted reader.
 */
export async function fetchPage(context: WebContext, url: string): Promise<HostedPage> {
  const data = await postWebRequest<{ content: string, title: string }>(
    context, '/tools/fetch', { url }
  )

  return { content: data.content || '', title: data.title }
}

/**
 * Keep DeepSeek search evidence with its source URLs.
 */
export async function search(
  context: WebContext,
  query: string,
  options: HostedWebOptions
): Promise<HostedSearchResult> {
  const { target } = context

  if (!query.trim() || Array.from(query).length > DEEPSEEK_MAX_QUERY_CHARS) {
    throw new Error(`DeepSeek search requires a nonblank query of at most ${DEEPSEEK_MAX_QUERY_CHARS} characters.`)
  }

  const data = await postWebRequest<DeepSeekSearchResponse>(
    context,
    DEEPSEEK_SEARCH_ENDPOINT,
    { query, count: searchBudget(options)?.results, need_content: false }
  )
  if (!Array.isArray(data.results)) {
    throw new Error('DeepSeek search returned an invalid search response.')
  }

  const content = data.results.map((source) => [
    source.title, source.url, source.date, source.summary || source.snippet
  ].filter(Boolean).join('\n')).join('\n\n')

  return {
    ...target,
    content: content.slice(0, MAX_CONTENT_CHARS) || 'No web search results were found.',
    format: 'markdown',
    success: true,
    complete: true,
    sources: data.results.map(({ url, title }) => ({ url, title })),
    completed_search_calls: 1,
    truncated: content.length > MAX_CONTENT_CHARS
  }
}
