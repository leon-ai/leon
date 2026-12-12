import { createAnthropic } from '@ai-sdk/anthropic'
import { generateText, stepCountIs } from 'ai'
import { samePage } from '@@/bridges/runtime/nodejs/web-response-reader'
import {
  webClient, streamSearch, searchBudget, FETCH_PROMPT, MAX_OUTPUT_TOKENS,
  type WebContext, type HostedPage, type HostedWebOptions, type HostedSearchResult, MAX_CONTENT_TOKENS
} from '../native-web-tools'

/**
 * Request web-backed answers from Anthropic using the selected session model.
 */
export async function search(
  context: WebContext, query: string, options: HostedWebOptions
): Promise<HostedSearchResult> {
  const client = createAnthropic(webClient(context))
  const budget = searchBudget(options)

  return streamSearch(
    context, query, options, client(context.target.model),
    client.tools.webSearch_20250305(budget ? { maxUses: budget.searches } : {})
  )
}

/**
 * Require evidence that Anthropic opened the requested page.
 */
export async function fetchPage(context: WebContext, url: string): Promise<HostedPage> {
  const anthropic = createAnthropic(webClient(context))
  const { target: { model }, signal } = context
  let content = ''
  let title: string | undefined
  let contentKind: 'summary' | undefined

  const result = await generateText({
    model: anthropic(model),
    system: FETCH_PROMPT,
    prompt: url,
    tools: { web_fetch: anthropic.tools.webFetch_20250910({
      maxUses: 1, maxContentTokens: MAX_CONTENT_TOKENS,
      citations: { enabled: true }
    }) },
    stopWhen: stepCountIs(3),
    maxOutputTokens: MAX_OUTPUT_TOKENS,
    maxRetries: 0,
    abortSignal: signal
  })
  for (const step of result.steps) {
    for (const toolResult of step.toolResults) {
      if (toolResult.dynamic) {
        continue
      }
      const output = toolResult.output
      if (output.type === 'web_fetch_result' && samePage(output.url, url)) {
        title = output.content.title || undefined
        if (output.content.source.type === 'text') {
          content = output.content.source.data
        } else {
          // PDFs are binary documents; never present their base64 as page text.
          if (result.finishReason === 'length' || result.finishReason === 'error') {
            throw new Error('The PDF summary did not complete. Use the browser tool instead.')
          }
          content = result.text
          contentKind = 'summary'
        }
      }
    }
  }

  return { content, title, ...(contentKind ? { contentKind } : {}) }
}
