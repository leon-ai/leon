import { isDeepStrictEqual } from 'node:util'
import type { ClientRequest, IncomingMessage } from 'node:http'

import { APICallError } from '@ai-sdk/provider'
import WebSocket, { type RawData } from 'ws'

import {
  MAX_PROVIDER_ERROR_BODY_BYTES,
  RETRY_AFTER_HEADER,
  RETRY_AFTER_MS_HEADER,
  SHOULD_RETRY_HEADER
} from '../../llm-provider/llm-provider-constants'
import type { CompletionParams } from '@/core/llm-manager/types'
import { ProviderConnectionErrorCode } from '@/core/llm-manager/types'

interface CompletedResponse {
  id: string
  input: unknown[]
  options: Record<string, unknown>
}

enum WebSocketPhase {
  Handshake = 'handshake',
  Upload = 'upload',
  Response = 'response'
}

export const UNSUPPORTED_WEBSOCKET_STATUSES = new Set([404, 405, 426, 501])

const EXPIRED_CONTINUATION_CODES = new Set([
  'previous_response_not_found',
  'previous_response_id_not_found'
])
// Retire idle connections before the provider's 60-minute lifetime expires.
const MAXIMUM_CONNECTION_AGE_MS = 55 * 60_000
const KEEP_ALIVE_INTERVAL_MS = 5_000
const CONNECTION_CHECK_INTERVAL_MS = 1_000
const CONNECTION_HANDSHAKE_TIMEOUT_MS = 10_000
const CONNECTION_IDLE_TIMEOUT_MS = 10_000
const UPLOAD_FRAGMENT_BYTES = 64 * 1_024
// Leave headroom below the authenticated route's observed 16 MiB boundary.
export const MAXIMUM_REQUEST_BYTES = 15 * 1_024 * 1_024
const CONNECTION_LIMIT_ERROR_CODE = 'websocket_connection_limit_reached'
const ERROR_STATUSES = new Map([
  ['server_is_overloaded', 503],
  ['service_unavailable_error', 503]
])
const TERMINAL_EVENTS = new Set([
  'response.completed',
  'response.failed',
  'response.incomplete',
  'error'
])

/**
 * Keeps one authenticated Responses connection and adapts its events to SSE.
 * Continuations reuse only an exact, successfully completed wire transcript.
 */
export class OpenAIResponsesWebSocket {
  private socket: WebSocket | undefined
  private connecting: Promise<WebSocket> | undefined
  private connectedAt = 0
  private previous: CompletedResponse | undefined
  public busy = false

  public constructor(
    private readonly url: string,
    private readonly headers: Record<string, string>
  ) {}

  /**
   * Cancels pending generation and discards connection-local continuation state.
   */
  public close(): void {
    this.previous = undefined
    this.connectedAt = 0
    this.connecting = undefined
    this.socket?.terminate()
    this.socket = undefined
  }

  /**
   * Starts the handshake without sending a Responses request.
   */
  public async preconnect(): Promise<void> {
    await this.connect()
  }

  /**
   * Opens the connection before dispatch so unsupported handshakes can fall back
   * without replaying an accepted generation or any visible model output.
   */
  public async fetch(
    body: Record<string, unknown>,
    signal?: AbortSignal,
    onStreamEvent?: CompletionParams['onStreamEvent']
  ): Promise<Response> {
    signal?.throwIfAborted()
    this.busy = true
    const abort = (): void => {
      this.close()
    }
    signal?.addEventListener('abort', abort, { once: true })

    let socket: WebSocket
    const handshakeStartedAt = Date.now()

    try {
      if (!this.isConnected()) {
        onStreamEvent?.({ type: 'connection-start', transport: 'websocket' })
      }
      socket = await this.connect()
      signal?.throwIfAborted()
    } catch (error) {
      signal?.removeEventListener('abort', abort)
      this.busy = false
      this.close()
      signal?.throwIfAborted()
      if (error instanceof Error) {
        Object.assign(error, {
          transportPhase: WebSocketPhase.Handshake,
          handshakeDurationMs: Date.now() - handshakeStartedAt
        })
      }

      throw error
    }

    const { input } = body
    const options = { ...body }
    delete options['input']
    delete options['stream']
    delete options['previous_response_id']
    const items = Array.isArray(input) ? input : []
    const previous = this.previous
    const canContinue = previous && Array.isArray(input) &&
      isDeepStrictEqual(options, previous.options) &&
      items.length >= previous.input.length &&
      isDeepStrictEqual(items.slice(0, previous.input.length), previous.input)
    const request = {
      ...options,
      type: 'response.create',
      input: canContinue ? items.slice(previous.input.length) : input,
      ...(canContinue ? { previous_response_id: previous.id } : {})
    }
    this.previous = undefined

    const encoder = new TextEncoder()
    const outputItems = new Map<number, unknown>()
    const responseStream = new ReadableStream<Uint8Array>({
      start: (controller): void => {
        let finished = false
        let hasOutput = false
        let retriedContinuation = false
        let retriedConnection = false
        const pendingPings = new Set<string>()
        let pingCount = 0
        let pongCount = 0
        let lastPingAt: number | undefined
        let lastPongAt: number | undefined
        let lastPongRttMs: number | undefined
        let requestBytes = 0
        let uploadStartedAt: number | undefined
        let uploadDurationMs: number | undefined
        let lastTransportProgressAt = Date.now()
        let nextPingAt = lastTransportProgressAt + KEEP_ALIVE_INTERVAL_MS

        // Publish heartbeat evidence independently of provider output so local
        // watchdog failures retain socket health without extending generation.
        const reportHeartbeat = (): void => {
          onStreamEvent?.({
            type: 'transport-heartbeat', transport: 'websocket',
            heartbeat: { pingCount, pongCount, lastPingAt, lastPongAt, lastPongRttMs }
          })
        }

        // Socket health is independent of model progress. Successful upload
        // fragments, provider events and matched pongs keep slow work alive.
        const keepAliveTimer = setInterval(() => {
          if (socket.readyState === WebSocket.CLOSING || socket.readyState === WebSocket.CLOSED) {
            fail(Object.assign(
              new Error('The provider socket is closing before terminal completion.'),
              { code: ProviderConnectionErrorCode.Closing }
            ))
            return
          }
          if (socket.readyState === WebSocket.OPEN) {
            const now = Date.now()

            if (now - lastTransportProgressAt >= CONNECTION_IDLE_TIMEOUT_MS) {
              fail(Object.assign(
                new Error('The provider connection stopped responding.'),
                { code: ProviderConnectionErrorCode.Unresponsive }
              ))
              return
            }

            // Expire unmatched pings even when model output keeps flowing.
            for (const payload of pendingPings) {
              if (now - Number(payload) >= CONNECTION_IDLE_TIMEOUT_MS) {
                pendingPings.delete(payload)
              }
            }
            if (now < nextPingAt) {
              return
            }

            nextPingAt = now + KEEP_ALIVE_INTERVAL_MS
            lastPingAt = now
            pingCount += 1
            const payload = String(lastPingAt)
            pendingPings.add(payload)
            reportHeartbeat()
            socket.ping(payload, undefined, (error) => {
              if (error) {
                fail(error)
              }
            })
          }
        }, CONNECTION_CHECK_INTERVAL_MS)
        keepAliveTimer.unref()

        const cleanup = (): void => {
          finished = true
          clearInterval(keepAliveTimer)
          socket.off('message', onMessage)
          socket.off('error', onError)
          socket.off('close', onClose)
          socket.off('pong', onPong)
          signal?.removeEventListener('abort', onAbort)
          signal?.removeEventListener('abort', abort)
          this.busy = false
        }
        const fail = (error: unknown): void => {
          if (finished) {
            return
          }

          // Attach only request-local protocol diagnostics. Owner cancellation
          // keeps its original reason, and heartbeats never renew model progress.
          if (error instanceof Error && !signal?.aborted) {
            const now = Date.now()

            Object.assign(error, {
              transportPhase: hasOutput || uploadDurationMs !== undefined
                ? WebSocketPhase.Response
                : WebSocketPhase.Upload,
              requestBytes,
              maximumRequestBytes: MAXIMUM_REQUEST_BYTES,
              uploadDurationMs,
              uploadElapsedMs: uploadStartedAt === undefined || uploadDurationMs !== undefined
                ? undefined
                : now - uploadStartedAt,
              pingCount,
              pongCount,
              lastPingAgeMs: lastPingAt === undefined ? undefined : now - lastPingAt,
              lastPongAgeMs: lastPongAt === undefined ? undefined : now - lastPongAt,
              lastPongRttMs
            })
          }

          cleanup()
          this.close()
          controller.error(error)
        }
        const onError = (error: Error): void => {
          fail(error)
        }
        const onClose = (closeCode: number, reason: Buffer): void => {
          fail(Object.assign(
            new Error('The provider socket closed before terminal completion.'),
            { code: ProviderConnectionErrorCode.AbnormalClosure, closeCode, closeReason: reason.toString() }
          ))
        }
        const onAbort = (): void => {
          fail(signal?.reason)
        }
        const onPong = (data: Buffer): void => {
          const payload = data.toString()

          // Ignore unsolicited pongs and echoes from a preceding request.
          if (!pendingPings.delete(payload)) {
            return
          }

          const now = Date.now()

          pongCount += 1
          lastTransportProgressAt = now
          lastPongAt = now
          lastPongRttMs = now - Number(payload)
          reportHeartbeat()
        }
        const send = (request: Record<string, unknown>): void => {
          const serialized = JSON.stringify(request)
          requestBytes = Buffer.byteLength(serialized)
          uploadStartedAt = undefined
          uploadDurationMs = undefined
          onStreamEvent?.({
            type: 'request-upload-start', transport: 'websocket', requestBytes
          })

          // Measure the actual continuation or replay, including data URLs and
          // schemas. Token budgets cannot detect oversized WebSocket messages.
          if (requestBytes > MAXIMUM_REQUEST_BYTES) {
            fail(Object.assign(new Error(
              `OpenAI WebSocket request is ${requestBytes} bytes; the request budget is ${MAXIMUM_REQUEST_BYTES} bytes. Reinspect images with compact previews or use a smaller inspection batch.`
            ), { statusCode: 413 }))
            return
          }

          uploadStartedAt = Date.now()
          lastTransportProgressAt = uploadStartedAt
          const bytes = Buffer.from(serialized)
          let offset = 0

          // Bounded fragments let heartbeat frames pass between upload writes
          // and distinguish a progressing upload from an unresponsive socket.
          const sendFragment = (): void => {
            if (finished) {
              return
            }

            const end = Math.min(offset + UPLOAD_FRAGMENT_BYTES, bytes.length)

            socket.send(bytes.subarray(offset, end), {
              binary: false,
              fin: end === bytes.length
            }, (error) => {
              if (finished) {
                return
              }
              if (error) {
                fail(error)
                return
              }

              lastTransportProgressAt = Date.now()
              offset = end
              if (offset < bytes.length) {
                sendFragment()
                return
              }

              uploadDurationMs = lastTransportProgressAt - uploadStartedAt!
              onStreamEvent?.({
                type: 'request-uploaded', transport: 'websocket', requestBytes, uploadDurationMs
              })
            })
          }

          sendFragment()
        }
        const listen = (): void => {
          socket.on('message', onMessage)
          socket.on('error', onError)
          socket.on('close', onClose)
          socket.on('pong', onPong)
        }
        const onMessage = async (data: RawData): Promise<void> => {
          try {
            lastTransportProgressAt = Date.now()
            const text = data.toString()
            const event = JSON.parse(text) as Record<string, unknown>
            const error = event['error'] as Record<string, unknown> | undefined
            const code = error?.['code'] ?? event['code']

            // An explicit rejection before any response events is safe to
            // replay. New sockets cannot use connection-local response IDs.
            if (event['type'] === 'error' && !hasOutput &&
              !retriedConnection && code === CONNECTION_LIMIT_ERROR_CODE) {
              retriedConnection = true
              socket.off('message', onMessage)
              socket.off('error', onError)
              socket.off('close', onClose)
              socket.off('pong', onPong)
              this.close()
              socket = await this.connect()
              signal?.throwIfAborted()

              if (finished) {
                return
              }

              listen()
              send({ ...options, type: 'response.create', input })
              return
            }

            // A server can expire its connection-local response cache. Retry
            // only a rejected continuation, before any generation was emitted.
            if (event['type'] === 'error' && canContinue && !hasOutput &&
              !retriedContinuation &&
              EXPIRED_CONTINUATION_CODES.has(String(code))) {
              retriedContinuation = true
              send({ ...options, type: 'response.create', input })
              return
            }

            // WebSocket errors have a different envelope from SSE errors.
            // Preserve their meaning before the SDK validates response chunks.
            if (event['type'] === 'error') {
              const message = error?.['message'] ?? event['message'] ??
                'The provider WebSocket request failed.'
              // Availability events can omit HTTP status; preserve their retry
              // semantics when the SDK wraps a failed stream as a 200 response.
              const statusCode = event['status'] ??
                ERROR_STATUSES.get(String(code)) ??
                ERROR_STATUSES.get(String(error?.['type']))

              fail(Object.assign(
                new Error(String(message)),
                { code, statusCode, error: error ?? event['message'] }
              ))
              return
            }

            hasOutput = true

            if (event['type'] === 'response.output_item.done' &&
              typeof event['output_index'] === 'number') {
              outputItems.set(event['output_index'], event['item'])
            }

            controller.enqueue(encoder.encode(`data: ${text}\n\n`))
            if (!TERMINAL_EVENTS.has(String(event['type']))) {
              return
            }

            if (event['type'] === 'response.completed') {
              const response = event['response'] as Record<string, unknown> | undefined
              const output = Array.isArray(response?.['output']) && response['output'].length
                ? response['output']
                : [...outputItems].sort(([left], [right]) => left - right)
                    .map(([, item]) => item)

              // Compaction changes the canonical history; resume it with a full
              // request rather than extending a different server-side window.
              if (typeof response?.['id'] === 'string' && Array.isArray(input) &&
                !output.some((item) => item?.type === 'compaction')) {
                this.previous = {
                  id: response['id'],
                  input: [...items, ...output],
                  options
                }
              }
            }

            cleanup()
            if (event['type'] !== 'response.completed') {
              this.close()
            }
            controller.close()
          } catch (error) {
            fail(error)
          }
        }

        listen()
        signal?.addEventListener('abort', onAbort, { once: true })

        try {
          signal?.throwIfAborted()
          send(request)
        } catch (error) {
          fail(error)
        }
      },
      cancel: (): void => {
        signal?.removeEventListener('abort', abort)
        this.close()
      }
    })

    return new Response(responseStream, {
      headers: { 'content-type': 'text/event-stream' }
    })
  }

  private isConnected(): boolean {
    return this.socket?.readyState === WebSocket.OPEN &&
      Date.now() - this.connectedAt < MAXIMUM_CONNECTION_AGE_MS
  }

  private async connect(): Promise<WebSocket> {
    if (this.isConnected()) {
      return this.socket!
    }

    if (this.connecting) {
      return this.connecting
    }

    const connecting = this.openConnection()
    this.connecting = connecting

    try {
      return await connecting
    } finally {
      if (this.connecting === connecting) {
        this.connecting = undefined
      }
    }
  }

  private openConnection(): Promise<WebSocket> {
    this.close()
    const socket = new WebSocket(this.url, {
      headers: this.headers,
      followRedirects: false
    })
    this.socket = socket
    // Keep an error listener while idle, when no response stream owns events.
    socket.on('error', (): void => {
      if (this.socket === socket) {
        this.previous = undefined
      }
    })
    socket.once('close', (): void => {
      if (this.socket === socket) {
        this.socket = undefined
        this.previous = undefined
      }
    })

    return new Promise((resolve, reject) => {
      let rejection: APICallError | undefined

      // Bound the whole dial, including TCP/TLS setup before an HTTP response.
      const handshakeTimeout = setTimeout(() => {
        onError(Object.assign(
          new Error('The provider WebSocket handshake stopped responding.'),
          { code: ProviderConnectionErrorCode.Unresponsive }
        ))
        socket.terminate()
      }, CONNECTION_HANDSHAKE_TIMEOUT_MS)
      const cleanup = (): void => {
        clearTimeout(handshakeTimeout)
        socket.off('open', onOpen)
        socket.off('error', onError)
        socket.off('close', onClose)
        socket.off('unexpected-response', onResponse)
      }
      const onOpen = (): void => {
        cleanup()
        this.connectedAt = Date.now()
        resolve(socket)
      }
      const onError = (error: Error): void => {
        cleanup()
        reject(rejection ?? error)
      }
      const onClose = (closeCode: number, reason: Buffer): void => {
        onError(Object.assign(
          new Error('The provider socket closed during connection.'),
          { closeCode, closeReason: reason.toString() }
        ))
      }
      const onResponse = async (_request: ClientRequest, response: IncomingMessage): Promise<void> => {
        const statusCode = response.statusCode!
        // Keep retry guidance even if the rejection body is incomplete.
        const responseHeaders: Record<string, string> = {}

        for (const name of ['content-type', RETRY_AFTER_HEADER, RETRY_AFTER_MS_HEADER, SHOULD_RETRY_HEADER]) {
          const value = response.headers[name]

          if (typeof value === 'string') {
            responseHeaders[name] = value
          }
        }

        const errorOptions = {
          responseHeaders,
          url: this.url,
          message: response.statusMessage ?? '',
          statusCode,
          requestBodyValues: undefined
        }

        // Headers establish the rejection even if reading the body times out.
        rejection = new APICallError(errorOptions)
        try {
          if (UNSUPPORTED_WEBSOCKET_STATUSES.has(statusCode)) {
            return
          }

          const chunks: Buffer[] = []
          let length = 0

          for await (const chunk of response) {
            length += chunk.length
            if (length > MAX_PROVIDER_ERROR_BODY_BYTES) {
              return
            }
            chunks.push(chunk)
          }

          rejection = new APICallError({
            ...errorOptions,
            responseBody: Buffer.concat(chunks).toString('utf8')
          })
        } catch {
          // The HTTP status is still authoritative for an incomplete body.
        } finally {
          onError(rejection)
          socket.terminate()
        }
      }
      socket.once('open', onOpen)
      socket.once('error', onError)
      socket.once('close', onClose)
      socket.once('unexpected-response', onResponse)
    })
  }
}
