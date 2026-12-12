import { DateHelper } from '@/helpers/date-helper'
import {
  postWebRequest, searchBudget, searchPrompt, maxOutputTokens,
  type WebContext, type HostedPage, type HostedSearchResult, type HostedWebOptions
} from '../native-web-tools'

const ZAI_SEARCH_ENDPOINT = '/chat/completions'

interface ZAISearchResponse {
  choices?: Array<{
    message?: { content?: string | null }
    finish_reason?: string
  }>
  web_search?: Array<{ title: string, link: string, refer?: string }>
  usage?: { prompt_tokens?: number, completion_tokens?: number }
}

/**
 * Read page text through the Z.AI hosted reader.
 */
export async function fetchPage(context: WebContext, url: string): Promise<HostedPage> {
  const data = await postWebRequest<{ reader_result?: { content?: string, title?: string } }>(
    context, '/reader', { url, return_format: 'markdown', retain_images: false }
  )

  return { content: data.reader_result?.content || '', title: data.reader_result?.title }
}

/**
 * Keep Z.AI search evidence with its source URLs.
 */
export async function search(
  context: WebContext,
  query: string,
  options: HostedWebOptions
): Promise<HostedSearchResult> {
  const { target } = context

  const data = await postWebRequest<ZAISearchResponse>(
    context,
    ZAI_SEARCH_ENDPOINT,
    {
      model: target.model,
      messages: [
        {
          role: 'system',
          content: searchPrompt(options)
        },
        { role: 'user', content: `Current date and time: ${DateHelper.getDateTime()}.\n\n${query}` }
      ],
      max_tokens: maxOutputTokens(options),
      ...(typeof options?.temperature === 'number' &&
        Number.isFinite(options.temperature)
        ? { temperature: options.temperature }
        : {}),
      tools: [{
        type: 'web_search',
        web_search: {
          enable: true,
          search_engine: 'search-prime',
          search_result: true,
          count: searchBudget(options)?.results
        }
      }]
    }
  )
  const answer = data.choices?.[0]?.message?.content?.trim()
  // A model may ignore an unsupported search extension. Do not present its
  // ungrounded answer as a successful search in that case.
  if (!answer || !Array.isArray(data.web_search)) {
    throw new Error(`Z.AI hosted search returned no answer or search evidence for ${target.model}.`)
  }
  if (data.choices?.[0]?.finish_reason === 'length') {
    throw new Error('Z.AI hosted search reached its output limit before completing the answer.')
  }
  return {
    ...target,
    content: answer,
    format: 'markdown',
    sources: data.web_search.map(({ link, title }) => ({ url: link, ...(title ? { title } : {}) })),
    ...(typeof data.usage?.prompt_tokens === 'number'
      ? { used_input_tokens: data.usage.prompt_tokens } : {}),
    ...(typeof data.usage?.completion_tokens === 'number'
      ? { used_output_tokens: data.usage.completion_tokens } : {})
  }
}
