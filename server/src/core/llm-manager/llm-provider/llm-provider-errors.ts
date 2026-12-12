import { STATUS_CODES } from 'node:http'
import { inspect } from 'node:util'

import { APICallError } from '@ai-sdk/provider'
import axios from 'axios'

import { BRAIN } from '@/core'
import { withOmittedToolChoice } from '@/core/llm-manager/llm-provider/llm-provider-request'
import type {
  PreparedCompletionParams,
  PromptAbortError
} from '@/core/llm-manager/llm-provider/llm-provider-types'
import {
  LLMProviders,
  LLMDuties,
  CompletionFailureKind,
  ProviderRetryDecision,
  ProviderRetryReason,
  type CompletionParams,
  type LLMPromptAbortReason
} from '@/core/llm-manager/types'
import { StringHelper } from '@/helpers/string-helper'
import { getConnectionErrorCode } from './provider-request-activity'
import {
  LOCAL_SERVER_PROVIDERS,
  MAX_PROVIDER_ERROR_BODY_BYTES,
  SHOULD_RETRY_HEADER,
  RETRY_AFTER_HEADER,
  RETRY_AFTER_MS_HEADER,
  STREAM_IDLE_TIMEOUT_ERROR_NAME
} from './llm-provider-constants'

export { getConnectionErrorCode, attachProviderFailureDiagnostics } from './provider-request-activity'

const MAX_LOG_SERIALIZED_LENGTH = 4_000
const MAX_ERROR_CAUSE_DEPTH = 5
const MAX_PROVIDER_REASON_CHARS = 1_024
const ERROR_DIAGNOSTIC_FIELDS = [
  'name', 'message', 'code', 'type', 'param', 'status', 'statusCode',
  'closeCode', 'closeReason', 'transportPhase', 'handshakeDurationMs',
  'requestBytes', 'maximumRequestBytes', 'uploadDurationMs', 'uploadElapsedMs',
  'requestId', 'responseId', 'providerRequestId', 'elapsedMs', 'requestAcceptedMs',
  'firstProviderEventMs', 'lastProviderEvent', 'lastProviderEventMs',
  'providerIdleMs', 'providerEventCount', 'providerCompleted', 'failureSummary',
  'firstOutputMs', 'outputPreliminary', 'firstCompactionMs', 'compactionCount', 'compactionDurationMs',
  'reasoningOnly', 'retryDecision', 'retryReason',
  'pingCount', 'pongCount', 'lastPingAgeMs', 'lastPongAgeMs', 'lastPongRttMs'
] as const
const ERROR_CAUSE_FIELDS = ['cause', 'error', 'data', 'response'] as const

const RETRYABLE_ERROR_RETRY_DELAY_MS = 1_250

const REMOTE_PROVIDER_ERROR_RETRY_DELAY_MS = 5_000
const MAX_PROVIDER_RETRY_DELAY_MS = 60_000

const RETRY_JITTER_RATIO = 0.25
const OPENROUTER_BUSY_REASON = 'in_flight_budget_exhausted'
const BILLING_ERRORS = new Set([
  'insufficient_quota', 'credit_balance_exhausted', 'organization_spend_limit_exceeded',
  'project_spend_limit_exceeded', 'api_key_spend_limit_exceeded', 'enforced_spend_limit_reached'
])
// Z.AI reports entitlement failures and exhausted plan windows with HTTP 429.
const ZAI_PLAN_ERRORS = new Set([
  '1113', '1308', '1309', '1310', '1311', '1313', '1314', '1315',
  '1316', '1317', '1318', '1319', '1320', '1321'
])
const MAX_TRANSIENT_FAILURE_RETRY_ELAPSED_MS = 15_000
const MAX_PROVIDER_CONNECTION_RETRIES = 5
const CONTEXT_ERROR_CODES = new Set([
  'context_length_exceeded',
  'context_window_exceeded',
  'prompt_too_long'
])
const COMPACTION_PARAMETER = 'context_management'

/**
 * Recognizes payload limits through SDK wrappers and transport causes.
 */
function isRequestSizeError(error: unknown): boolean {
  const pending: unknown[] = [error]
  const visited = new Set<object>()
  while (pending.length > 0) {
    const current = pending.pop()
    if (!current || typeof current !== 'object' || visited.has(current)) {
      continue
    }

    visited.add(current)
    const details = current as Record<string, unknown>
    if (details['statusCode'] === 413 || details['status'] === 413 ||
      details['closeCode'] === 1_009) {
      return true
    }

    pending.push(details['cause'], details['error'], details['data'], details['response'])
    if (current instanceof AggregateError) {
      pending.push(...current.errors)
    }
  }

  return false
}

/**
 * Preserve structured provider failures so recovery does not confuse availability with context.
 */
export function getCompletionFailureKind(error: unknown): CompletionFailureKind {
  if (isRequestSizeError(error)) {
    return CompletionFailureKind.Context
  }
  if (getConnectionErrorCode(error)) {
    return CompletionFailureKind.Connection
  }
  if (isTimeoutLikeError(error)) {
    return CompletionFailureKind.Timeout
  }

  const pending: unknown[] = [error]
  const visited = new Set<object>()

  while (pending.length > 0) {
    const current = pending.pop()
    if (!current || typeof current !== 'object' || visited.has(current)) {
      continue
    }

    visited.add(current)
    const details = current as Record<string, unknown>
    const status = details['statusCode'] ?? details['status']

    if (typeof status === 'number' && (status >= 500 || status === 429)) {
      return CompletionFailureKind.Unavailable
    }
    if (CONTEXT_ERROR_CODES.has(String(details['code'])) ||
      details['param'] === COMPACTION_PARAMETER) {
      return CompletionFailureKind.Context
    }

    pending.push(details['cause'], details['error'], details['data'], details['response'])
  }

  return CompletionFailureKind.Provider
}

function readErrorMessage(payload: unknown): string | undefined {
  const envelope = payload as { error?: unknown, message?: unknown } | null
  const detail = envelope?.error ?? payload
  const message = typeof detail === 'string'
    ? detail
    : (detail as { message?: unknown } | null)?.message
  const text = typeof message === 'string' ? message.trim() : ''

  // SDK diagnostics and proxy pages can contain whole requests or responses.
  if (!text || text.startsWith('{') || text.startsWith('[') || text.startsWith('<')) {
    return undefined
  }

  return StringHelper.redactSecrets(text).slice(0, MAX_PROVIDER_REASON_CHARS)
}

/**
 * Reads only the provider's error message for the owner, including failures
 * wrapped by the SDK while consuming an already-open response stream.
 */
export function getProviderFailureReason(error: unknown): string | undefined {
  let current = error

  for (let depth = 0; current && depth < MAX_ERROR_CAUSE_DEPTH; depth += 1) {
    if (!(current instanceof Error)) {
      return readErrorMessage(current)
    }

    if (APICallError.isInstance(current)) {
      const reason = readErrorMessage(current.data)
      if (reason) {
        return reason
      }

      // An endpoint can return a useful JSON error outside its adapter's schema.
      const body = current.responseBody
      if (current.statusCode && current.statusCode >= 400) {
        const status = [`HTTP ${current.statusCode}`, STATUS_CODES[current.statusCode]]
          .filter(Boolean).join(' ')

        if (!body) {
          return current.message === STATUS_CODES[current.statusCode]
            ? status
            : readErrorMessage(current.message) ?? status
        }
        if (Buffer.byteLength(body) > MAX_PROVIDER_ERROR_BODY_BYTES) {
          return status
        }

        try {
          return readErrorMessage(JSON.parse(body)) ?? status
        } catch {
          return current.responseHeaders?.['content-type']?.startsWith('text/plain')
            ? readErrorMessage(body) ?? status
            : status
        }
      }
    } else if (axios.isAxiosError(current)) {
      return readErrorMessage(current.response?.data)
    } else if ('error' in current) {
      const reason = readErrorMessage(current.error)
      if (reason) {
        return reason
      }
    }

    current = current.cause
  }

  return undefined
}

/**
 * Serialize diagnostic values with a fallback for circular objects.
 */
export function safeSerialize(value: unknown): string {
  if (typeof value === 'string') {
    return value
  }

  if (value === null || value === undefined) {
    return ''
  }

  try {
    return JSON.stringify(value)
  } catch {
    try {
      return inspect(value, {
        depth: 3,
        breakLength: 120,
        maxArrayLength: 30
      })
    } catch {
      return String(value)
    }
  }
}

/**
 * Bound diagnostic payloads before writing them to logs.
 */
export function truncateForLog(input: string): string {
  if (input.length <= MAX_LOG_SERIALIZED_LENGTH) {
    return input
  }

  return `${input.slice(0, MAX_LOG_SERIALIZED_LENGTH)}... [truncated]`
}

/**
 * SDK schemas can omit the provider's billing details. Prefer the original
 * bounded error envelope when deciding whether another request could succeed.
 */
function readRejection(details: Record<string, unknown>): {
  code?: string | number
  type?: string
  details?: { error_code?: string }
  metadata?: { reason?: string }
} {
  const body = details['responseBody']
  let data = details['data']

  if (typeof body === 'string' && Buffer.byteLength(body) <= MAX_PROVIDER_ERROR_BODY_BYTES) {
    try {
      data = JSON.parse(body)
    } catch {
      // A proxy may have returned plain text instead of an API envelope.
    }
  }

  const rejection = data && typeof data === 'object' && 'error' in data ? data.error : data

  return rejection && typeof rejection === 'object' ? rejection : {}
}

/**
 * Normalize the SDK and HTTP transports' header representations.
 */
function retryHeaders(headers: unknown): Record<string, string> {
  if (!headers || typeof headers !== 'object') {
    return {}
  }

  const entries = headers instanceof Headers ? headers.entries() : Object.entries(headers)
  const values: Record<string, string> = {}

  for (const [name, value] of entries) {
    if (typeof value === 'string') {
      values[name.toLowerCase()] = value.trim()
    }
  }

  return values
}

/**
 * Prefer the provider's millisecond hint over Retry-After seconds or an HTTP date.
 */
function readRetryDelay(values: Record<string, string>): number | undefined {
  const milliseconds = Number(values[RETRY_AFTER_MS_HEADER] || undefined)
  if (Number.isFinite(milliseconds) && milliseconds >= 0) {
    return Math.ceil(milliseconds)
  }

  const after = values[RETRY_AFTER_HEADER]
  if (!after) {
    return undefined
  }

  const seconds = Number(after)
  if (Number.isFinite(seconds)) {
    return seconds >= 0 ? Math.ceil(seconds * 1_000) : undefined
  }

  const delay = Date.parse(after) - Date.now()
  return delay >= 0 ? delay : undefined
}

/**
 * Resolve the delay from the same provider failure that authorizes a retry.
 * A permanent error must stay permanent even if it carries retry headers.
 */
function getPromptRetryDelay(
  error: unknown,
  provider: LLMProviders,
  isTimeout: boolean,
  attempt: number
): number | undefined {
  const remote = !LOCAL_SERVER_PROVIDERS.has(provider)
  const backoff = Math.min(MAX_PROVIDER_RETRY_DELAY_MS, REMOTE_PROVIDER_ERROR_RETRY_DELAY_MS * 2 ** attempt)
  const fallback = isTimeout ? 0 : remote
    ? Math.ceil(backoff * (1 - Math.random() * RETRY_JITTER_RATIO))
    : RETRYABLE_ERROR_RETRY_DELAY_MS
  const pending: unknown[] = [error]
  const visited = new Set<object>()

  while (pending.length > 0) {
    const current = pending.pop()
    if (!current || typeof current !== 'object' || visited.has(current)) {
      continue
    }

    visited.add(current)
    const details = current as Record<string, unknown>
    const status = details['statusCode'] ?? details['status']
    if (typeof status === 'number' && status >= 400) {
      const response = details['response'] as { headers?: unknown } | undefined
      const headers = retryHeaders(details['responseHeaders'] ?? response?.headers ?? details['headers'])
      if (headers[SHOULD_RETRY_HEADER] === 'false') {
        return undefined
      }

      if (status === 402 && provider === LLMProviders.OpenRouter) {
        return readRejection(details).metadata?.reason === OPENROUTER_BUSY_REASON
          ? readRetryDelay(headers) ?? fallback
          : undefined
      }
      if (status < 500 && status !== 408 && status !== 429) {
        return undefined
      }

      if (status === 429) {
        const rejection = readRejection(details)
        const code = String(rejection.details?.error_code ?? rejection.code)

        if (BILLING_ERRORS.has(code) || BILLING_ERRORS.has(rejection.type ?? '') ||
          (provider === LLMProviders.ZAI && ZAI_PLAN_ERRORS.has(code))) {
          return undefined
        }
      }

      return remote ? readRetryDelay(headers) ?? fallback : fallback
    }
    if (details['isRetryable'] === true || details['closeCode'] === 1_006) {
      return fallback
    }

    pending.push(details['cause'], details['error'], details['response'])
  }

  if (isTimeout) {
    return 0
  }

  if (axios.isAxiosError(error)) {
    return error.response ? undefined : fallback
  }

  const errorObject = error && typeof error === 'object'
    ? error as { message?: unknown, name?: unknown, status?: unknown }
    : null
  if (typeof errorObject?.status === 'number') {
    return undefined
  }

  const name = String(errorObject?.name ?? '').toLowerCase()
  const message = String(errorObject?.message ?? error ?? '').toLowerCase()
  const combined = `${name} ${message}`

  const transient = (
    combined.includes('connectionerror') ||
    combined.includes('fetch failed') ||
    combined.includes('network error') ||
    combined.includes('socket hang up') ||
    combined.includes('econnreset') ||
    combined.includes('etimedout') ||
    combined.includes('timed out') ||
    combined.includes('timeout') ||
    combined.includes('request timeout') ||
    combined.includes('deadline exceeded') ||
    combined.includes('eai_again') ||
    combined.includes('enotfound') ||
    combined.includes('provider overloaded')
  )

  return transient ? fallback : undefined
}

/**
 * Separate inference deadlines from failures to establish a connection.
 */
export function isTimeoutLikeError(error: unknown): boolean {
  if (getConnectionErrorCode(error)) {
    return false
  }

  const promptAbortReason = getPromptAbortReason(error)
  if (promptAbortReason?.retryStrategy === 'timeout') {
    return true
  }

  if (axios.isAxiosError(error)) {
    const status = error.response?.status
    if (status === 408 || status === 504) {
      return true
    }

    const code = (error.code || '').toUpperCase()
    if (code === 'ECONNABORTED' || code === 'ETIMEDOUT') {
      return true
    }
  }

  const errorObject =
    error && typeof error === 'object'
      ? (error as { message?: unknown, name?: unknown, cause?: unknown })
      : null

  const combined = `${String(errorObject?.name ?? '')} ${String(
    errorObject?.message ?? error ?? ''
  )} ${String(errorObject?.cause ?? '')}`.toLowerCase()

  return (
    combined.includes('timeout (') ||
    combined.includes('timed out') ||
    combined.includes('timeout') ||
    combined.includes('request timeout') ||
    combined.includes('deadline exceeded')
  )
}

/**
 * Wait for the configured retry backoff.
 */
export function waitForRetry(delayMs: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort)
      resolve()
    }, delayMs)
    const abort = (): void => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    signal?.addEventListener('abort', abort, { once: true })
  })
}

/**
 * Recognize provider rejections of forced tools with thinking enabled.
 */
function isThinkingToolChoiceConflictError(error: unknown): boolean {
  const message = String(error ?? '').toLowerCase()
  return (
    message.includes('tool_choice') &&
    message.includes('thinking') &&
    (message.includes('incompatible') || message.includes('not supported'))
  )
}

/**
 * Recognize provider rejections of the tool-choice parameter.
 */
function isUnsupportedToolChoiceError(error: unknown): boolean {
  const message = String(error ?? '').toLowerCase()

  if (!message.includes('tool_choice')) {
    return false
  }

  return (
    message.includes('no endpoints found') ||
    message.includes('support the provided') ||
    message.includes('unsupported value') ||
    message.includes('invalid value') ||
    message.includes('not supported')
  )
}

/**
 * Preserve useful provider error details within the log size limit.
 */
export function buildProviderErrorDetails(error: unknown): string {
  const visited = new Set<object>()
  const readDetails = (value: unknown, depth = 0): unknown => {
    if (!value || typeof value !== 'object') {
      return typeof value === 'string' ? value : String(value)
    }
    if (visited.has(value) || depth >= MAX_ERROR_CAUSE_DEPTH) {
      return '[truncated]'
    }

    visited.add(value)
    const source = value as Record<string, unknown>
    const details: Record<string, unknown> = {}

    // SDK errors carry prompts and headers too. Retain only diagnostic fields,
    // explicitly reading Error.message because JSON omits it by default.
    for (const field of ERROR_DIAGNOSTIC_FIELDS) {
      if (typeof source[field] === 'string' || typeof source[field] === 'number' ||
        typeof source[field] === 'boolean') {
        details[field] = source[field]
      }
    }
    for (const field of ERROR_CAUSE_FIELDS) {
      if (source[field] !== undefined) {
        details[field] = readDetails(source[field], depth + 1)
      }
    }
    if (value instanceof AggregateError) {
      details['errors'] = value.errors.slice(0, MAX_ERROR_CAUSE_DEPTH)
        .map((cause) => readDetails(cause, depth + 1))
    }

    return details
  }

  return truncateForLog(StringHelper.redactSecrets(safeSerialize(readDetails(error))))
}

/**
 * Format a provider failure for the existing diagnostic log.
 */
export function formatPromptErrorForLog(error: unknown): string {
  const errorObject =
    error && typeof error === 'object'
      ? (error as { message?: unknown, name?: unknown })
      : null
  const message =
    typeof errorObject?.message === 'string'
      ? errorObject.message
      : String(error)
  const name =
    typeof errorObject?.name === 'string' ? errorObject.name : 'Error'

  const details = buildProviderErrorDetails(error)
  return truncateForLog(StringHelper.redactSecrets(
    message && message !== '[object Object]'
      ? `${name}: ${message} | ${details}`
      : details || String(error)
  ))
}

/**
 * Recognize structured abort instructions from the agent loop.
 */
export function isPromptAbortReason(value: unknown): value is LLMPromptAbortReason {
  if (!value || typeof value !== 'object') {
    return false
  }

  const reason = value as Record<string, unknown>
  return (
    reason['shouldRetry'] === true &&
    reason['retryStrategy'] === 'timeout' &&
    reason['source'] === 'agent_tool_call_diagnosis' &&
    typeof reason['delayMs'] === 'number'
  )
}

/**
 * Read retry instructions attached to an attempt-level abort.
 */
function getPromptAbortReason(error: unknown): LLMPromptAbortReason | null {
  if (!error || typeof error !== 'object') {
    return null
  }

  const promptAbortReason = (error as PromptAbortError).promptAbortReason
  return isPromptAbortReason(promptAbortReason)
    ? promptAbortReason
    : null
}

/**
 * Preserve structured retry instructions when wrapping an abort as an error.
 */
export function createPromptAbortError(reason: LLMPromptAbortReason): PromptAbortError {
  const error = new Error(
    `Prompt aborted by caller after ${reason.delayMs}ms grace period`
  ) as PromptAbortError
  error.name = 'LLMPromptAbortError'
  error.promptAbortReason = reason

  return error
}

/**
 * Remove an aborted attempt signal before retrying the owner request.
 */
function omitCompletionSignal(
  completionParams: CompletionParams
): Omit<CompletionParams, 'signal'> {
  const { signal, ...retryParams } = completionParams
  void signal

  return retryParams
}

/**
 * Build the existing localized provider failure message.
 */
export function buildProviderErrorMessage(
  providerName: LLMProviders,
  error: string,
  details = '',
  isRemoteProvider = false
): string {
  return BRAIN.wernicke(
    isRemoteProvider
      ? 'llm_remote_provider_error'
      : 'llm_provider_http_error',
    '',
    {
      '{{ provider }}': providerName,
      '{{ error }}': error,
      '{{ api_error }}': details ? `\n${details}` : ''
    }
  )
}

/**
 * Prepares one recovery decision for execution and diagnostics. Waiting and
 * cancellation remain with the attempt so the remaining budget is checked again.
 */
export function prepareCompletionRetry(
  error: unknown,
  completionParams: PreparedCompletionParams,
  provider: LLMProviders
): {
  retryDecision: ProviderRetryDecision
  retryReason: ProviderRetryReason
  params: CompletionParams | null
  delayMs: number
  message?: string
} {
  const isRemoteProvider = !LOCAL_SERVER_PROVIDERS.has(provider)
  const stop = (retryReason: ProviderRetryReason): ReturnType<typeof prepareCompletionRetry> => ({
    retryDecision: ProviderRetryDecision.Stop, retryReason, params: null, delayMs: 0
  })
  const retry = (
    params: CompletionParams,
    message: string,
    delayMs = 0,
    retryReason = ProviderRetryReason.Transient
  ): ReturnType<typeof prepareCompletionRetry> => ({
    retryDecision: ProviderRetryDecision.Retry, retryReason, params, delayMs, message
  })
  if (isRequestSizeError(error)) {
    return stop(ProviderRetryReason.Size)
  }

  if ((completionParams.getRetryTimeout?.(completionParams.timeout) ?? completionParams.timeout) <= 0) {
    return stop(ProviderRetryReason.Deadline)
  }

  const remainingRetries = completionParams.maxRetries ?? 0
  const remainingProviderRetries = completionParams.remoteProviderErrorRetries ?? 0
  const thinkingConflict = isThinkingToolChoiceConflictError(error)
  const hasForcedToolChoice = Array.isArray(completionParams.tools) &&
    completionParams.tools.length > 0 && completionParams.toolChoice !== undefined &&
    completionParams.toolChoice !== 'auto'
  if (hasForcedToolChoice && !completionParams.relaxForcedToolChoice &&
    remainingRetries > 0 && (thinkingConflict || isUnsupportedToolChoiceError(error))) {
    const disableThinking = thinkingConflict && completionParams.disableThinking !== true

    const message = disableThinking
      ? 'Provider rejected forced tool_choice with thinking enabled; retrying with thinking disabled while keeping tool_choice'
      : 'Provider rejected forced tool_choice; retrying without tool_choice for compatibility'

    return retry(
      {
        ...(disableThinking ? completionParams : withOmittedToolChoice(completionParams)),
        ...(disableThinking ? { disableThinking: true } : { relaxForcedToolChoice: true }),
        maxRetries: remainingRetries - 1
      },
      message,
      0,
      ProviderRetryReason.Compatibility
    )
  }

  const details = error && typeof error === 'object'
    ? error as Record<string, unknown>
    : {}
  if (details['providerCompleted'] === true) {
    return stop(ProviderRetryReason.Completed)
  }
  const connectionCode = getConnectionErrorCode(error)
  const canRetryInterruptedResponse = Boolean(
    connectionCode && completionParams.retryInterruptedResponse
  )
  const canRetryReasoningTimeout = isRemoteProvider && !connectionCode &&
    completionParams.retryInterruptedResponse === true &&
    details['name'] === STREAM_IDLE_TIMEOUT_ERROR_NAME && details['reasoningOnly'] === true
  if (typeof details['firstOutputMs'] === 'number' &&
    !canRetryInterruptedResponse && !canRetryReasoningTimeout) {
    return stop(ProviderRetryReason.Output)
  }
  if (connectionCode) {
    // Acceptance alone does not execute Leon's local tools. Callers that retain
    // provisional output or permit provider-owned work must still stop here.
    if (details['requestAcceptedMs'] !== undefined && !canRetryInterruptedResponse) {
      return stop(ProviderRetryReason.Accepted)
    }
    const remaining = completionParams.connectionErrorRetries ??
      (remainingProviderRetries <= 0 ? 0 : completionParams.dutyType === LLMDuties.ReAct
        ? MAX_PROVIDER_CONNECTION_RETRIES
        : remainingProviderRetries)
    if (remaining <= 0) {
      return stop(ProviderRetryReason.Exhausted)
    }
    const attempt = (completionParams.connectionRetryAttempt ?? 0) + 1
    const delayMs = REMOTE_PROVIDER_ERROR_RETRY_DELAY_MS * (attempt - 1)
    const remainingTime = completionParams.getRetryTimeout?.(delayMs + completionParams.timeout)
    if (remainingTime !== undefined && remainingTime <= delayMs) {
      return stop(ProviderRetryReason.Deadline)
    }

    return retry(
      {
        ...completionParams,
        connectionErrorRetries: remaining - 1,
        connectionRetryAttempt: attempt,
        remoteProviderErrorRetries: 0
      },
      `Provider connection failed (${connectionCode}); retry ${attempt}/${attempt + remaining - 1} after ${delayMs}ms`,
      delayMs,
      ProviderRetryReason.Connection
    )
  }
  if (canRetryReasoningTimeout) {
    if (completionParams.recoverReasoningStallWithContext) {
      return stop(ProviderRetryReason.ReasoningTimeout)
    }

    if (remainingRetries <= 0 || remainingProviderRetries <= 0) {
      return stop(ProviderRetryReason.Exhausted)
    }

    // A watchdog expires well after the quick transient-error window. Permit
    // one fresh attempt without weakening replay checks for actual output.
    return retry(
      {
        ...completionParams,
        maxRetries: remainingRetries - 1,
        remoteProviderErrorRetries: 0
      },
      'The model stalled after reasoning; retrying once within the remaining inference budget.',
      0,
      ProviderRetryReason.ReasoningTimeout
    )
  }
  if (typeof details['elapsedMs'] === 'number' &&
    details['elapsedMs'] > MAX_TRANSIENT_FAILURE_RETRY_ELAPSED_MS) {
    return stop(ProviderRetryReason.Slow)
  }

  const isTimeout = isTimeoutLikeError(error)
  const attempt = completionParams.remoteProviderRetryAttempt ?? 0
  const delayMs = getPromptRetryDelay(error, provider, isTimeout, attempt)

  if (delayMs === undefined) {
    return stop(ProviderRetryReason.Permanent)
  }
  const usesExecutionRetry = !isRemoteProvider || isTimeout
  if (remainingProviderRetries <= 0 || (usesExecutionRetry && remainingRetries <= 0)) {
    return stop(ProviderRetryReason.Exhausted)
  }

  // Never shorten a provider's cooldown to fit the remaining turn budget.
  const remainingTime = completionParams.getRetryTimeout?.(delayMs + completionParams.timeout)
  if (delayMs > MAX_PROVIDER_RETRY_DELAY_MS ||
    (remainingTime !== undefined && remainingTime <= delayMs)) {
    return stop(ProviderRetryReason.Deadline)
  }

  const params = getPromptAbortReason(error)?.shouldRetry
    ? omitCompletionSignal(completionParams)
    : completionParams

  const message = isTimeout && delayMs === 0
    ? `Prompt timed out. Previous inference canceled; retrying within the remaining inference budget (${remainingProviderRetries} retry left)`
    : `Provider failed; retrying after ${delayMs}ms (${remainingProviderRetries} retry left)`

  return retry(
    {
      ...params,
      ...(usesExecutionRetry ? { maxRetries: remainingRetries - 1 } : {}),
      remoteProviderRetryAttempt: attempt + 1,
      remoteProviderErrorRetries: remainingProviderRetries - 1
    },
    message,
    delayMs
  )
}
