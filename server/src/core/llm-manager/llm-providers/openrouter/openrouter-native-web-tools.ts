import { createOpenRouter } from '@openrouter/ai-sdk-provider'
import { samePage, type WebResponse } from '@@/bridges/runtime/nodejs/web-response-reader'
import {
  webClient, streamSearch, FETCH_PROMPT, MAX_OUTPUT_TOKENS,
  type WebContext, type HostedPage, type HostedWebOptions, type HostedSearchResult,
  MAX_CONTENT_TOKENS, postWebRequest, searchBudget
} from '../native-web-tools'

/**
 * Request web-backed answers from OpenRouter using the selected session model.
 */
export async function search(
  context: WebContext, query: string, options: HostedWebOptions
): Promise<HostedSearchResult> {
  const client = createOpenRouter(webClient(context))
  const budget = searchBudget(options)

  return streamSearch(
    context, query, options, client.chat(context.target.model),
    {
      ...client.tools.webSearch({}),
      // OpenRouter reads server tool controls from the nested parameters object.
      args: budget ? {
        parameters: {
          search_context_size: options.depth,
          max_results: budget.results,
          max_uses: budget.searches
        }
      } : {}
    }
  )
}

/**
 * Require evidence that OpenRouter opened the requested page.
 */
export async function fetchPage(context: WebContext, url: string): Promise<HostedPage> {
  const data = await postWebRequest<WebResponse>(context, '/responses', {
    model: context.target.model, instructions: FETCH_PROMPT, input: url,
    tools: [{
      type: 'openrouter:web_fetch',
      parameters: { max_uses: 1, max_content_tokens: MAX_CONTENT_TOKENS }
    }],
    max_output_tokens: MAX_OUTPUT_TOKENS,
    max_tool_calls: 1
  })

  const fetched = data.output?.find((item) =>
    item.type === 'openrouter:web_fetch' && item.status === 'completed' &&
    (!item.httpStatus || item.httpStatus < 400) && samePage(item.url, url)
  )
  if (!data.error && data.status === 'completed' && typeof fetched?.content === 'string') {
    return { content: fetched.content, title: fetched.title }
  }

  return { content: '' }
}
