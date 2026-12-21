import type {
  CompletionStreamEvent,
  ProviderActivitySnapshot,
  ProviderEventTiming
} from '@/core/llm-manager/types'
import { ProviderConnectionErrorCode, ProviderRetryReason } from '@/core/llm-manager/types'
import { getLLMProviderAccountConfig } from '@/core/llm-manager/llm-provider-account-configs'

const CONNECTION_ERROR_CODES = new Set([
  ...Object.values(ProviderConnectionErrorCode),
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ERR_NETWORK'
])

const MAX_METADATA_CHARS = 256
const MAX_RECENT_EVENTS = 8
const CONTROL_EVENTS = new Set([
  'request-dispatched', 'connection-start', 'request-upload-start', 'request-uploaded',
  'response-headers', 'transport-activity', 'transport-heartbeat', 'stream-open', 'stream-start',
  'prompt-cache'
])

/**
 * Tracks request-local progress across provider adapters without retaining
 * prompts, generated content, credentials or heartbeat payloads.
 */
export class ProviderRequestActivity {
  private readonly state: Omit<ProviderActivitySnapshot, 'elapsedMs'> = {
    providerEventCount: 0,
    providerCompleted: false
  }

  private readonly recentProviderEvents: ProviderEventTiming[] = []
  private readonly recentStreamEvents: ProviderEventTiming[] = []
  private heartbeat: CompletionStreamEvent['heartbeat']
  private compactionStartedAt: number | undefined

  public constructor(private readonly startedAt = Date.now()) {}

  /**
   * Transport writes and heartbeats never establish provider acceptance.
   */
  public observe(event: CompletionStreamEvent): void {
    const now = Date.now() - this.startedAt
    if (event.type === 'compaction-start' && this.compactionStartedAt === undefined) {
      // A provider can announce the same interval through multiple protocol events.
      this.compactionStartedAt = now
      this.state.firstCompactionMs ??= now
      this.state.compactionCount = (this.state.compactionCount ?? 0) + 1
    } else if ((event.type === 'compaction-end' || event.providerCompleted ||
        event.type === 'finish') && this.compactionStartedAt !== undefined) {
      this.state.compactionDurationMs = (this.state.compactionDurationMs ?? 0) +
        Math.max(0, now - this.compactionStartedAt)
      this.compactionStartedAt = undefined
    }

    if (event.heartbeat) {
      this.heartbeat = { ...event.heartbeat }
    }
    this.state.transport = event.transport ?? this.state.transport
    this.state.requestId = event.requestId?.slice(0, MAX_METADATA_CHARS) ?? this.state.requestId
    this.state.responseId = event.responseId?.slice(0, MAX_METADATA_CHARS) ?? this.state.responseId
    this.state.requestBytes = event.requestBytes ?? this.state.requestBytes
    this.state.uploadDurationMs = event.uploadDurationMs ?? this.state.uploadDurationMs
    if (event.nativeCompactionThresholdTokens !== undefined) {
      this.state.nativeCompactionThresholdTokens = event.nativeCompactionThresholdTokens
    }
    if (event.requestAccepted) {
      this.state.requestAcceptedMs ??= now
    }
    if (event.providerCompleted || event.type === 'finish') {
      this.state.providerCompleted = true
    }
    if (event.type === 'text-start') {
      this.state.outputPreliminary = event.preliminary === true
    }
    if (CONTROL_EVENTS.has(event.type) ||
      (event.type === 'response-metadata' && !event.responseId)) {
      return
    }

    this.state.firstProviderEventMs ??= now
    this.state.lastProviderEventMs = now
    const eventType = (event.providerEventType ?? event.type).slice(0, MAX_METADATA_CHARS)
    this.state.lastProviderEvent = eventType
    this.state.providerEventCount += 1

    if (event.type === 'provider-event' && !event.providerEventType) {
      return
    }

    const recentEvents = event.type === 'provider-event'
      ? this.recentProviderEvents
      : this.recentStreamEvents
    const timing = { type: eventType, elapsedMs: now }
    // Let consecutive deltas share one entry so they leave room for transitions.
    if (recentEvents.at(-1)?.type === eventType) {
      recentEvents[recentEvents.length - 1] = timing
    } else {
      recentEvents.push(timing)
      if (recentEvents.length > MAX_RECENT_EVENTS) {
        recentEvents.shift()
      }
    }
  }

  /**
   * Actual model output proves acceptance even without protocol metadata.
   */
  public generationStarted(): void {
    this.state.requestAcceptedMs ??= Date.now() - this.startedAt
  }

  /**
   * Partial output must not be silently replayed after a stalled stream.
   */
  public outputStarted(): void {
    this.state.firstOutputMs ??= Date.now() - this.startedAt
  }

  /**
   * Produces bounded metadata for logs, errors and agent continuation evidence.
   */
  public snapshot(includeRecentEvents = false): ProviderActivitySnapshot {
    const elapsedMs = Date.now() - this.startedAt

    return {
      ...this.state,
      ...(includeRecentEvents ? {
        recentProviderEvents: [...this.recentProviderEvents],
        recentStreamEvents: [...this.recentStreamEvents]
      } : {}),
      ...(this.compactionStartedAt === undefined ? {} : {
        // Failed requests retain the measured portion of unfinished compaction.
        compactionDurationMs: (this.state.compactionDurationMs ?? 0) +
          Math.max(0, elapsedMs - this.compactionStartedAt)
      }),
      ...(this.heartbeat ? {
        pingCount: this.heartbeat.pingCount,
        pongCount: this.heartbeat.pongCount,
        lastPingAgeMs: this.heartbeat.lastPingAt === undefined
          ? undefined
          : Date.now() - this.heartbeat.lastPingAt,
        lastPongAgeMs: this.heartbeat.lastPongAt === undefined
          ? undefined
          : Date.now() - this.heartbeat.lastPongAt,
        lastPongRttMs: this.heartbeat.lastPongRttMs
      } : {}),
      elapsedMs,
      providerIdleMs: this.state.lastProviderEventMs === undefined
        ? undefined
        : elapsedMs - this.state.lastProviderEventMs
    }
  }
}

/**
 * Read transport error codes through SDK wrappers and aggregate dial errors.
 */
export function getConnectionErrorCode(error: unknown): string | undefined {
  const pending: unknown[] = [error]
  const visited = new Set<object>()
  let unresponsive = false

  while (pending.length > 0) {
    const current = pending.pop()

    if (!current || typeof current !== 'object' || visited.has(current)) {
      continue
    }

    visited.add(current)

    const details = current as Record<string, unknown>
    const code = details['code']

    // ETIMEDOUT also describes read timeouts; only classify an explicit dial.
    if (typeof code === 'string' && (
      CONNECTION_ERROR_CODES.has(code) ||
      (code === 'ETIMEDOUT' && details['syscall'] === 'connect')
    )) {
      return code
    }
    if (details['closeCode'] === 1_006) {
      return ProviderConnectionErrorCode.AbnormalClosure
    }
    // A connection that delivered neither events nor pong replies needs
    // transport recovery even when the eventual error is a watchdog timeout.
    if (details['providerEventCount'] === 0 && details['requestAcceptedMs'] === undefined &&
      typeof details['pingCount'] === 'number' && details['pingCount'] > 0 && details['pongCount'] === 0) {
      unresponsive = true
    }

    pending.push(details['cause'])

    if (current instanceof AggregateError) {
      pending.push(...current.errors)
    }
  }

  return unresponsive ? ProviderConnectionErrorCode.Unresponsive : undefined
}

/**
 * Explains observed connection failures without exposing transport internals or
 * attributing a network fault to the owner or provider.
 */
export function describeProviderConnectionFailure(
  diagnostics: Pick<ProviderActivitySnapshot,
    'provider' | 'connectionErrorCode' | 'retryReason' | 'connectionRetryAttempt'> = {}
): string {
  const provider = diagnostics.provider
    ? getLLMProviderAccountConfig(diagnostics.provider)?.label
    : undefined
  const target = provider || 'my model provider'

  if (diagnostics.retryReason === ProviderRetryReason.Exhausted &&
    (diagnostics.connectionRetryAttempt ?? 0) > 0) {
    return `I could not reconnect to ${target} after several attempts.`
  }
  if (diagnostics.connectionErrorCode === ProviderConnectionErrorCode.Unresponsive) {
    return `My connection to ${target} stopped responding.`
  }
  if (diagnostics.connectionErrorCode === ProviderConnectionErrorCode.Closing ||
    diagnostics.connectionErrorCode === ProviderConnectionErrorCode.AbnormalClosure ||
    diagnostics.connectionErrorCode === 'ECONNRESET' ||
    diagnostics.connectionErrorCode === 'EPIPE') {
    return `My connection to ${target} was interrupted.`
  }
  if (diagnostics.connectionErrorCode) {
    return `I could not reach ${target}.`
  }

  return 'The connection to my model provider was interrupted before I could finish.'
}

/**
 * Keeps observed request progress with the failure. Acceptance and completion
 * are evidence; a transport error alone cannot locate a network fault.
 */
export function attachProviderFailureDiagnostics(
  error: unknown,
  activity: ProviderActivitySnapshot,
  cancelled = false
): void {
  if (!(error instanceof Error) || cancelled) {
    return
  }

  const failureSummary = activity.providerCompleted
    ? 'The provider reported completion, but response delivery or local processing failed.'
    : activity.requestAcceptedMs !== undefined
      ? 'The provider accepted the request, but no completed response was confirmed.'
      : 'The request failed before provider acceptance was confirmed.'

  Object.assign(error, Object.fromEntries(
    Object.entries(activity).filter(([, value]) => value !== undefined)
  ), {
    failureSummary
  })
}

