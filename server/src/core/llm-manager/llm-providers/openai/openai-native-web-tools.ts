import type { ToolSet } from 'ai'
import { createOpenAI } from '@ai-sdk/openai'
import { readFetchedSummary, type WebResponse } from '@@/bridges/runtime/nodejs/web-response-reader'
import {
  webClient, streamSearch, FETCH_PROMPT, MAX_OUTPUT_TOKENS,
  type WebContext, type HostedPage, type HostedWebOptions, type HostedSearchResult, postWebRequest
} from '../native-web-tools'

/**
 * Request web-backed answers from OpenAI using the selected session model.
 */
export async function search(
  context: WebContext, query: string, options: HostedWebOptions
): Promise<HostedSearchResult> {
  const client = createOpenAI(webClient(context))
  const tool = client.tools.webSearch(
    options.depth ? { searchContextSize: options.depth } : {}
  )

  return streamSearch(
    context, query, options, client.responses(context.target.model),
    tool as ToolSet[string],
    { openai: { store: false } }
  )
}

/**
 * Require evidence that OpenAI opened the requested page.
 */
export async function fetchPage(context: WebContext, url: string): Promise<HostedPage> {
  const data = await postWebRequest<WebResponse>(context, '/responses', {
    model: context.target.model, instructions: FETCH_PROMPT, input: url,
    tools: [{ type: 'web_search' }],
    max_output_tokens: MAX_OUTPUT_TOKENS,
    max_tool_calls: 1
  })

  return { content: readFetchedSummary(data, url), contentKind: 'summary' }
}
