import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'

import { Tool } from '@sdk/base-tool'
import { ToolkitConfig } from '@sdk/toolkit-config'

const TOOLKIT_ID = 'search_web'
const TOOL_ID = 'hosted'
const WEB_TIMEOUT_MS = 90_000

type HostedWebProvider =
  | 'openai' | 'anthropic' | 'deepseek'
  | 'openrouter' | 'zai' | 'moonshotai'

interface HostedFetchOptions {
  max_chars?: number
}

interface HostedFetchResult {
  provider: HostedWebProvider
  url: string
  title?: string
  content: string
  format: 'markdown'
  content_kind: 'extracted_text' | 'summary'
  truncated: boolean
}

interface HostedSearchOptions {
  provider?: 'auto' | HostedWebProvider
  model?: string
  depth?: 'low' | 'medium' | 'high'
  max_output_tokens?: number
  temperature?: number
}

interface HostedSearchResult {
  provider: HostedWebProvider
  model: string
  content: string
  format: 'markdown'
  success?: boolean
  complete?: boolean
  error?: string
  sources?: Array<{ url: string, title?: string }>
  completed_search_calls?: number
  truncated?: boolean
  used_input_tokens?: number
  used_output_tokens?: number
}

/**
 * Searches and reads URLs through the active provider's hosted web capabilities.
 */
export default class HostedTool extends Tool {
  private readonly config: ReturnType<typeof ToolkitConfig.load>

  constructor() {
    super()
    this.outputFormat = 'markdown'
    this.config = ToolkitConfig.load(TOOLKIT_ID, this.toolName)
    this.settings = ToolkitConfig.loadToolSettings(
      TOOLKIT_ID,
      this.toolName,
      {}
    )
  }

  get toolName(): string {
    return TOOL_ID
  }

  get toolkit(): string {
    return TOOLKIT_ID
  }

  get description(): string {
    return this.config['description']
  }

  /**
   * Runs hosted web search using the selected provider and model.
   */
  async searchWeb(
    query: string,
    options?: HostedSearchOptions
  ): Promise<HostedSearchResult> {
    return this.runWebRequest('search', query, options)
  }

  /**
   * Select the owner's OpenAI connection for an explicit search.
   */
  async searchOpenAI(
    query: string,
    options?: Omit<HostedSearchOptions, 'provider'>
  ): Promise<HostedSearchResult> {
    return this.searchWeb(query, { ...options, provider: 'openai' })
  }

  /**
   * Select the owner's Anthropic connection for an explicit search.
   */
  async searchAnthropic(
    query: string,
    options?: Omit<HostedSearchOptions, 'provider'>
  ): Promise<HostedSearchResult> {
    return this.searchWeb(query, { ...options, provider: 'anthropic' })
  }

  /**
   * Returns verified page content or a clearly marked summary.
   */
  async fetchUrl(url: string, options?: HostedFetchOptions): Promise<HostedFetchResult> {
    return this.runWebRequest('fetch', url, options)
  }

  /**
   * Forward incremental search evidence so the worker's idle deadline reflects
   * real activity. Only a terminal event can complete a tool invocation.
   */
  private async runWebRequest<T>(
    operation: 'search' | 'fetch',
    input: string,
    options?: HostedSearchOptions | HostedFetchOptions
  ): Promise<T> {
    const context = this.executionContext
    const service = context?.leonService
    if (!service) {
      throw new Error('Hosted web tools require a Leon server connection.')
    }

    const response = await fetch(`${service.baseURL}/inference/hosted-web`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-leon-profile-token': service.token
      },
      body: JSON.stringify({
        operation, input, options,
        ...(context.conversationSessionId ? { session_id: context.conversationSessionId } : {})
      }),
      signal: context.signal ?? AbortSignal.timeout(WEB_TIMEOUT_MS)
    })
    if (!response.ok || !response.body) {
      const error = await response.json().catch(() => null) as { message?: string } | null

      throw new Error(error?.message || `Hosted web request failed with HTTP ${response.status}.`)
    }

    const events = createInterface({ input: Readable.from(response.body) })
    for await (const line of events) {
      const event = JSON.parse(line) as {
        result?: T
        output?: string
        progress?: string
        error?: string
      }

      if (event.error) {
        throw new Error(event.error)
      }
      if (event.output) {
        this.emitOutput(event.output)
      }
      if (event.progress) {
        this.emitProgress(event.progress)
      }
      if (event.result) {
        return event.result
      }
    }

    throw new Error('The hosted web request ended without a result.')
  }
}
