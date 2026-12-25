import { randomUUID } from 'node:crypto'

import { type AxiosResponse } from 'axios'

import { getProviderPolicy } from '../llm-providers/provider-policy'
import {
  LOCAL_SERVER_PROVIDERS,
  REQUEST_ACCEPTANCE_TIMEOUT_ERROR_NAME,
  STREAM_IDLE_TIMEOUT_ERROR_NAME
} from '@/core/llm-manager/llm-provider/llm-provider-constants'
import {
  buildProviderErrorDetails,
  attachProviderFailureDiagnostics,
  buildProviderErrorMessage,
  createPromptAbortError,
  formatPromptErrorForLog,
  getConnectionErrorCode,
  getCompletionFailureKind,
  getProviderFailureReason,
  isPromptAbortReason,
  prepareCompletionRetry,
  safeSerialize,
  truncateForLog,
  waitForRetry
} from '@/core/llm-manager/llm-provider/llm-provider-errors'
import {
  cleanUpResult,
  normalizeCompletionResultForOpenAICompatibleProvider,
  normalizeCompletionResultForOpenAIResponsesProvider,
  parseCompletionOutput,
  parseProviderResponseData
} from '@/core/llm-manager/llm-provider/llm-provider-response'
import {
  isReadableStream,
  normalizeStreamingCompletionResult
} from '@/core/llm-manager/llm-provider/llm-provider-stream'
import type {
  PreparedCompletionParams,
  CompletionResult,
  NormalizedCompletionResult,
  Provider
} from '@/core/llm-manager/llm-provider/llm-provider-types'
import {
  LLMProviders,
  LLMDuties,
  CompletionFailureKind,
  ProviderRetryReason,
  type CompletionParams,
  type CompletionStreamEvent,
  type CompletionAttemptTiming,
  type OpenAIToolCall,
  type ProviderReasoningItem,
  type ProviderMessageMetadata,
  type PromptCacheObservation,
  type ProviderCompactionContext,
  type PromptOrChatHistory
} from '@/core/llm-manager/types'
import { type CompletionAccounting } from '@/core/llm-manager/llm-usage/usage-accounting'
import { LogHelper } from '@/helpers/log-helper'
import { getTurnTimingContext, recordTurnInference, updateTurnRequestActivity } from '../../turn-lifecycle/observability/timing'
import { classifyInferenceFailure, InferenceDiagnosticError } from '../../turn-lifecycle/observability/failure'
import { recordInferenceAttempt, recordInferenceUsageOutcome } from '@/core/llm-manager/llm-usage/usage-context'
import { describeProviderConnectionFailure, ProviderRequestActivity } from './provider-request-activity'

const EMPTY_COMPLETION_RETRY_DELAY_MS = 750

const STREAM_OUTPUT_EVENTS = new Set([
  'tool-input-start',
  'tool-input-delta',
  'tool-call-delta',
  'tool-call',
  'file',
  'tool-result',
  'source'
])

// A diagnostic only. Slow generation can still produce a valid action.
const LOW_EFFORT_REASONING_NOTICE_MS = 15_000
const REMOTE_STREAM_IDLE_TIMEOUT_MS = 30_000
const REMOTE_REASONING_CONTINUATION_TIMEOUT_MS = 90_000
const REMOTE_REQUEST_ACCEPTANCE_TIMEOUT_MS = 12_000
const PROVIDER_CANCELLATION_CLEANUP_TIMEOUT_MS = 1_000

/**
 * Execute one prepared completion, preserving cancellation and retry boundaries.
 */
export async function runCompletionAttempt(
  provider: Provider,
  providerName: LLMProviders,
  promptOrChatHistory: PromptOrChatHistory,
  completionParams: PreparedCompletionParams,
  measureExecutionTimeLabel: string,
  retry: (params: CompletionParams) => Promise<CompletionResult | null>,
  reportError: (message: string, preserveExisting?: boolean) => void
): Promise<CompletionResult | null> {
  const trackProviderErrors = completionParams.trackProviderErrors !== false

  const isJSONMode = completionParams.data !== null
  const shouldStreamOutput = completionParams.shouldStream === true
  const isRemoteProvider = !LOCAL_SERVER_PROVIDERS.has(providerName)

  const abortController = new AbortController()
  let timeoutHandle: NodeJS.Timeout | null = null
  let streamStallTimeoutHandle: NodeJS.Timeout | null = null
  let hasStartedStreaming = false
  const completionStartedAt = Date.now()
  const activity = new ProviderRequestActivity(completionStartedAt)
  let generationStartedAt: number | null = null
  let firstTokenAt: number | undefined
  let firstReasoningTokenAt: number | undefined
  let firstToolInputAt: number | undefined
  let accounting: CompletionAccounting | undefined
  let firstEventAt: number | undefined
  let streamOpenedAt: number | undefined
  let requestDispatchedAt: number | undefined
  let responseHeadersAt: number | undefined
  let firstByteAt: number | undefined
  let lastEventAt: number | undefined
  let lastTransportActivityAt: number | undefined
  let lastOutputAt: number | undefined
  let lastEvent = 'dispatched'
  let transport: CompletionAttemptTiming['transport'] = provider.transport ?? (
    isRemoteProvider ? 'http' : 'local'
  )
  let promptCache: PromptCacheObservation | undefined
  let promptProcessingMs: number | undefined
  let isReasoning = false
  let isAwaitingReasoningContinuation = false
  let reasoningWaitStartedAt: number | undefined
  let longestReasoningWait: CompletionAttemptTiming['longestReasoningWait']
  let hasNonReasoningOutput = false
  let prolongedReasoningMs: number | undefined
  let isCompacting = false
  let isAwaitingContinuation = false
  const pendingHostedTools = new Set<string>()
  let hasProviderExecutedTools = false
  const attemptId = randomUUID()
  recordInferenceAttempt(attemptId)
  let retryDiagnostics: Pick<CompletionAttemptTiming, 'retryDecision' | 'retryReason'> | undefined
  const idleTimeout = completionParams.streamIdleTimeout ?? (
    isRemoteProvider
      ? Math.min(REMOTE_STREAM_IDLE_TIMEOUT_MS, completionParams.timeout)
      : completionParams.timeout
  )
  const reasoningContinuationTimeout = isRemoteProvider
    ? Math.min(
        completionParams.streamIdleTimeout ?? REMOTE_REASONING_CONTINUATION_TIMEOUT_MS,
        completionParams.timeout
      )
    : idleTimeout
  let streamIdleTimeoutMs = idleTimeout

  // Summaries may arrive in several bursts. Only uninterrupted waits can
  // trigger recovery, and a heartbeat does not end a wait.
  const finishReasoningWait = (endedBy: string): void => {
    if (reasoningWaitStartedAt === undefined) {
      return
    }

    const durationMs = Math.max(0, Date.now() - reasoningWaitStartedAt)
    if (!longestReasoningWait || durationMs >= longestReasoningWait.durationMs) {
      longestReasoningWait = { durationMs, endedBy }
    }

    reasoningWaitStartedAt = undefined
  }

  const logAttempt = (result: string, error?: unknown): void => {
    // A disconnected client can cancel optional inference. Provider aborts and
    // deadline signals still need their failure diagnostics.
    const canceled = error instanceof Error && error.name === 'AbortError' &&
      completionParams.cancellationSignal?.reason?.name === 'AbortError'
    const outcome = canceled ? 'canceled' : result
    const failed = outcome !== 'started' && outcome !== 'completed' && outcome !== 'canceled'
    const failureKind = failed && error ? getCompletionFailureKind(error, providerName) : undefined
    const connectionErrorCode = getConnectionErrorCode(error)
    const diagnosticCode = outcome === 'canceled' || callerAbortSignal?.aborted ||
      (outcome === 'AbortError' && failureKind !== CompletionFailureKind.Timeout)
      ? undefined
      : classifyInferenceFailure(error, failureKind, connectionErrorCode)

    finishReasoningWait(outcome)
    if (outcome !== 'started') {
      recordInferenceUsageOutcome(outcome)
    }

    const timing: CompletionAttemptTiming = {
      ...activity.snapshot(failed),
      ...(failed ? {
        estimatedInputTokens: completionParams.estimatedInputTokens,
        portableCompactionThresholdTokens: completionParams.portableCompactionThresholdTokens
      } : {}),
      attemptId,
      startedAt: completionStartedAt,
      provider: providerName,
      model: provider.modelName,
      duty: completionParams.dutyType,
      usagePurpose: completionParams.usagePurpose,
      reasoningEffort: completionParams.reasoningEffort,
      serviceTier: completionParams.serviceTier,
      transport,
      outcome,
      ...(failureKind !== undefined ? { failureKind } : {}),
      ...(diagnosticCode ? { diagnosticCode } : {}),
      connectionErrorCode,
      connectionRetryAttempt: completionParams.connectionRetryAttempt,
      providerErrorReason: error && !callerAbortSignal?.aborted
        ? getProviderFailureReason(error)
        : undefined,
      failureSummary: error instanceof Error
        ? (error as Error & { failureSummary?: string }).failureSummary
        : undefined,
      ...(error instanceof Error && error.name === STREAM_IDLE_TIMEOUT_ERROR_NAME
        ? {
            reasoningOnly: !hasNonReasoningOutput && (
              firstReasoningTokenAt !== undefined || isReasoning || isAwaitingReasoningContinuation
            ),
            replaySafe: completionParams.retryInterruptedResponse === true &&
              !hasProviderExecutedTools && !activity.snapshot().providerCompleted
          }
        : {}),
      ...(failed && retryDiagnostics),
      ...(promptCache ? { promptCache } : {}),
      ...(promptProcessingMs === undefined ? {} : { promptProcessingMs }),
      elapsedMs: Date.now() - completionStartedAt,
      inferenceTimeoutMs: completionParams.timeout,
      streamIdleTimeoutMs,
      ...(longestReasoningWait ? { longestReasoningWait } : {}),
      ...(prolongedReasoningMs === undefined ? {} : { prolongedReasoningMs }),
      generationStartMs: generationStartedAt === null
        ? undefined
        : generationStartedAt - completionStartedAt,
      requestDispatchMs: requestDispatchedAt === undefined
        ? undefined
        : requestDispatchedAt - completionStartedAt,
      responseHeadersMs: responseHeadersAt === undefined
        ? undefined
        : responseHeadersAt - completionStartedAt,
      firstByteMs: firstByteAt === undefined
        ? undefined
        : firstByteAt - completionStartedAt,
      streamOpenMs: streamOpenedAt === undefined
        ? undefined
        : streamOpenedAt - completionStartedAt,
      firstEventMs: firstEventAt === undefined
        ? undefined
        : firstEventAt - completionStartedAt,
      firstTokenMs: firstTokenAt === undefined
        ? undefined
        : firstTokenAt - completionStartedAt,
      firstReasoningTokenMs: firstReasoningTokenAt === undefined
        ? undefined
        : firstReasoningTokenAt - completionStartedAt,
      firstToolInputMs: firstToolInputAt === undefined
        ? undefined
        : firstToolInputAt - completionStartedAt,
      lastEvent,
      idleMs: lastEventAt === undefined ? undefined : Date.now() - lastEventAt,
      transportIdleMs: lastTransportActivityAt === undefined
        ? undefined
        : Date.now() - lastTransportActivityAt,
      outputIdleMs: lastOutputAt === undefined
        ? undefined
        : Date.now() - lastOutputAt
    }
    const details = JSON.stringify({
      ...getTurnTimingContext(),
      ...timing,
      startedAt: new Date(completionStartedAt).toISOString(),
      accounting
    })

    if (failed) {
      // Keep failed-attempt identifiers and timings in the profile error log.
      LogHelper.error(`LLM attempt ${details}`)
    } else {
      LogHelper.debug(`LLM attempt ${details}`)
    }

    recordTurnInference(timing, error, callerAbortSignal?.aborted === true)
    completionParams.onAttempt?.(timing)
  }
  // Attempt-level diagnosis can retry, but owner cancellation must survive it.
  const callerAbortSignal = completionParams.cancellationSignal
    ? AbortSignal.any([
        completionParams.cancellationSignal,
        ...(completionParams.signal ? [completionParams.signal] : [])
      ])
    : completionParams.signal
  const userOnToken = completionParams.onToken
  const userOnReasoningToken = completionParams.onReasoningToken

  type OnTokenChunk = Parameters<
    NonNullable<CompletionParams['onToken']>
  >[0]
  let rejectStreamStall: ((error: Error) => void) | null = null
  const clearStreamStallTimeout = (): void => {
    if (streamStallTimeoutHandle) {
      clearTimeout(streamStallTimeoutHandle)
      streamStallTimeoutHandle = null
    }
  }
  const resetStreamStallTimeout = (
    delay = isReasoning || isCompacting || pendingHostedTools.size > 0 || isAwaitingContinuation
      ? completionParams.timeout
      : isAwaitingReasoningContinuation ? reasoningContinuationTimeout : idleTimeout,
    errorName = STREAM_IDLE_TIMEOUT_ERROR_NAME
  ): void => {
    if (!shouldStreamOutput || !completionParams.timeout) {
      return
    }

    clearStreamStallTimeout()
    streamStallTimeoutHandle = setTimeout(() => {
      const awaitingAcceptance = errorName === REQUEST_ACCEPTANCE_TIMEOUT_ERROR_NAME
      if (!awaitingAcceptance) {
        streamIdleTimeoutMs = delay
      }

      const stage = awaitingAcceptance
        ? 'before the provider accepted the request'
        : isAwaitingReasoningContinuation
          ? 'while waiting for output after reasoning'
          : 'after streaming stalled'
      const error = new Error(
        `Timeout (${delay}ms) for "${completionParams.dutyType}" duty ${stage}`
      )
      error.name = errorName

      if (!abortController.signal.aborted) {
        abortController.abort(error)
      }

      rejectStreamStall?.(error)
    }, delay)
  }
  const markStreamStarted = (): void => {
    activity.generationStarted()
    if (!hasStartedStreaming) {
      hasStartedStreaming = true
      generationStartedAt = Date.now()
      if (timeoutHandle) {
        clearTimeout(timeoutHandle)
        timeoutHandle = null
        LogHelper.title('LLM Provider')
        LogHelper.debug(
          'Model generation activity started; using the stream activity watchdog'
        )
      }
    }
  }

  const recordActivity = (type: string): void => {
    firstEventAt ??= Date.now()
    lastEventAt = Date.now()
    lastEvent = type
  }
  const onTokenWithStreamStart = (chunk: OnTokenChunk): void => {
    if (abortController.signal.aborted) {
      return
    }

    if (chunk.length > 0) {
      finishReasoningWait('text-delta')
      hasNonReasoningOutput = true
      isAwaitingReasoningContinuation = false
      firstTokenAt ??= Date.now()
      activity.outputStarted()
      recordActivity('text-delta')
      lastOutputAt = Date.now()
      markStreamStarted()
      resetStreamStallTimeout()
    }

    userOnToken?.(chunk)
  }
  const onReasoningTokenWithStreamStart = (reasoningChunk: string): void => {
    if (abortController.signal.aborted) {
      return
    }

    if (reasoningChunk.length > 0) {
      finishReasoningWait('reasoning-delta')
      isAwaitingReasoningContinuation = false
      const now = Date.now()
      firstReasoningTokenAt ??= now
      // Streaming reasoning keeps the idle timer alive. Measure from the
      // first reasoning token so network setup and ordinary tool work are excluded.
      if (!hasNonReasoningOutput && now - firstReasoningTokenAt >= LOW_EFFORT_REASONING_NOTICE_MS &&
          providerName === LLMProviders.DeepSeek && completionParams.dutyType === LLMDuties.ReAct &&
          completionParams.reasoningEffort === 'low') {
        if (prolongedReasoningMs === undefined) {
          LogHelper.warning(
            `DeepSeek reasoning without actionable output | attempt=${attemptId} | phase=${completionParams.promptCachePhase ?? 'agent'} | elapsedMs=${now - firstReasoningTokenAt}`
          )
        }
        prolongedReasoningMs = now - firstReasoningTokenAt
      }
      activity.outputStarted()
      recordActivity('reasoning-delta')
      lastOutputAt = now
      markStreamStarted()
      // Reasoning can include silent computation between visible summaries.
      resetStreamStallTimeout(completionParams.timeout)
    }

    userOnReasoningToken?.(reasoningChunk)
  }
  const onStreamEvent = (event: CompletionStreamEvent): void => {
    if (abortController.signal.aborted) {
      return
    }

    if (event.promptProcessingMs !== undefined) {
      promptProcessingMs = event.promptProcessingMs
      return
    }

    activity.observe(event)
    if (event.type === 'prompt-processing-progress' && providerName === LLMProviders.LlamaCPP &&
        completionParams.dutyType === LLMDuties.ReAct && completionParams.cancellationSignal && !hasStartedStreaming) {
      // The agent owns the hard deadline. Native prefill renews the initial
      // inference wait without recording generation or first-token timing.
      timeoutHandle?.refresh()
    }
    if (event.providerExecuted) {
      // Completed hosted work also makes replay unsafe after a later disconnect.
      hasProviderExecutedTools = true
    }

    if (event.type === 'transport-heartbeat') {
      completionParams.onStreamEvent?.(event)
      return
    }

    if (event.promptCache) {
      promptCache = event.promptCache
      completionParams.onStreamEvent?.(event)
      return
    }

    if (event.type === 'connection-start') {
      updateTurnRequestActivity(attemptId, event.type)
      return
    }

    if (event.type === 'request-upload-start' || (event.type === 'request-dispatched' && event.transport === 'http')) {
      updateTurnRequestActivity(attemptId, event.type)
    }

    transport = event.transport ?? transport

    // Connection setup and upload share the initial inference deadline. The
    // provider cannot accept the complete request until its payload is sent.
    if (event.type === 'request-upload-start' || event.type === 'request-uploaded') {
      if (!hasStartedStreaming) {
        clearStreamStallTimeout()
        if (event.type === 'request-uploaded' && isRemoteProvider &&
          transport === 'websocket' && activity.snapshot().requestAcceptedMs === undefined) {
          resetStreamStallTimeout(
            Math.min(REMOTE_REQUEST_ACCEPTANCE_TIMEOUT_MS, completionParams.timeout),
            REQUEST_ACCEPTANCE_TIMEOUT_ERROR_NAME
          )
        }
      }
      completionParams.onStreamEvent?.(event)
      return
    }

    if (
      event.type === 'tool-input-start' || event.type === 'tool-input-delta' ||
      event.type === 'tool-call-delta' || event.type === 'tool-call'
    ) {
      firstToolInputAt ??= Date.now()
    }

    if (event.type === 'request-dispatched') {
      requestDispatchedAt ??= Date.now()

      if (!hasStartedStreaming) {
        clearStreamStallTimeout()
      }
    } else if (event.type === 'provider-event' && event.providerEventType) {
      recordActivity(event.providerEventType)

      if (event.requestAccepted) {
        if (!hasStartedStreaming) {
          clearStreamStallTimeout()
        }
      }
    } else if (event.type === 'response-headers') {
      responseHeadersAt ??= Date.now()
    } else if (event.type === 'transport-activity') {
      // Heartbeats prove connection activity, not model progress. They must not
      // keep an unproductive inference alive indefinitely.
      lastTransportActivityAt = Date.now()
      firstByteAt ??= lastTransportActivityAt
    } else if (event.type === 'stream-open') {
      streamOpenedAt = Date.now()
    } else if (event.type !== 'stream-start') {
      recordActivity(event.type)
    }

    // Hosted tools can perform long work without emitting argument deltas.
    if (event.toolCallId) {
      if (event.type === 'tool-call' && event.providerExecuted) {
        pendingHostedTools.add(event.toolCallId)
      } else if (event.type === 'tool-result' && !event.preliminary) {
        pendingHostedTools.delete(event.toolCallId)
      }
    }

    if (event.type === 'finish') {
      finishReasoningWait(event.type)
      // The model has finished; artifact persistence is local post-processing.
      clearStreamStallTimeout()

      if (timeoutHandle) {
        clearTimeout(timeoutHandle)
        timeoutHandle = null
      }
    } else if (event.type === 'text-start') {
      finishReasoningWait(event.type)
      // A progress update may be followed by silent planning before tools or
      // the final answer. It retains the bounded reasoning allowance.
      isAwaitingContinuation = event.preliminary === true
      isAwaitingReasoningContinuation = false
      if (hasStartedStreaming) {
        resetStreamStallTimeout()
      }
    } else if (event.type === 'compaction-start') {
      finishReasoningWait(event.type)
      // Context maintenance may continue silently after the answer is drafted.
      isCompacting = true
      markStreamStarted()
      resetStreamStallTimeout()
    } else if (event.type === 'compaction-end') {
      isCompacting = false
      resetStreamStallTimeout()
    } else if (event.type === 'reasoning-start') {
      finishReasoningWait(event.type)
      if (!isReasoning && !hasNonReasoningOutput) {
        updateTurnRequestActivity(attemptId, event.type)
      }
      isReasoning = true
      isAwaitingContinuation = false
      isAwaitingReasoningContinuation = false
      markStreamStarted()
      resetStreamStallTimeout()
    } else if (event.type === 'reasoning-end') {
      finishReasoningWait(event.type)
      if (isReasoning && !hasNonReasoningOutput) {
        updateTurnRequestActivity(attemptId, event.type)
      }
      isReasoning = false
      // A summary can end well before the first answer or tool arguments arrive.
      isAwaitingReasoningContinuation = !hasNonReasoningOutput
      if (isAwaitingReasoningContinuation && !isCompacting) {
        reasoningWaitStartedAt = Date.now()
      }
      resetStreamStallTimeout()
    } else if (STREAM_OUTPUT_EVENTS.has(event.type)) {
      finishReasoningWait(event.type)
      isAwaitingContinuation = false
      isAwaitingReasoningContinuation = false
      hasNonReasoningOutput = true
      activity.outputStarted()
      lastOutputAt = Date.now()
      markStreamStarted()
      resetStreamStallTimeout()
    }

    completionParams.onStreamEvent?.(event)
  }
  const completionParamsWithAbort = {
    ...completionParams,
    shouldStream: shouldStreamOutput,
    onToken: onTokenWithStreamStart,
    onReasoningToken: onReasoningTokenWithStreamStart,
    onStreamEvent,
    onToolCall: (call: OpenAIToolCall): void => {
      if (!abortController.signal.aborted) {
        hasNonReasoningOutput = true
        // Some adapters report a call without streaming its arguments first.
        finishReasoningWait('tool-call')
        if (isAwaitingReasoningContinuation && streamStallTimeoutHandle) {
          isAwaitingReasoningContinuation = false
          resetStreamStallTimeout()
        }

        completionParams.onToolCall?.(call)
      }
    },
    signal: abortController.signal
  }

  logAttempt('started')

  let callerAbortListener: (() => void) | null = null
  const removeCallerAbortListener = (): void => {
    if (!callerAbortSignal || !callerAbortListener) {
      return
    }

    callerAbortSignal.removeEventListener('abort', callerAbortListener)
    callerAbortListener = null
  }
  const callerAbortPromise = new Promise((_, reject) => {
    if (!callerAbortSignal) {
      return
    }

    const rejectWithAbortReason = (): void => {
      if (!abortController.signal.aborted) {
        abortController.abort(callerAbortSignal.reason)
      }

      if (isPromptAbortReason(callerAbortSignal.reason)) {
        reject(createPromptAbortError(callerAbortSignal.reason))
        return
      }

      reject(
        callerAbortSignal.reason instanceof Error
          ? callerAbortSignal.reason
          : new Error('Prompt aborted by caller')
      )
    }

    if (callerAbortSignal.aborted) {
      rejectWithAbortReason()
      return
    }

    callerAbortListener = (): void => {
      rejectWithAbortReason()
    }

    callerAbortSignal.addEventListener('abort', callerAbortListener, {
      once: true
    })
  })

  let rawResultPromise: Promise<unknown>
  try {
    rawResultPromise = Promise.resolve(
      provider.runChatCompletion(
        promptOrChatHistory,
        completionParamsWithAbort
      )
    )
  } catch (e) {
    // Synchronous adapter errors use the same bounded recovery as async errors.
    rawResultPromise = Promise.reject(e)
  }
  // Ensure late rejections after timeout/abort are consumed to avoid
  // unhandled promise rejection noise when we already moved to a retry.
  void rawResultPromise.catch(() => undefined)

  const timeoutPromise = new Promise((_, reject) => {
    timeoutHandle = setTimeout(() => {
      if (hasStartedStreaming) {
        return
      }

      abortController.abort()
      reject(
        new Error(
          `Timeout (${completionParams.timeout}ms) for "${completionParams.dutyType}" duty`
        )
      )
    }, completionParams.timeout)
  })
  const streamStallTimeoutPromise = new Promise((_, reject) => {
    rejectStreamStall = reject
  })

  let rawResult
  let rawResultString

  try {
    rawResult = await Promise.race([
      rawResultPromise,
      timeoutPromise,
      streamStallTimeoutPromise,
      callerAbortPromise
    ])
    if (timeoutHandle) {
      clearTimeout(timeoutHandle)
    }
    clearStreamStallTimeout()
  } catch (e) {
    attachProviderFailureDiagnostics(e, activity.snapshot(), callerAbortSignal?.aborted)
    if (e instanceof Error && e.name === STREAM_IDLE_TIMEOUT_ERROR_NAME) {
      // Reasoning summaries do not commit an answer or execute a tool. Keep
      // this distinction with the failure so retry policy can use real evidence.
      Object.assign(e, {
        reasoningOnly: !hasNonReasoningOutput && (
          firstReasoningTokenAt !== undefined || isReasoning || isAwaitingReasoningContinuation
        )
      })
    }
    const recovery = prepareCompletionRetry(e, {
      ...completionParams,
      retryInterruptedResponse: completionParams.retryInterruptedResponse === true &&
        !hasProviderExecutedTools
    }, providerName)
    retryDiagnostics = { retryDecision: recovery.retryDecision, retryReason: recovery.retryReason }
    if (e instanceof Error) {
      Object.assign(e, retryDiagnostics)
      if (recovery.retryReason === ProviderRetryReason.Size) {
        Object.assign(e, { failureSummary: 'The request exceeded the provider transport size limit.' })
      }
    }
    logAttempt(e instanceof Error ? e.name : 'failed', e)
    removeCallerAbortListener()
    if (timeoutHandle) {
      clearTimeout(timeoutHandle)
    }
    clearStreamStallTimeout()
    rejectStreamStall = null
    if (completionParams.cancellationSignal?.aborted) {
      // Allow transport cleanup, but a provider ignoring abort must not prevent
      // Leon from saving task progress and releasing the caller.
      let cleanupTimer: NodeJS.Timeout | undefined

      try {
        await Promise.race([
          rawResultPromise.catch(() => undefined),
          new Promise<void>((resolve) => {
            cleanupTimer = setTimeout(resolve, PROVIDER_CANCELLATION_CLEANUP_TIMEOUT_MS)
          })
        ])
      } finally {
        clearTimeout(cleanupTimer)
      }
    }
    completionParams.cancellationSignal?.throwIfAborted()

    LogHelper.title('LLM Provider')
    LogHelper.error(
      `Error to complete prompt (${attemptId}): ${formatPromptErrorForLog(e)}`
    )
    LogHelper.timeEnd(measureExecutionTimeLabel)

    if (recovery.params) {
      abortController.abort()
      if (recovery.retryReason === ProviderRetryReason.Connection) {
        const attempt = recovery.params.connectionRetryAttempt!
        await completionParams.onConnectionRetry?.({
          attempt,
          maxRetries: attempt + recovery.params.connectionErrorRetries!,
          delayMs: recovery.delayMs,
          failureMessage: describeProviderConnectionFailure({
            provider: providerName,
            connectionErrorCode: getConnectionErrorCode(e)
          })
        })
      }
      if (recovery.delayMs > 0) {
        await waitForRetry(recovery.delayMs, completionParams.cancellationSignal ?? completionParams.signal)
      }
      completionParams.cancellationSignal?.throwIfAborted()
      const timeout = completionParams.getRetryTimeout?.(recovery.params.timeout ?? 0)
        ?? recovery.params.timeout

      if (timeout === undefined || timeout > 0) {
        LogHelper.warning(recovery.message!)
        return retry({ ...recovery.params, ...(timeout !== undefined ? { timeout } : {}) })
      }
    }

    if (trackProviderErrors) {
      const apiErrorDetails = buildProviderErrorDetails(e)
      const statusLike =
        e && typeof e === 'object' && 'statusCode' in e
          ? (e as { statusCode?: unknown }).statusCode
          : undefined

      reportError(
        buildProviderErrorMessage(
          providerName,
          statusLike !== undefined
            ? `${formatPromptErrorForLog(e)} (statusCode=${String(
                statusLike
              )})`
            : formatPromptErrorForLog(e),
          apiErrorDetails,
          isRemoteProvider
        ),
        true
      )
    }

    return null
  }

  const effectiveMaxTokens = rawResult && typeof rawResult === 'object' &&
    'effectiveMaxTokens' in rawResult && typeof rawResult.effectiveMaxTokens === 'number'
    ? rawResult.effectiveMaxTokens
    : undefined
  let usedInputTokens = 0
  let usedOutputTokens = 0
  let generationDurationMs = 0
  let providerDecodeDurationMs: number | undefined
  let providerTokensPerSecond: number | undefined
  let toolCalls: OpenAIToolCall[] | undefined
  let reasoning: string | undefined
  let reasoningItems: ProviderReasoningItem[] | undefined
  let compactionContext: ProviderCompactionContext | undefined
  let providerMessage: ProviderMessageMetadata | undefined
  let finishReason: string | undefined

  // Normalize the completion result according to the provider.
  let remoteRawData: unknown = null
  let shouldUseRemoteStreaming = false

  try {
    remoteRawData =
      isRemoteProvider &&
      rawResult &&
      typeof rawResult === 'object' &&
      'data' in (rawResult as Record<string, unknown>)
        ? (rawResult as AxiosResponse).data
        : null
    const remoteStreamCandidate =
      remoteRawData !== null ? remoteRawData : rawResult
    const providerReturnedStream =
      isRemoteProvider && isReadableStream(remoteStreamCandidate)
    shouldUseRemoteStreaming =
      isRemoteProvider && shouldStreamOutput && providerReturnedStream

    if (
      isRemoteProvider &&
      shouldStreamOutput &&
      !providerReturnedStream &&
      !hasStartedStreaming
    ) {
      LogHelper.title('LLM Provider')
      LogHelper.debug(
        `Streaming requested but provider returned non-stream payload; falling back to non-stream normalization (type=${typeof remoteStreamCandidate})`
      )
    }

    const policy = getProviderPolicy(providerName)
    let normalized: NormalizedCompletionResult

    if (shouldUseRemoteStreaming) {
      const streamResponse =
        remoteRawData !== null
          ? (rawResult as AxiosResponse)
          : ({
              data: remoteStreamCandidate
            } as AxiosResponse)
      resetStreamStallTimeout()
      normalized = (await Promise.race([
        normalizeStreamingCompletionResult(
          streamResponse,
          completionParamsWithAbort,
          providerName
        ),
        streamStallTimeoutPromise,
        callerAbortPromise
      ])) as NormalizedCompletionResult
    } else {
      const response = rawResult as AxiosResponse
      const usesResponses = policy.supportsResponses &&
        !Array.isArray(parseProviderResponseData(response.data)['choices'])

      normalized = usesResponses
        ? normalizeCompletionResultForOpenAIResponsesProvider(response)
        : normalizeCompletionResultForOpenAICompatibleProvider(response)
    }

    rawResult = normalized.rawResult
    accounting = normalized.accounting
    usedInputTokens = normalized.usedInputTokens
    usedOutputTokens = normalized.usedOutputTokens
    providerDecodeDurationMs = normalized.providerDecodeDurationMs
    providerTokensPerSecond = normalized.providerTokensPerSecond
    generationDurationMs =
      normalized.generationDurationMs ??
      Math.max(Date.now() - (generationStartedAt ?? completionStartedAt), 0)
    toolCalls = normalized.toolCalls
    reasoning = normalized.reasoning
    reasoningItems = normalized.reasoningItems
    compactionContext = normalized.compactionContext
    providerMessage = normalized.providerMessage
    finishReason = normalized.finishReason

    rawResultString = typeof rawResult === 'string'
      ? cleanUpResult(policy.cleanOutput?.(rawResult, completionParams) ?? rawResult)
      : rawResult as string

    if (reasoning && reasoning.trim()) {
      LogHelper.title('LLM Provider')
      LogHelper.debug(`Reasoning:\n${truncateForLog(reasoning)}`)

      if (!shouldUseRemoteStreaming && !hasStartedStreaming) {
        completionParams.onReasoningToken?.(reasoning)
      }
    }
  } catch (e) {
    removeCallerAbortListener()
    clearStreamStallTimeout()
    rejectStreamStall = null
    attachProviderFailureDiagnostics(e, activity.snapshot(), callerAbortSignal?.aborted)
    logAttempt('failed', e)
    completionParams.cancellationSignal?.throwIfAborted()
    LogHelper.title('LLM Provider')
    LogHelper.error(`Failed to normalize completion result (${attemptId}): ${String(e)}`)
    LogHelper.timeEnd(measureExecutionTimeLabel)

    return null
  }
  removeCallerAbortListener()
  clearStreamStallTimeout()
  rejectStreamStall = null

  if (promptCache && usedInputTokens > 0) {
    promptCache = {
      ...promptCache,
      inputTokens: usedInputTokens,
      ...(accounting?.cachedInputTokens !== undefined
        ? { cachedInputTokens: accounting.cachedInputTokens }
        : {})
    }
  }
  if (!activity.snapshot().providerCompleted) {
    activity.observe({ type: 'finish', requestAccepted: true, providerCompleted: true })
  }
  // Guard against silent empty provider responses which otherwise trigger
  // an unnecessary planning fallback and double latency.
  const isSuspiciousEmptyRemoteResult =
    isRemoteProvider &&
    !isJSONMode &&
    (!rawResultString || rawResultString.trim() === '') &&
    !toolCalls &&
    usedInputTokens === 0 &&
    usedOutputTokens === 0

  if (isSuspiciousEmptyRemoteResult) {
    logAttempt('failed', new InferenceDiagnosticError('Provider returned an empty completion', 'empty_response'))
    const remainingRetries = completionParams.maxRetries ?? 0
    const providerPayloadSnippet =
      remoteRawData !== null
        ? truncateForLog(safeSerialize(remoteRawData))
        : ''

    LogHelper.title('LLM Provider')
    LogHelper.warning(
      `Received empty completion payload (${attemptId}) from "${providerName}".${providerPayloadSnippet ? ` Payload: ${providerPayloadSnippet}` : ''}`
    )

    if (remainingRetries > 0) {
      await waitForRetry(EMPTY_COMPLETION_RETRY_DELAY_MS)
      return retry({
        ...completionParams,
        maxRetries: remainingRetries - 1
      })
    }

    if (trackProviderErrors) {
      reportError(
        buildProviderErrorMessage(
          providerName,
          'Provider returned an empty completion payload (no text, no tool call, no token usage)',
          providerPayloadSnippet,
          isRemoteProvider
        )
      )
    }
    return null
  }

  logAttempt('completed')
  LogHelper.title('LLM Provider')
  LogHelper.timeEnd(measureExecutionTimeLabel)

  return {
    dutyType: completionParams.dutyType,
    systemPrompt: completionParams.systemPrompt,
    temperature: completionParams.temperature,
    input:
      typeof promptOrChatHistory === 'string'
        ? promptOrChatHistory
        : safeSerialize(promptOrChatHistory),
    output: parseCompletionOutput(rawResultString, isJSONMode, completionParams),
    data: completionParams.data,
    maxTokens: completionParams.maxTokens,
    ...(effectiveMaxTokens !== undefined ? { effectiveMaxTokens } : {}),
    ...(typeof completionParams.thoughtTokensBudget === 'number'
      ? { thoughtTokensBudget: completionParams.thoughtTokensBudget }
      : {}),
    // Current used context size
    accounting,
    usedInputTokens,
    usedOutputTokens,
    generationDurationMs,
    ...(firstTokenAt !== undefined ? { firstTokenAt } : {}),
    ...(providerDecodeDurationMs ? { providerDecodeDurationMs } : {}),
    ...(providerTokensPerSecond ? { providerTokensPerSecond } : {}),
    ...(reasoning ? { reasoning } : {}),
    ...(reasoningItems?.length ? { reasoningItems } : {}),
    ...(compactionContext ? { compactionContext } : {}),
    ...(providerMessage ? { providerMessage } : {}),
    ...(finishReason ? { finishReason } : {}),
    ...(toolCalls ? { toolCalls } : {})
  }
}
