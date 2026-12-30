import { createHash } from 'node:crypto'

import { replayCompactionWindows } from '../../provider-compaction'
import type { OpenAIToolCall, ProviderCompactionContext, CompletionParams, PromptCacheObservation  } from '../../types'

import { getActiveProfileName } from '@/core/profile-runtime/profile-context'
import { getActiveConversationSessionId } from '@/core/session-manager/session-context'
import {
  MAXIMUM_REQUEST_BYTES,
  OpenAIResponsesWebSocket,
  UNSUPPORTED_WEBSOCKET_STATUSES
} from './openai-responses-websocket'
import { CONFIG_MANAGER } from '@/config'
import { getLLMModelCatalogEntry } from '@/core/llm-manager/llm-model-catalog'
import { AGENT_PROMPT_CACHE_KEY } from '@/core/llm-manager/llm-duties/react-llm-duty/agent-constants'
import { requestChatGPTAccount } from '../../llm-accounts/chatgpt-account-request'
import { AgentPromptPhase } from '../../inference-contract'
import { ProviderPromptCache } from '../prompt-cache'
import { getActiveInferencePurpose, readProviderUsage } from '@/core/llm-manager/llm-usage/usage-context'
import { InferencePurpose, LLMProviders } from '@/core/llm-manager/types'
import { LogHelper } from '@/helpers/log-helper'

const CHATGPT_UNSUPPORTED_FIELDS = [
  'background',
  'conversation',
  'max_output_tokens',
  'max_tool_calls',
  'metadata',
  'moderation',
  'multi_agent',
  'prompt',
  'prompt_cache_retention',
  'safety_identifier',
  'temperature',
  'top_logprobs',
  'top_p',
  'truncation',
  'user',
  'previous_response_id'
]
const MAXIMUM_WEBSOCKET_SESSIONS = 32
const DRAFT_CONNECTION_TTL_MS = 30_000
const CONNECTION_IDENTITY_HEADERS = [
  'authorization', 'chatgpt-account-id', 'originator', 'session_id'
]

interface ResponsesConnection {
  signature: string
  socket: OpenAIResponsesWebSocket
  http: boolean
}

interface DraftConnection {
  sessionId: string
  url: string
  signature: string
  socket: OpenAIResponsesWebSocket
  expiry: ReturnType<typeof setTimeout>
}

interface TransportResponse {
  response: Response
  transport: 'http' | 'websocket'
  socket?: OpenAIResponsesWebSocket
}

const OPENAI_TERMINAL_EVENTS = new Set([
  'response.completed',
  'response.failed',
  'response.incomplete',
  'error'
])
const SSE_EVENT_BOUNDARY = /\r\n\r\n|\n\n|\r\r/
const SSE_LINE_BOUNDARY = /\r\n|\r|\n/

/**
 * Shares authenticated Responses transport between inference and auxiliary requests.
 */
export class OpenAIResponsesTransport {
  private static readonly draftConnections = new Map<string, DraftConnection>()
  private readonly connections = new Map<string, ResponsesConnection>()
  public transport: 'http' | 'websocket' = 'websocket'
  private readonly promptCache = new ProviderPromptCache()

  constructor(
    private readonly baseURL: string,
    private readonly accountId?: string,
    private readonly onDispatch?: (endpoint: string) => void
  ) {
  }

  /**
   * Keeps one short-lived handshake per profile for an unsent Responses turn.
   * The foreground request owns token refresh and provider error handling.
   */
  public static async preconnect(baseURL: string, sessionId: string, headers: Record<string, string>): Promise<void> {
    const profile = getActiveProfileName()
    const url = this.toWebSocketURL(baseURL)
    const signature = this.connectionSignature(headers)
    let draft = this.draftConnections.get(profile)
    if (draft?.sessionId === sessionId && draft.url === url && draft.signature === signature) {
      draft.expiry.refresh()
    } else {
      const evicted = draft ? profile : this.draftConnections.size >= MAXIMUM_WEBSOCKET_SESSIONS
        ? this.draftConnections.keys().next().value
        : undefined
      if (evicted !== undefined) {
        this.takeDraftConnection(evicted)?.socket.close()
      }

      const socket = new OpenAIResponsesWebSocket(url, headers)
      const expiry = setTimeout(() => this.discardDraftConnection(profile, socket), DRAFT_CONNECTION_TTL_MS).unref()
      draft = { sessionId, url, signature, socket, expiry }
      this.draftConnections.set(profile, draft)
    }

    try {
      await draft.socket.preconnect()
    } catch {
      this.discardDraftConnection(profile, draft.socket)
    }
  }

  private static discardDraftConnection(profile: string, socket: OpenAIResponsesWebSocket): void {
    if (this.draftConnections.get(profile)?.socket === socket) {
      this.takeDraftConnection(profile)?.socket.close()
    }
  }

  private static takeDraftConnection(profile: string): DraftConnection | undefined {
    const draft = this.draftConnections.get(profile)
    if (draft) {
      clearTimeout(draft.expiry)
      this.draftConnections.delete(profile)
    }

    return draft
  }

  private static connectionSignature(headers: Record<string, string>): string {
    // Per-request trace and cache hints must not rotate an authenticated socket.
    return createHash('sha256').update(JSON.stringify(
      CONNECTION_IDENTITY_HEADERS.map((name) => headers[name])
    )).digest('hex')
  }

  private static canClaimDraft(phase: string | undefined): boolean {
    return phase === AgentPromptPhase.Acting || phase === AgentPromptPhase.Lookup
  }

  /**
   * Restore the original Responses transcript after SDK serialization.
   */
  public createFetch(
    contexts: ProviderCompactionContext[],
    toolCalls: OpenAIToolCall[],
    onStreamEvent?: CompletionParams['onStreamEvent'],
    responseTransport?: CompletionParams['responseTransport'],
    cachePhase?: string
  ): typeof globalThis.fetch {
    const originalCalls = new Map<string, OpenAIToolCall>()

    for (const call of toolCalls) {
      try {
        JSON.parse(call.function.arguments)
        originalCalls.set(call.id, call)
      } catch {
        // Invalid arguments keep the SDK's structured recovery representation.
      }
    }

    return async (input, init) => {
      if (contexts.length > 0 || originalCalls.size > 0) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        const items = body['input'] as Record<string, unknown>[]

        // SDK object conversion changes whitespace in accepted arguments.
        // Replay the canonical transcript's bytes, including any host redaction.
        body['input'] = replayCompactionWindows(items.map((item) => {
          const call = originalCalls.get(String(item['call_id']))

          return item['type'] === 'function_call' && call &&
            call.function.name === item['name']
            ? { ...item, arguments: call.function.arguments }
            : item
        }), contexts)
        init = { ...init, body: JSON.stringify(body) }
      }

      return this.fetch(
        input, init, onStreamEvent, responseTransport, cachePhase
      )
    }
  }

  /**
   * Uses the bound account without falling back to another profile credential.
   */
  public async fetch(
    input: Parameters<typeof globalThis.fetch>[0],
    init?: RequestInit,
    onStreamEvent?: CompletionParams['onStreamEvent'],
    responseTransport?: CompletionParams['responseTransport'],
    cachePhase?: string
  ): Promise<Response> {
    let observation: PromptCacheObservation | undefined
    const observe: CompletionParams['onStreamEvent'] = (event) => {
      observation = event.promptCache ?? observation
      onStreamEvent?.(event)
    }
    const result = await (this.accountId
      ? this.fetchChatGPT(input, init, observe, responseTransport, cachePhase)
      : this.fetchOpenAI(input, init, observe, responseTransport, cachePhase))

    const { response, transport, socket } = result
    this.transport = transport
    onStreamEvent?.({
      type: 'response-headers',
      transport,
      ...(response.headers.get('x-request-id')
        ? { requestId: response.headers.get('x-request-id')! }
        : {})
    })

    return this.finishResponseStream(response, transport, socket, onStreamEvent, observation)
  }

  /**
   * Retires in-flight or stale connections before they can be reused.
   */
  public close(): void {
    for (const connection of this.connections.values()) {
      connection.socket.close()
    }

    this.connections.clear()
  }

  /**
   * Applies subscription request requirements and refreshes rejected authorization.
   */
  private async fetchChatGPT(
    input: Parameters<typeof globalThis.fetch>[0],
    init?: RequestInit,
    onStreamEvent?: CompletionParams['onStreamEvent'],
    responseTransport?: CompletionParams['responseTransport'],
    cachePhase?: string
  ): Promise<TransportResponse> {
    const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>
    for (const field of CHATGPT_UNSUPPORTED_FIELDS) {
      delete body[field]
    }

    body['stream'] = true
    body['store'] = false
    body['include'] = [...new Set([
      ...(Array.isArray(body['include']) ? body['include'] : []),
      'reasoning.encrypted_content'
    ])]
    // Codex receives system instructions as developer messages.
    const items = Array.isArray(body['input'])
      ? body['input'] as Record<string, unknown>[]
      : typeof body['input'] === 'string'
        ? [{ role: 'user', content: body['input'] }]
        : []
    body['input'] = items.map((item) => {
      if (item['role'] === 'system') {
        return { ...item, role: 'developer' }
      }

      return item
    })
    body['instructions'] ??= ''
    const { sessionId, observation } = this.promptCache.prepare(
      body,
      String(this.accountId),
      {
        phase: cachePhase,
        // Reuse the profile's agent instructions without sharing conversation IDs.
        shareAcrossSessions: body['prompt_cache_key'] === AGENT_PROMPT_CACHE_KEY
      }
    )

    let result: TransportResponse | undefined
    await requestChatGPTAccount(String(this.accountId), async (accountHeaders) => {
      const headers = new Headers(init?.headers)
      for (const [name, value] of Object.entries(accountHeaders)) {
        headers.set(name, value)
      }
      if (sessionId) {
        headers.set('session_id', sessionId)
      }
      if (observation) {
        headers.set('x-client-request-id', observation.key)
        onStreamEvent?.({ type: 'prompt-cache', promptCache: observation })
      }

      result = await this.fetchAuthenticated(input, {
        ...init,
        headers,
        body: JSON.stringify(body),
        redirect: 'error'
      }, onStreamEvent, responseTransport, OpenAIResponsesTransport.canClaimDraft(cachePhase))

      return result.response
    })

    return result!
  }

  /**
   * Applies API-key cache hints before selecting the authenticated transport.
   */
  private async fetchOpenAI(
    input: Parameters<typeof globalThis.fetch>[0],
    init?: RequestInit,
    onStreamEvent?: CompletionParams['onStreamEvent'],
    responseTransport?: CompletionParams['responseTransport'],
    cachePhase?: string
  ): Promise<TransportResponse> {
    init?.signal?.throwIfAborted()
    const authorization = new Headers(init?.headers).get('authorization') || ''
    const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>
    const shareAcrossSessions = this.prepareInstructionsCache(body)
    const { observation } = this.promptCache.prepare(
      body,
      JSON.stringify([this.baseURL, authorization]),
      { phase: cachePhase, shareAcrossSessions }
    )

    if (observation) {
      init = { ...init, body: JSON.stringify(body) }
      onStreamEvent?.({ type: 'prompt-cache', promptCache: observation })
    }
    return this.fetchAuthenticated(
      input, init, onStreamEvent, responseTransport, OpenAIResponsesTransport.canClaimDraft(cachePhase)
    )
  }

  /**
   * Keeps sockets private to a profile, conversation, authenticated binding and Pulse.
   * Automatic HTTP fallback precedes dispatch. An explicit HTTP recovery is a
   * separate caller-authorized request whose replay safety the caller owns.
   */
  private async fetchAuthenticated(
    input: Parameters<typeof globalThis.fetch>[0],
    init?: RequestInit,
    onStreamEvent?: CompletionParams['onStreamEvent'],
    responseTransport?: CompletionParams['responseTransport'],
    claimDraft = false
  ): Promise<TransportResponse> {
    init?.signal?.throwIfAborted()
    const headers = Object.fromEntries(new Headers(init?.headers).entries())
    const signature = OpenAIResponsesTransport.connectionSignature(headers)
    const profile = getActiveProfileName()
    const sessionId = getActiveConversationSessionId()
    const isPulse = getActiveInferencePurpose() === InferencePurpose.Pulse
    const scope = JSON.stringify([profile, sessionId, isPulse])
    const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>
    // Report the final wire value after SDK serialization and account filtering.
    const contextManagement = body['context_management']
    const compactThreshold: unknown = Array.isArray(contextManagement)
      ? contextManagement.find((entry) => entry?.['type'] === 'compaction')?.['compact_threshold']
      : undefined
    const nativeCompactionThresholdTokens = typeof compactThreshold === 'number'
      ? compactThreshold
      : null
    // Choose HTTP before dispatch for large inline attachments. Do not
    // replay a failed generation or disable the socket for later requests.
    const largeMedia = typeof init?.body === 'string' &&
      Buffer.byteLength(init.body) > MAXIMUM_REQUEST_BYTES &&
      Array.isArray(body['input']) && body['input'].some((item) =>
        item?.role === 'user' && Array.isArray(item.content) &&
        item.content.some((part: { type: string }) =>
          part.type === 'input_audio' || part.type === 'input_image' || part.type === 'input_file'
        )
      )

    const useWebSocket = !largeMedia && responseTransport !== 'http' && body['stream'] === true
    let connection = this.connections.get(scope)
    if (useWebSocket && connection && connection.signature !== signature && !connection.socket.busy) {
      connection.socket.close()
      this.connections.delete(scope)
      connection = undefined
    }

    const socketURL = OpenAIResponsesTransport.toWebSocketURL(this.baseURL)
    if (useWebSocket && !connection) {
      if (this.connections.size >= MAXIMUM_WEBSOCKET_SESSIONS) {
        const idle = [...this.connections].find(([, entry]) => !entry.socket.busy)
        if (idle) {
          idle[1].socket.close()
          this.connections.delete(idle[0])
        }
      }

      let socket: OpenAIResponsesWebSocket | undefined
      if (claimDraft && !isPulse) {
        const draft = OpenAIResponsesTransport.draftConnections.get(profile)
        if (draft?.sessionId === sessionId) {
          OpenAIResponsesTransport.takeDraftConnection(profile)
          if (draft.url === socketURL && draft.signature === signature) {
            socket = draft.socket
          } else {
            draft.socket.close()
          }
        }
      }

      connection = {
        signature,
        socket: socket ?? new OpenAIResponsesWebSocket(socketURL, headers),
        http: false
      }
      this.connections.set(scope, connection)
    }

    // Concurrent requests must not share one socket's event stream or lineage.
    if (useWebSocket && connection?.signature === signature && !connection.http && !connection.socket.busy) {
      try {
        this.onDispatch?.(socketURL)
        onStreamEvent?.({
          type: 'request-dispatched', transport: 'websocket', nativeCompactionThresholdTokens
        })
        const response = await connection.socket.fetch(body, init?.signal ?? undefined, onStreamEvent)
        init?.signal?.throwIfAborted()

        return { response, transport: 'websocket', socket: connection.socket }
      } catch (error) {
        connection.socket.close()
        init?.signal?.throwIfAborted()
        const status = (error as { statusCode?: number }).statusCode

        // A reset or generic rejection does not establish protocol incompatibility.
        // Preserve it for the normal retry policy so the next attempt opens a socket.
        if (status === undefined || !UNSUPPORTED_WEBSOCKET_STATUSES.has(status)) {
          throw error
        }

        LogHelper.debug(`OpenAI Responses HTTP fallback after unsupported WebSocket handshake (HTTP ${status})`)
        connection.http = true
      }
    }

    this.onDispatch?.(String(input))
    onStreamEvent?.({
      type: 'request-dispatched', transport: 'http', nativeCompactionThresholdTokens
    })
    const response = await globalThis.fetch(input, init)

    return { response, transport: 'http' }
  }

  /**
   * Gives only the stable agent instruction prefix extended coverage. Apply
   * wire options here so SDK validation cannot discard per-block lifetimes.
   */
  private prepareInstructionsCache(body: Record<string, unknown>): boolean {
    const model = body['model']

    if (body['prompt_cache_key'] !== AGENT_PROMPT_CACHE_KEY ||
      typeof model !== 'string' ||
      !getLLMModelCatalogEntry(LLMProviders.OpenAI, model)?.supportsPromptCacheOptions ||
      (CONFIG_MANAGER.getConfig().llm.model_settings[`openai/${model}`]
        ?.instructions_cache_ttl ?? '12h') !== '12h' ||
      !Array.isArray(body['input'])) {
      return false
    }

    const instructions = body['input'][0] as Record<string, unknown> | undefined

    if (!instructions ||
      (instructions['role'] !== 'developer' && instructions['role'] !== 'system')) {
      return false
    }

    const content = typeof instructions['content'] === 'string'
      ? [{ type: 'input_text', text: instructions['content'] }]
      : instructions['content']

    if (!Array.isArray(content)) {
      return false
    }

    const index = content.findLastIndex((part) => part?.type === 'input_text')

    if (index < 0) {
      return false
    }

    // All later messages keep the short lifetime, including fresh host state.
    instructions['content'] = content.map((part, partIndex) => partIndex === index
      ? { ...part, prompt_cache_breakpoint: { mode: 'explicit', ttl: '12h' } }
      : part)
    body['prompt_cache_options'] = { mode: 'implicit', ttl: '30m' }
    delete body['prompt_cache_retention']

    return true
  }

  /**
   * Let the SDK flush terminal usage without waiting for a remote connection to close.
   */
  private finishResponseStream(
    response: Response,
    transport: 'http' | 'websocket',
    socket: OpenAIResponsesWebSocket | undefined,
    onStreamEvent?: CompletionParams['onStreamEvent'],
    observation?: PromptCacheObservation
  ): Response {
    if (!response.body) {
      return response
    }

    // Native Responses requests use SSE even when a subscription omits its header.
    const headers = new Headers(response.headers)

    if (response.ok && !headers.has('content-type')) {
      headers.set('content-type', 'text/event-stream')
    }
    if (!headers.get('content-type')?.includes('text/event-stream')) {
      return response
    }

    let pending = ''
    const body = response.body
      // Observe bytes before framing or SDK lookahead can delay parsed events.
      .pipeThrough(new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
        transform: (chunk, controller): void => {
          if (chunk.byteLength > 0) {
            onStreamEvent?.({
              type: 'transport-activity',
              transport
            })
          }

          controller.enqueue(chunk)
        }
      }))
      .pipeThrough(new TextDecoderStream())
      .pipeThrough(new TransformStream<string, string>({
        transform: (chunk, controller): void => {
          pending += chunk
          let boundary = SSE_EVENT_BOUNDARY.exec(pending)

          while (boundary) {
            const end = boundary.index + boundary[0].length
            const frame = pending.slice(0, end)
            pending = pending.slice(end)
            controller.enqueue(frame)

            const data = frame.split(SSE_LINE_BOUNDARY)
              .filter((line) => line.startsWith('data:'))
              .map((line) => line.slice('data:'.length).trimStart())
              .join('\n')
            let event: Record<string, unknown> | undefined

            try {
              event = JSON.parse(data) as Record<string, unknown>
            } catch {
              // Leave protocol validation and provider errors to the SDK.
            }

            // Observe protocol progress before SDK early-error lookahead can
            // buffer it. Only metadata crosses this diagnostic boundary.
            if (event && typeof event['type'] === 'string') {
              const result = event['response'] as Record<string, unknown> | undefined
              const item = event['item'] as Record<string, unknown> | undefined

              // Observe compaction before SDK lookahead can buffer its entire interval.
              if (event['type'] === 'response.compaction.compacting' ||
                (item?.['type'] === 'compaction' && event['type'] === 'response.output_item.added')) {
                onStreamEvent?.({ type: 'compaction-start', transport })
              } else if (item?.['type'] === 'compaction' && event['type'] === 'response.output_item.done') {
                onStreamEvent?.({ type: 'compaction-end', transport })
              }

              onStreamEvent?.({
                type: 'provider-event',
                providerEventType: event['type'],
                ...(event['type'] === 'response.in_progress' ? { requestAccepted: true } : {}),
                ...(event['type'] === 'response.completed' ? { providerCompleted: true } : {}),
                transport,
                ...(typeof result?.['id'] === 'string'
                  ? { responseId: result['id'] }
                  : {})
              })
            }

            if (event && OPENAI_TERMINAL_EVENTS.has(String(event['type']))) {
              if (observation && event['type'] === 'response.completed') {
                const result = event['response'] as Record<string, unknown> | undefined
                const usage = readProviderUsage(result?.['usage'])

                onStreamEvent?.({
                  type: 'prompt-cache',
                  promptCache: {
                    ...observation,
                    ...(usage.inputTokens !== undefined
                      ? { inputTokens: usage.inputTokens }
                      : {}),
                    ...(usage.cachedInputTokens !== undefined
                      ? { cachedInputTokens: usage.cachedInputTokens }
                      : {})
                  }
                })
              }
              if (event['type'] !== 'response.completed') {
                socket?.close()
              }

              controller.terminate()
              return
            }

            boundary = SSE_EVENT_BOUNDARY.exec(pending)
          }
        },
        flush(): void {
          // EOF without a terminal event must not turn a partial draft into success.
          throw new Error('The provider stream ended before terminal completion.')
        }
      }))
      .pipeThrough(new TextEncoderStream())

    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers
    })
  }

  private static toWebSocketURL(baseURL: string): string {
    const url = new URL(baseURL)
    const normalizedBasePath = url.pathname.endsWith('/')
      ? url.pathname
      : `${url.pathname}/`

    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    url.pathname = new URL('responses', `http://localhost${normalizedBasePath}`)
      .pathname
    url.search = ''
    url.hash = ''

    return url.toString()
  }
}
