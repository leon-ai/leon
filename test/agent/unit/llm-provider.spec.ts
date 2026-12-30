import path from 'node:path'
import { Readable } from 'node:stream'

import { APICallError } from '@ai-sdk/provider'
import type { AxiosResponse } from 'axios'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { CONFIG_MANAGER } from '@/config'
import { LogHelper } from '@/helpers/log-helper'
import { CONFIG_STATE } from '@/core/config-states/config-state'
import { prepareCompletionRequest } from '@/core/llm-manager/llm-provider/llm-provider-request'
import { FileHelper } from '@/helpers/file-helper'
import { getModelAccountCredentials } from '@/core/llm-manager/llm-accounts'

import LLMProvider from '@/core/llm-manager/llm-provider'
import LlamaCPPLLMProvider from '@/core/llm-manager/llm-providers/llamacpp/llamacpp-llm-provider'
import { normalizeStreamingCompletionResult } from '@/core/llm-manager/llm-provider/llm-provider-stream'
import {
  attachProviderFailureDiagnostics,
  formatPromptErrorForLog,
  getCompletionFailureKind,
  getProviderFailureReason,
  prepareCompletionRetry
} from '@/core/llm-manager/llm-provider/llm-provider-errors'
import { classifyInferenceFailure } from '@/core/turn-lifecycle/observability/failure'
import { ProviderRequestActivity } from '@/core/llm-manager/llm-provider/provider-request-activity'
import { CompletionFailureKind, InferencePurpose, LLMDuties, LLMProviders, ProviderConnectionErrorCode, type CompletionParams } from '@/core/llm-manager/types'
import { appendInferenceUsage } from '@/core/llm-manager/llm-usage/usage-ledger'
import { LocalInferenceScheduler, LocalInferencePriority } from '@/core/llm-manager/local-inference-scheduler'

vi.mock('@/core/llm-manager/llm-usage/usage-ledger', () => ({
  appendInferenceUsage: vi.fn().mockResolvedValue(undefined)
}))

const celerisTarget = {
  provider: 'celeris',
  model: 'celeris-1',
  label: 'celeris/celeris-1',
  isLocal: false,
  isEnabled: true,
  isResolved: true
}

vi.mock('@/core/config-states/config-state', () => ({
  CONFIG_STATE: {
    getModelState: vi.fn(() => ({
      getAgentProvider: vi.fn(() => celerisTarget.provider),
      getWorkflowProvider: vi.fn(() => 'celeris'),
      getAgentTarget: vi.fn(() => celerisTarget),
      getWorkflowTarget: vi.fn(() => celerisTarget)
    })),
    getModelSettingsState: vi.fn(() => ({
      getSettings: vi.fn(() => ({
        reasoning: 'auto',
        speed: 'auto'
      }))
    })),
    getRoutingModeState: vi.fn(() => ({ getRoutingMode: (): string => 'agent' }))
  }
}))

vi.mock('@/core/llm-manager/llm-accounts', () => ({
  getModelAccountCredentials: vi.fn()
}))

vi.mock('@/core', () => ({
  BRAIN: {
    wernicke: vi.fn((text: string) => text)
  }
}))

vi.mock('@/core/profile-runtime/profile-context', () => ({
  getActiveProfileName: vi.fn(() => 'test')
}))

vi.mock('@/helpers/log-helper', () => ({
  LogHelper: {
    title: vi.fn(),
    success: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    time: vi.fn(),
    timeEnd: vi.fn()
  }
}))

interface LLMProviderTestState {
  agentLLMProvider: {
    modelName: string
    transport?: 'http' | 'websocket'
    runChatCompletion: ReturnType<typeof vi.fn>
  }
  agentLLMProviderTargetLabel: string
}

describe('LLMProvider', () => {
  it('measures compaction intervals without double-counting repeated starts or later delivery', () => {
    vi.useFakeTimers({ toFake: ['Date'] })

    try {
      vi.setSystemTime(0)
      const activity = new ProviderRequestActivity()
      expect(activity.snapshot().compactionDurationMs).toBeUndefined()

      vi.setSystemTime(100)
      activity.observe({ type: 'compaction-start' })
      vi.setSystemTime(200)
      activity.observe({ type: 'compaction-start' })
      vi.setSystemTime(350)
      activity.observe({ type: 'compaction-end' })
      activity.observe({ type: 'compaction-end' })
      expect(activity.snapshot()).toMatchObject({
        firstCompactionMs: 100, compactionCount: 1, compactionDurationMs: 250
      })

      vi.setSystemTime(500)
      activity.observe({ type: 'compaction-start' })
      vi.setSystemTime(700)
      const interrupted = new Error('Interrupted')
      attachProviderFailureDiagnostics(interrupted, activity.snapshot())
      expect(formatPromptErrorForLog(interrupted)).toContain('"compactionDurationMs":450')
      expect(activity.snapshot()).toMatchObject({
        compactionCount: 2, compactionDurationMs: 450
      })

      vi.setSystemTime(750)
      activity.observe({ type: 'provider-event', providerCompleted: true })
      vi.setSystemTime(1_000)
      activity.observe({ type: 'finish' })
      expect(activity.snapshot()).toMatchObject({
        firstCompactionMs: 100, compactionCount: 2, compactionDurationMs: 500
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('releases foreground priority when execution or delivery fails', async () => {
    const manager = new LLMProvider()
    const state = manager as unknown as LLMProviderTestState
    const release = vi.fn()
    const beginForegroundTurn = vi.fn(() => release)
    state.agentLLMProvider = Object.assign({
      modelName: 'celeris-1', runChatCompletion: vi.fn()
    }, { beginForegroundTurn })
    state.agentLLMProviderTargetLabel = celerisTarget.label
    const reason = new Error('Delivery failed')

    await expect(manager.runForegroundTurn(async () => {
      throw reason
    })).rejects.toBe(reason)
    expect(beginForegroundTurn).toHaveBeenCalledOnce()
    expect(release).toHaveBeenCalledOnce()
  })

  it('keeps the local slot available for a follow-up and resumes background work after idle', async () => {
    vi.useFakeTimers()
    try {
      const scheduler = new LocalInferenceScheduler()
      const graceMs = 12_000
      const endFirst = scheduler.beginForegroundTurn(graceMs)
      const releaseFirst = await scheduler.acquire(LocalInferencePriority.Foreground)
      const runBackground = vi.fn((release: () => void) => release())
      const background = scheduler.acquire(LocalInferencePriority.Background).then(runBackground)
      releaseFirst()
      endFirst()

      await vi.advanceTimersByTimeAsync(graceMs / 2)
      expect(runBackground).not.toHaveBeenCalled()
      const endFollowup = scheduler.beginForegroundTurn(graceMs)
      const releaseFollowup = await scheduler.acquire(LocalInferencePriority.Foreground)
      await vi.advanceTimersByTimeAsync(graceMs / 2)
      releaseFollowup()
      endFollowup()

      await vi.advanceTimersByTimeAsync(graceMs - 1)
      expect(runBackground).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      await background
      expect(runBackground).toHaveBeenCalledOnce()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('starts the inference timeout only after acquiring a local slot', async () => {
    vi.useFakeTimers()
    try {
      const manager = new LLMProvider()
      const state = manager as unknown as LLMProviderTestState
      const gate = Promise.withResolvers<() => void>()
      const release = vi.fn()
      const runChatCompletion = vi.fn().mockResolvedValue({ data: {
        choices: [{ message: { content: 'Ready' } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 }
      } })
      state.agentLLMProvider = Object.assign({ modelName: 'celeris-1', runChatCompletion }, {
        acquireInference: () => gate.promise
      })
      state.agentLLMProviderTargetLabel = celerisTarget.label
      const pending = manager.prompt('Respond.', {
        dutyType: LLMDuties.ReAct, timeout: 10, maxRetries: 0
      })

      await vi.advanceTimersByTimeAsync(1_000)
      expect(runChatCompletion).not.toHaveBeenCalled()
      gate.resolve(release)
      expect((await pending)?.output).toBe('Ready')
      expect(release).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports the conversation provider for background inference', async () => {
    const manager = new LLMProvider()
    const modelState = CONFIG_STATE.getModelState()
    const target = {
      ...celerisTarget, provider: LLMProviders.LlamaCPP, model: 'local.gguf',
      label: 'llamacpp/local.gguf', isLocal: true
    }
    const onAttempt = vi.fn()
    vi.mocked(modelState.getWorkflowTarget).mockReturnValue(target)
    Object.assign(manager, {
      workflowLLMProviderTargetLabel: target.label,
      workflowLLMProvider: {
        modelName: target.model,
        runChatCompletion: vi.fn().mockResolvedValue({
          data: { choices: [{ message: { content: 'Ready' } }] }
        })
      }
    })

    await vi.mocked(CONFIG_STATE.getModelState).withImplementation(() => modelState, () =>
      manager.prompt('Respond.', {
        dutyType: LLMDuties.Inference, usagePurpose: InferencePurpose.Experience, onAttempt
      }))

    expect(onAttempt).toHaveBeenCalledWith(expect.objectContaining({
      provider: LLMProviders.LlamaCPP, model: target.model, outcome: 'completed'
    }))
  })

  it.each([true, false])('renews the local inference wait only during prompt progress (finishes=%s)', async (finishes) => {
    vi.useFakeTimers()
    try {
      const manager = new LLMProvider()
      const state = manager as unknown as LLMProviderTestState
      const modelState = CONFIG_STATE.getModelState()
      const target = {
        ...celerisTarget, provider: LLMProviders.LlamaCPP, model: 'local.gguf',
        label: 'llamacpp/local.gguf', isLocal: true
      }
      vi.mocked(modelState.getAgentTarget).mockReturnValue(target)
      state.agentLLMProviderTargetLabel = target.label
      const onAttempt = vi.fn()
      let params!: CompletionParams
      let finish!: (result: unknown) => void
      state.agentLLMProvider = {
        modelName: target.model,
        runChatCompletion: vi.fn((_prompt, input: CompletionParams) => {
          params = input
          return new Promise((resolve) => { finish = resolve })
        })
      }

      await vi.mocked(CONFIG_STATE.getModelState).withImplementation(() => modelState, async () => {
        const pending = manager.prompt('Review the records.', {
          dutyType: LLMDuties.ReAct, shouldStream: true, timeout: 1_000,
          maxRetries: 0, cancellationSignal: new AbortController().signal, onAttempt
        })

        await vi.advanceTimersByTimeAsync(800)
        params.onStreamEvent?.({ type: 'prompt-processing-progress', requestAccepted: true })
        await vi.advanceTimersByTimeAsync(700)
        expect(params.signal?.aborted).toBe(false)

        if (finishes) {
          params.onToken?.('Ready')
          finish({ data: { choices: [{ message: { content: 'Ready' } }] } })
          expect((await pending)?.output).toBe('Ready')
          expect(onAttempt).toHaveBeenCalledWith(expect.objectContaining({
            outcome: 'completed', generationStartMs: 1_500
          }))
        } else {
          params.onStreamEvent?.({ type: 'transport-heartbeat' })
          await vi.advanceTimersByTimeAsync(300)
          expect(params.signal?.aborted).toBe(true)
          expect(await pending).toBeNull()
        }
        expect(vi.getTimerCount()).toBe(0)
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('releases a local permit before retrying an empty response', async () => {
    vi.useFakeTimers()
    try {
      const manager = new LLMProvider()
      const state = manager as unknown as LLMProviderTestState
      const scheduler = new LocalInferenceScheduler()
      const acquireInference = vi.fn(() => scheduler.acquire(LocalInferencePriority.Foreground))
      const runChatCompletion = vi.fn()
        .mockResolvedValueOnce({ data: { choices: [{ message: { content: '' } }] } })
        .mockResolvedValueOnce({ data: {
          choices: [{ message: { content: 'Recovered' } }],
          usage: { prompt_tokens: 1, completion_tokens: 1 }
        } })
      state.agentLLMProvider = Object.assign({ modelName: 'celeris-1', runChatCompletion }, { acquireInference })
      state.agentLLMProviderTargetLabel = celerisTarget.label
      const pending = manager.prompt('Respond.', { dutyType: LLMDuties.ReAct, maxRetries: 1 })

      await vi.runAllTimersAsync()
      expect((await pending)?.output).toBe('Recovered')
      expect(acquireInference).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps provider progress separate from transport activity and retains bounded failure evidence', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(1_000)
      const activity = new ProviderRequestActivity()
      activity.observe({ type: 'request-uploaded', requestBytes: 42, uploadDurationMs: 10 })
      activity.observe({ type: 'transport-activity' })
      expect(activity.snapshot().providerEventCount).toBe(0)
      expect(activity.snapshot().requestAcceptedMs).toBeUndefined()
      vi.setSystemTime(4_000)
      activity.observe({ type: 'provider-event', providerEventType: 'request.accepted', responseId: 'response-1', requestAccepted: true })
      vi.setSystemTime(6_000)
      activity.observe(Object.assign({ type: 'provider-event', providerEventType: 'tool.running' }, {
        prompt: 'private prompt', image: 'private image data', authorization: 'private credentials'
      }))
      vi.setSystemTime(9_000)
      activity.observe({ type: 'transport-activity' })
      const error = Object.assign(new Error('Connection ended'), { closeCode: 1_006, pongCount: 7 })
      attachProviderFailureDiagnostics(error, activity.snapshot())

      expect(error).toMatchObject({
        responseId: 'response-1', requestAcceptedMs: 3_000,
        firstProviderEventMs: 3_000, lastProviderEventMs: 5_000,
        lastProviderEvent: 'tool.running', providerIdleMs: 3_000,
        providerEventCount: 2, providerCompleted: false, pongCount: 7,
        failureSummary: expect.stringContaining('accepted the request')
      })
      const details = formatPromptErrorForLog(error)
      expect(details).not.toContain('private')
      expect(details).not.toContain('local network instability')
      expect(activity.snapshot(true).recentProviderEvents).toEqual([
        { type: 'request.accepted', elapsedMs: 3_000 },
        { type: 'tool.running', elapsedMs: 5_000 }
      ])
      expect(JSON.stringify(activity.snapshot(true))).not.toContain('private')

      for (let index = 0; index < 20; index++) {
        vi.setSystemTime(10_000 + index)
        activity.observe({
          type: 'provider-event',
          providerEventType: index % 2 === 0 ? 'tool.started' : 'tool.completed'
        })
      }
      expect(activity.snapshot(true).recentProviderEvents).toHaveLength(8)
      expect(activity.snapshot(true).recentProviderEvents?.at(-1)).toEqual({
        type: 'tool.completed', elapsedMs: 9_019
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('distinguishes completed provider work from delivery failures and preserves cancellation reasons', () => {
    const activity = new ProviderRequestActivity()
    activity.observe({ type: 'finish', requestAccepted: true, providerCompleted: true })
    const failed = new Error('Delivery failed')
    attachProviderFailureDiagnostics(failed, activity.snapshot())
    expect(failed).toMatchObject({ failureSummary: expect.stringContaining('reported completion') })
    const cancelled = new Error('Owner canceled')
    attachProviderFailureDiagnostics(cancelled, activity.snapshot(), true)
    expect(cancelled).not.toHaveProperty('failureSummary')
  })

  it.each([InferencePurpose.Experience, InferencePurpose.Memory])(
    'reserves the output budget for structured %s extraction on supported models',
    (usagePurpose) => {
      const params: CompletionParams = {
        dutyType: LLMDuties.Inference, usagePurpose,
        systemPrompt: '', data: { type: 'object' }
      }
      prepareCompletionRequest(params, LLMProviders.DeepSeek, {
        ...celerisTarget, provider: LLMProviders.DeepSeek, model: 'deepseek-flash'
      })
      expect(params).toMatchObject({ reasoningMode: 'off', reasoningEffort: 'none', disableThinking: true })
    }
  )

  it.each([InferencePurpose.Memory, InferencePurpose.SelfModel, InferencePurpose.Experience])('uses supported low reasoning for %s maintenance despite owner high reasoning', (usagePurpose) => {
    vi.spyOn(CONFIG_STATE, 'getModelSettingsState').mockReturnValueOnce({
      getSettings: () => ({ reasoning: 'high', speed: 'fast' })
    } as ReturnType<typeof CONFIG_STATE.getModelSettingsState>)
    const params: CompletionParams = {
      dutyType: LLMDuties.Inference, usagePurpose, systemPrompt: '', data: { type: 'object' },
      thoughtTokensBudget: 96, reasoningUseDefaultEffort: true
    }

    prepareCompletionRequest(params, LLMProviders.OpenAI, {
      ...celerisTarget, provider: LLMProviders.OpenAI, model: 'gpt-6.1-sol'
    })

    expect(params.reasoningMode).toBe('on')
    expect(params.reasoningEffort).toBe('low')
    expect(params.reasoningUseDefaultEffort).toBeUndefined()
    expect(params.thoughtTokensBudget).toBe(96)
    expect(params.serviceTier).toBe('priority')
  })

  it.each([
    { provider: LLMProviders.LlamaCPP, model: 'local.gguf', isLocal: true },
    { provider: LLMProviders.OpenAI, model: 'gpt-6.1-sol', isLocal: false }
  ])('uses $provider defaults for Pulse planning and review', (target) => {
    const params: CompletionParams = {
      dutyType: LLMDuties.Inference,
      usagePurpose: InferencePurpose.PulsePlanning,
      systemPrompt: ''
    }

    prepareCompletionRequest(params, target.provider, { ...celerisTarget, ...target })

    expect(params.maxTokens).toBeUndefined()
    expect(params.disableThinking).toBeUndefined()
    expect(params.reasoningEffort).toBeUndefined()
  })

  it.each([{ disableThinking: true }, { reasoningMode: 'off' as const }])('preserves explicit non-thinking maintenance settings: %j', (override) => {
    const params: CompletionParams = {
      dutyType: LLMDuties.Inference, usagePurpose: InferencePurpose.Memory,
      systemPrompt: '', ...override
    }

    prepareCompletionRequest(params, LLMProviders.OpenAI, {
      ...celerisTarget, provider: LLMProviders.OpenAI, model: 'gpt-6.1-sol'
    })

    expect(params.reasoningEffort).not.toBe('low')
    expect(params).toMatchObject(override)
  })

  it.each([
    { dutyType: LLMDuties.ReAct, usagePurpose: InferencePurpose.Pulse, model: 'gpt-6.1-sol' },
    { dutyType: LLMDuties.Inference, usagePurpose: InferencePurpose.PulsePlanning, model: 'gpt-6.1-sol' },
    { dutyType: LLMDuties.Inference, usagePurpose: InferencePurpose.PulseReaction, model: 'gpt-6.1-sol' },
    { dutyType: LLMDuties.Inference, usagePurpose: InferencePurpose.ProviderTool, model: 'gpt-6.1-sol' },
    { dutyType: LLMDuties.Inference, usagePurpose: InferencePurpose.Memory, model: 'uncatalogued-model' }
  ])('preserves owner reasoning outside supported maintenance requests: %j', ({ dutyType, usagePurpose, model }) => {
    vi.spyOn(CONFIG_STATE, 'getModelSettingsState').mockReturnValueOnce({
      getSettings: () => ({ reasoning: 'high', speed: 'auto' })
    } as ReturnType<typeof CONFIG_STATE.getModelSettingsState>)
    const params: CompletionParams = { dutyType, usagePurpose, systemPrompt: '' }

    prepareCompletionRequest(params, LLMProviders.OpenAI, {
      ...celerisTarget, provider: LLMProviders.OpenAI, model
    })

    expect(params.reasoningEffort).toBe('high')
  })

  it.each([false, true])('logs nested stream diagnostics without request metadata (aggregate=%s)', (aggregate) => {
    const cause = Object.assign(new Error('The provider socket closed.'), {
      closeCode: 1_011,
      closeReason: 'Upstream failure',
      code: 'upstream_error',
      statusCode: 502
    })
    const error = Object.assign(new Error('Failed to process successful response', {
      cause: aggregate ? new AggregateError([cause], 'Stream failed') : cause
    }), {
      statusCode: 200,
      requestBodyValues: { input: 'private prompt' },
      responseHeaders: { authorization: 'private credential' }
    })
    const output = formatPromptErrorForLog(error)

    expect(output).toContain('Failed to process successful response')
    expect(output).toContain('The provider socket closed.')
    expect(output).toContain('"closeCode":1011')
    expect(output).toContain('"closeReason":"Upstream failure"')
    expect(output).toContain('"code":"upstream_error"')
    expect(output).toContain('"statusCode":502')
    expect(output).not.toContain('private prompt')
    expect(output).not.toContain('private credential')
  })

  it('bounds and redacts diagnostics with circular causes', () => {
    const error = Object.assign(new Error('Authorization: Bearer private-credential'), {
      cause: {} as unknown
    })
    error.cause = error
    const output = formatPromptErrorForLog(error)

    expect(output).not.toContain('private-credential')
    expect(output).toContain('[truncated]')
    expect(formatPromptErrorForLog(new Error('x'.repeat(8_000))).length)
      .toBeLessThan(4_100)
  })

  it('limits owner-facing diagnostics to a bounded, redacted provider message', () => {
    const message = `Access denied for Bearer private-credential. ${'x'.repeat(2_000)}`
    const error = new APICallError({
      message: 'Bad Request',
      statusCode: 400,
      url: 'https://example.com',
      requestBodyValues: { input: 'private prompt' },
      responseBody: JSON.stringify({ error: { message }, metadata: 'private metadata' })
    })
    const reason = getProviderFailureReason(error)

    expect(reason).toMatch(/^Access denied for Bearer \[REDACTED_SECRET\]/)
    expect(reason!.length).toBeLessThan(message.length)
    expect(reason).not.toContain('private')
    expect(getProviderFailureReason(new Error('Invalid model output: private prompt'))).toBeUndefined()
  })

  it.each([
    ...Object.values(LLMProviders).flatMap((provider) => [
      { provider, status: 400, streamedError: false },
      { provider, status: 401, streamedError: false }
    ]),
    { provider: LLMProviders.Celeris, status: 200, streamedError: true }
  ])('retains the reason for a rejected $provider agent request (HTTP $status)', async ({
    provider, status, streamedError
  }) => {
    const manager = new LLMProvider()
    const onAttempt = vi.fn()
    const message = 'Your credit balance is too low. Purchase credits to continue.'
    const error = { type: 'invalid_request_error', message, code: 'payment_required', param: '' }
    const body = provider === LLMProviders.Cerebras ? error : { type: 'error', error }
    const response = streamedError
      ? new Response(`data: ${JSON.stringify({ error })}\n\n`, {
          headers: { 'content-type': 'text/event-stream' }
        })
      : status === 401
        ? new Response(null, { status })
        : Response.json(body, { status })
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response)

    celerisTarget.provider = provider
    vi.mocked(getModelAccountCredentials).mockResolvedValueOnce({ api_key: 'fixture' })
    vi.spyOn(CONFIG_MANAGER, 'getProviderAPIKey').mockReturnValue('fixture')
    vi.spyOn(CONFIG_MANAGER, 'getProviderBaseURL').mockReturnValue('')
    // Load the configured adapter from source, with the local model already running.
    vi.spyOn(FileHelper, 'dynamicImportFromFile').mockImplementation((file) =>
      import(`../../../server/src/core/llm-manager/llm-providers/${path.basename(path.dirname(file))}/${path.basename(file, '.js')}.ts`)
    )
    vi.spyOn(LlamaCPPLLMProvider.prototype as unknown as {
      ensureServerReady(): Promise<void>
    }, 'ensureServerReady').mockResolvedValue()

    try {
      const result = await manager.prompt([{ role: 'user', content: 'Continue.' }], {
        dutyType: LLMDuties.ReAct,
        shouldStream: true,
        responseTransport: 'http',
        tools: [],
        maxRetries: 0,
        remoteProviderErrorRetries: 0,
        onAttempt
      })

      expect(fetch).toHaveBeenCalledOnce()
      expect(result).toBeNull()
      expect(onAttempt.mock.calls.at(-1)?.[0]).toMatchObject({
        provider, providerErrorReason: status === 401 ? 'HTTP 401 Unauthorized' : message
      })
    } finally {
      manager.dispose()
    }
  })

  it.each(['http', 'websocket'] as const)(
    'reports the selected %s transport before a connection opens',
    async (transport) => {
      const onAttempt = vi.fn()
      const manager = new LLMProvider()
      const state = manager as unknown as LLMProviderTestState

      state.agentLLMProvider = {
        modelName: 'test-model',
        transport,
        runChatCompletion: vi.fn().mockRejectedValue(new Error('Connection failed'))
      }
      celerisTarget.provider = LLMProviders.OpenAI
      state.agentLLMProviderTargetLabel = celerisTarget.label

      await manager.prompt('Continue.', {
        dutyType: LLMDuties.ReAct,
        shouldStream: true,
        maxRetries: 0,
        remoteProviderErrorRetries: 0,
        onAttempt
      })

      expect(onAttempt.mock.calls.map(([timing]) => timing.transport)).toEqual([
        transport,
        transport
      ])
      expect(onAttempt.mock.calls.at(-1)?.[0]).toMatchObject({
        outcome: 'Error',
        requestDispatchMs: undefined,
        responseHeadersMs: undefined,
        firstByteMs: undefined
      })
    }
  )

  it.each([
    { metadata: { statusCode: 503 }, kind: CompletionFailureKind.Unavailable },
    { metadata: { response: { status: 429 } }, kind: CompletionFailureKind.Unavailable },
    { metadata: { statusCode: 400, data: { error: { code: 'context_length_exceeded' } } }, kind: CompletionFailureKind.Context },
    { metadata: { statusCode: 400, data: { error: { param: 'context_management' } } }, kind: CompletionFailureKind.Context },
    { metadata: { statusCode: 401 }, kind: CompletionFailureKind.Provider }
  ])('preserves structured $kind failures through provider wrappers', async ({ metadata, kind }) => {
    const onAttempt = vi.fn()
    const manager = new LLMProvider()
    const state = manager as unknown as LLMProviderTestState
    state.agentLLMProvider = {
      modelName: 'celeris-1',
      runChatCompletion: vi.fn().mockRejectedValue(new Error('Request failed', {
        cause: metadata
      }))
    }
    state.agentLLMProviderTargetLabel = celerisTarget.label

    const result = await manager.prompt('Continue the task.', {
      dutyType: LLMDuties.ReAct,
      maxRetries: 0,
      remoteProviderErrorRetries: 0,
      onAttempt
    })

    expect(result).toBeNull()
    expect(onAttempt.mock.calls.at(-1)?.[0]).toMatchObject({ failureKind: kind })
    expect(state.agentLLMProvider.runChatCompletion).toHaveBeenCalledOnce()
  })

  it('releases cancellation after bounded cleanup when the provider ignores abort', async () => {
    vi.useFakeTimers()

    try {
      const controller = new AbortController()
      const onToken = vi.fn()
      const onToolCall = vi.fn()
      let params!: CompletionParams
      const runChatCompletion = vi.fn((_prompt, input: CompletionParams) => {
        params = input
        return new Promise(() => {})
      })
      const manager = new LLMProvider()
      const state = manager as unknown as LLMProviderTestState
      state.agentLLMProvider = { modelName: 'celeris-1', runChatCompletion }
      state.agentLLMProviderTargetLabel = celerisTarget.label
      const pending = manager.prompt('Choose an action', {
        dutyType: LLMDuties.ReAct,
        systemPrompt: '',
        cancellationSignal: controller.signal,
        onToken,
        onToolCall
      }).then(() => null, (error) => error)

      await vi.advanceTimersByTimeAsync(0)
      const reason = new Error('Owner canceled')
      controller.abort(reason)
      await vi.advanceTimersByTimeAsync(1_000)

      expect(await pending).toBe(reason)
      params.onToken?.('Late output')
      params.onToolCall?.({
        id: 'late-call',
        type: 'function',
        function: { name: 'read_file', arguments: '{}' }
      })
      expect(onToken).not.toHaveBeenCalled()
      expect(onToolCall).not.toHaveBeenCalled()
      expect(runChatCompletion).toHaveBeenCalledOnce()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('waits for canceled provider cleanup before releasing the caller', async () => {
    const controller = new AbortController()
    const onAttempt = vi.fn()
    let finish!: () => void
    let entered!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    const runChatCompletion = vi.fn(async (_prompt, params) => {
      entered()
      await new Promise<void>((resolve) => {
        finish = resolve
      })
      expect(params.signal.aborted).toBe(true)
      throw controller.signal.reason
    })
    const manager = new LLMProvider()
    const state = manager as unknown as LLMProviderTestState
    state.agentLLMProvider = { modelName: 'celeris-1', runChatCompletion }
    state.agentLLMProviderTargetLabel = celerisTarget.label
    let settled = false
    const pending = manager
      .prompt('Choose an action', {
        dutyType: LLMDuties.ReAct,
        systemPrompt: '',
        shouldStream: false,
        onAttempt,
        cancellationSignal: controller.signal
      })
      .catch((error) => {
        settled = true
        return error
      })

    await started
    controller.abort()
    await Promise.resolve()
    await Promise.resolve()
    expect(settled).toBe(false)
    finish()
    expect(await pending).toBe(controller.signal.reason)
    const attempt = onAttempt.mock.calls.at(-1)?.[0]
    expect(attempt.outcome).toBe('canceled')
    expect(attempt.failureKind).toBeUndefined()
    expect(attempt.retryReason).toBeUndefined()
    expect(LogHelper.error).not.toHaveBeenCalledWith(expect.stringContaining(attempt.attemptId))
    expect(runChatCompletion).toHaveBeenCalledOnce()
  })

  it('keeps request cancellation active while consuming a returned stream', async () => {
    vi.useFakeTimers()
    const stream = new Readable({ read(): void {} })
    try {
      const controller = new AbortController()
      const onToken = vi.fn()
      const runChatCompletion = vi.fn().mockResolvedValue({ data: stream })
      const manager = new LLMProvider()
      const state = manager as unknown as LLMProviderTestState
      state.agentLLMProvider = { modelName: 'celeris-1', runChatCompletion }
      state.agentLLMProviderTargetLabel = celerisTarget.label
      const pending = manager.prompt('Hello', {
        dutyType: LLMDuties.ReAct, systemPrompt: '', shouldStream: true,
        cancellationSignal: controller.signal, onToken
      }).then(() => null, (error) => error)
      stream.push('data: {"choices":[{"delta":{"content":"Partial"}}]}\n\n')
      await vi.advanceTimersByTimeAsync(0)
      expect(onToken).toHaveBeenCalledWith('Partial')
      const reason = new Error('Model response deadline exceeded')
      controller.abort(reason)
      expect(await pending).toBe(reason)
      expect(runChatCompletion).toHaveBeenCalledOnce()
      stream.push('data: {"choices":[{"delta":{"content":"Late"}}]}\n\n')
      await vi.advanceTimersByTimeAsync(0)
      expect(onToken).toHaveBeenCalledOnce()
    } finally {
      stream.destroy()
      vi.useRealTimers()
    }
  })

  it('finishes concurrent responses before retiring their provider', async () => {
    const finish: Array<() => void> = []
    const dispose = vi.fn()
    const runChatCompletion = vi.fn(() => new Promise((resolve) => {
      finish.push(() => resolve({ data: {
        choices: [{ message: { content: 'Done.' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 1 }
      } }))
    }))
    const manager = new LLMProvider()
    const state = manager as unknown as LLMProviderTestState
    state.agentLLMProvider = Object.assign({ modelName: 'celeris-1', runChatCompletion }, { dispose })
    state.agentLLMProviderTargetLabel = celerisTarget.label
    const first = manager.prompt('First.', { dutyType: LLMDuties.ReAct, systemPrompt: '' })
    const second = manager.prompt('Second.', { dutyType: LLMDuties.ReAct, systemPrompt: '' })
    await vi.waitFor(() => expect(runChatCompletion).toHaveBeenCalledTimes(2))

    manager.dispose()
    expect(manager.isLLMProviderReady).toBe(false)
    expect(dispose).not.toHaveBeenCalled()

    finish[0]!()
    expect((await first)?.output).toBe('Done.')
    expect(dispose).not.toHaveBeenCalled()

    finish[1]!()
    expect((await second)?.output).toBe('Done.')
    await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce())
  })

  it('keeps the loaded local model through setup and replaces it when the full path changes', async () => {
    const target = {
      ...celerisTarget, provider: LLMProviders.LlamaCPP, isLocal: true,
      model: path.resolve('first', 'model.gguf'), label: 'llamacpp/model.gguf'
    }
    const state = CONFIG_STATE.getModelState()
    const localState = {
      ...state, getWorkflowTarget: () => target, getAgentTarget: () => target
    } as typeof state
    const loaded: string[] = []

    class LocalProvider {
      public readonly modelName = target.model
      public boot = vi.fn().mockResolvedValue(undefined)

      public constructor() {
        loaded.push(this.modelName)
      }
    }

    vi.spyOn(FileHelper, 'dynamicImportFromFile').mockResolvedValue({ default: LocalProvider })
    const manager = new LLMProvider()

    await vi.mocked(CONFIG_STATE.getModelState).withImplementation(() => localState, async () => {
      await manager.init()
      await manager.init({ reuseLocal: true })
      expect(loaded).toEqual([target.model])

      target.model = path.resolve('second', 'model.gguf')
      await manager.init({ reuseLocal: true })
      expect(loaded).toEqual([path.resolve('first', 'model.gguf'), target.model])
    })
    manager.dispose()
  })

  it.each([1, 2])('keeps initialization recoverable when account lookup %s fails', async (failedLookup) => {
    const dispose = vi.fn()
    class ReadyProvider {
      public modelName = 'celeris-1'
      public dispose = dispose
    }
    const credentials = vi.mocked(getModelAccountCredentials)
    credentials.mockResolvedValue(null)
    if (failedLookup === 2) {
      credentials.mockResolvedValueOnce(null)
    }
    const message = 'Reconnect this account with /connection ai connect openai.saved.'
    credentials.mockRejectedValueOnce(new Error(message))
    vi.spyOn(FileHelper, 'dynamicImportFromFile').mockResolvedValue({ default: ReadyProvider })
    const manager = new LLMProvider()

    await expect(manager.init()).resolves.toBe(false)
    expect(manager.isLLMProviderReady).toBe(false)
    expect(manager.consumeLastProviderErrorMessage()).toBe(message)
    expect(dispose).toHaveBeenCalledTimes(failedLookup - 1)

    // Reconnecting can reload the existing runtime without restarting the process.
    await expect(manager.init()).resolves.toBe(true)
    expect(manager.isLLMProviderReady).toBe(true)
    expect(manager.consumeLastProviderErrorMessage()).toBeNull()
    manager.dispose()
  })

  it.each([true, false])('reports cache usage and prefill on direct llama.cpp streams (usage=%s)', async (hasUsage) => {
    // Exercise the direct parser without starting a model server.
    const instance = new LlamaCPPLLMProvider({
      ...celerisTarget, provider: LLMProviders.LlamaCPP, model: 'fixture.gguf', isLocal: true
    })
    const provider = instance as unknown as {
      consumeStreamingResponse(
        stream: Readable,
        params: CompletionParams
      ): Promise<Record<string, unknown>>
    }
    const onToken = vi.fn()
    const onStreamEvent = vi.fn()
    const chunks = [
      { choices: [{ delta: { content: 'Hello' } }] },
      {
        choices: [],
        ...(hasUsage ? { usage: {
          prompt_tokens: 100,
          completion_tokens: 2,
          prompt_tokens_details: { cached_tokens: 80 }
        } } : {}),
        timings: { cache_n: hasUsage ? 75 : 80, prompt_n: 20, prompt_ms: 25, predicted_n: 2 }
      }
    ]
    const stream = Readable.from(chunks.map((chunk) =>
      `data: ${JSON.stringify(chunk)}\n\n`))
    const result = await provider.consumeStreamingResponse(stream, {
      dutyType: LLMDuties.ReAct,
      systemPrompt: '',
      data: null,
      onToken,
      onStreamEvent
    })
    instance.dispose()

    expect(onToken).toHaveBeenCalledWith('Hello')
    expect(onStreamEvent).toHaveBeenCalledWith({ type: 'prompt-processing-timing', promptProcessingMs: 25 })
    expect(result['usage']).toEqual({
      prompt_tokens: 100,
      completion_tokens: 2,
      accounting: { cachedInputTokens: 80 }
    })
  })

  it('preserves owner cancellation across an attempt-level retry', async () => {
    // Exercise the real retry/cancellation path without waiting for its backoff.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const owner = new AbortController()
      const attempt = new AbortController()
      const reason = new Error('Owner canceled')
      const signals: AbortSignal[] = []
      const runChatCompletion = vi.fn((_prompt, params) => {
        signals.push(params.signal)
        if (params.signal.aborted) {
          return Promise.reject(params.signal.reason)
        }
        queueMicrotask(() => {
          if (signals.length === 1) {
            attempt.abort({ shouldRetry: true, retryStrategy: 'timeout', source: 'agent_tool_call_diagnosis', delayMs: 1 })
          } else {
            owner.abort(reason)
          }
        })
        return new Promise((_resolve, reject) => {
          params.signal.addEventListener('abort', () => {
            // Provider cleanup settles after the caller receives cancellation.
            queueMicrotask(() => reject(params.signal.reason))
          }, { once: true })
        })
      })
      const manager = new LLMProvider()
      const state = manager as unknown as LLMProviderTestState
      state.agentLLMProvider = { modelName: 'celeris-1', runChatCompletion }
      state.agentLLMProviderTargetLabel = celerisTarget.label
      const canceled = expect(manager.prompt('Hello', {
        dutyType: LLMDuties.ReAct, systemPrompt: '', shouldStream: false,
        signal: attempt.signal, cancellationSignal: owner.signal,
        maxRetries: 2, remoteProviderErrorRetries: 2
      })).rejects.toBe(reason)
      await vi.runAllTimersAsync()
      await canceled
      expect(runChatCompletion).toHaveBeenCalledTimes(2)
      expect(signals.every((signal) => signal.aborted)).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    { code: 'UND_ERR_CONNECT_TIMEOUT', aggregate: false },
    { code: 'ETIMEDOUT', aggregate: true },
    { code: 'ECONNRESET', aggregate: false },
    { code: 'WEBSOCKET_ABNORMAL_CLOSURE', aggregate: false },
    { code: ProviderConnectionErrorCode.Unresponsive, aggregate: false },
    { code: ProviderConnectionErrorCode.Closing, aggregate: false }
  ])('bounds $code connection retries without extending inference time', async ({ code, aggregate }) => {
    vi.useFakeTimers()
    vi.mocked(LogHelper.warning).mockClear()
    vi.mocked(LogHelper.error).mockClear()

    try {
      const cause = Object.assign(new Error('Connection failed'), {
        code,
        syscall: 'connect',
        ...(code === 'WEBSOCKET_ABNORMAL_CLOSURE' ? { closeCode: 1_006 } : {}),
        ...(code === 'PROVIDER_CONNECTION_UNRESPONSIVE'
          ? { providerEventCount: 0, pingCount: 2, pongCount: 0 }
          : {})
      })
      const error = new Error('Cannot connect to API', {
        cause: aggregate ? new AggregateError([cause]) : cause
      })
      const attempts: CompletionParams[] = []
      const onConnectionRetry = vi.fn()
      const onAttempt = vi.fn()
      const runChatCompletion = vi.fn((_prompt, params: CompletionParams) => {
        attempts.push(params)

        return Promise.reject(error)
      })
      const manager = new LLMProvider()
      const state = manager as unknown as LLMProviderTestState

      state.agentLLMProvider = { modelName: 'celeris-1', runChatCompletion }
      state.agentLLMProviderTargetLabel = celerisTarget.label

      const result = manager.prompt('Hello', {
        dutyType: LLMDuties.ReAct,
        systemPrompt: '',
        shouldStream: false,
        timeout: 120_000,
        maxRetries: 2,
        onConnectionRetry,
        onAttempt
      })

      await vi.advanceTimersByTimeAsync(0)
      expect(attempts).toHaveLength(2)

      await vi.advanceTimersByTimeAsync(4_999)
      expect(attempts).toHaveLength(2)

      await vi.advanceTimersByTimeAsync(1)
      expect(attempts).toHaveLength(3)
      for (const delayMs of [10_000, 15_000, 20_000]) {
        await vi.advanceTimersByTimeAsync(delayMs)
      }
      expect(await result).toBeNull()
      expect(attempts).toHaveLength(6)
      expect(onAttempt.mock.calls.at(-1)?.[0]).toMatchObject({
        connectionRetryAttempt: 5,
        retryDecision: 'stop', retryReason: 'retry_budget_exhausted'
      })
      expect(attempts.map((params) => params.timeout)).toEqual(Array(6).fill(120_000))
      expect(onConnectionRetry.mock.calls.map(([notice]) => notice)).toEqual(
        [0, 5_000, 10_000, 15_000, 20_000].map((delayMs, index) => ({
          attempt: index + 1, maxRetries: 5, delayMs,
          failureMessage: expect.any(String)
        }))
      )
      expect(vi.mocked(appendInferenceUsage).mock.calls).toHaveLength(6)
      expect(vi.mocked(appendInferenceUsage).mock.calls.every(([, record]) =>
        record.outcome !== 'completed' && Object.keys(record.usage).length === 0
      )).toBe(true)
      expect(LogHelper.warning).toHaveBeenCalledWith(
        expect.stringContaining(`Provider connection failed (${code})`)
      )
      expect(LogHelper.warning).not.toHaveBeenCalledWith(
        expect.stringContaining('Prompt timed out')
      )
      expect(LogHelper.error).toHaveBeenCalledWith(
        expect.stringContaining(`"connectionErrorCode":"${code}"`)
      )
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([{ statusCode: 413 }, { closeCode: 1_009 }])('does not retry unchanged input after a nested size rejection: %j', async (details) => {
    const onAttempt = vi.fn()
    const error = Object.assign(new Error('Failed to process successful response'), {
      statusCode: 200,
      cause: Object.assign(new Error('Request is too large'), details)
    })
    const runChatCompletion = vi.fn().mockRejectedValue(error)
    const manager = new LLMProvider()
    const state = manager as unknown as LLMProviderTestState
    state.agentLLMProvider = { modelName: 'celeris-1', runChatCompletion }
    state.agentLLMProviderTargetLabel = celerisTarget.label

    expect(await manager.prompt('Inspect images.', {
      dutyType: LLMDuties.ReAct, systemPrompt: '', shouldStream: false,
      timeout: 120_000, maxRetries: 2, remoteProviderErrorRetries: 2, onAttempt
    })).toBeNull()
    expect(runChatCompletion).toHaveBeenCalledOnce()
    expect(onAttempt.mock.calls.at(-1)?.[0]).toMatchObject({
      failureKind: CompletionFailureKind.Context,
      retryReason: 'unchanged_payload_too_large',
      failureSummary: 'The request exceeded the provider transport size limit.'
    })
  })

  it.each(['unaccepted', 'accepted', 'tool input', 'text', 'SDK interruption'])(
    'resumes the original request after interrupted %s without returning partial calls',
    async (stage) => {
      vi.useFakeTimers()
      try {
        const manager = new LLMProvider()
        const state = manager as unknown as LLMProviderTestState
        const onConnectionRetry = vi.fn()
        const runChatCompletion = vi.fn()
          .mockImplementationOnce((_prompt, params: CompletionParams) => {
            if (stage !== 'unaccepted') {
              params.onStreamEvent?.({ type: 'provider-event', requestAccepted: true })
            }
            if (stage === 'tool input') {
              params.onStreamEvent?.({ type: 'tool-input-delta' })
              params.onToolCall?.({
                id: 'unfinished', type: 'function',
                function: { name: 'inspect', arguments: '{' }
              })
            } else if (stage === 'text') {
              params.onToken?.('Unfinished draft')
            }

            return Promise.reject(Object.assign(new Error('Disconnected'), {
              code: stage === 'SDK interruption' ? ProviderConnectionErrorCode.Interrupted : 'ECONNRESET'
            }))
          })
          .mockRejectedValueOnce(Object.assign(new Error('Disconnected'), { closeCode: 1_006 }))
          .mockResolvedValue({ data: {
            choices: [{ message: { content: 'Recovered' } }],
            usage: { prompt_tokens: 10, completion_tokens: 1 }
          } })
        state.agentLLMProvider = { modelName: 'celeris-1', runChatCompletion }
        state.agentLLMProviderTargetLabel = celerisTarget.label
        const pending = manager.prompt('Resume the original task.', {
          dutyType: LLMDuties.ReAct, systemPrompt: '', onConnectionRetry,
          retryInterruptedResponse: true
        })

        await vi.runAllTimersAsync()
        const result = await pending
        expect(result?.output).toBe('Recovered')
        expect(result?.toolCalls).toBeUndefined()
        expect(runChatCompletion).toHaveBeenCalledTimes(3)
        expect(runChatCompletion.mock.calls.every(([prompt]) => prompt === 'Resume the original task.')).toBe(true)
        expect(onConnectionRetry).toHaveBeenCalledTimes(2)
        expect(vi.getTimerCount()).toBe(0)
      } finally {
        vi.useRealTimers()
      }
    }
  )

  it.each(['accepted', 'output', 'hosted tool', 'completed', 'deadline'])('does not reconnect when blocked by %s evidence', async (blocker) => {
    const manager = new LLMProvider()
    const state = manager as unknown as LLMProviderTestState
    const onConnectionRetry = vi.fn()
    const runChatCompletion = vi.fn((_prompt, params: CompletionParams) => {
      if (blocker === 'accepted') {
        params.onStreamEvent?.({ type: 'provider-event', requestAccepted: true })
      } else if (blocker === 'output') {
        params.onToken?.('Partial output')
      } else if (blocker === 'hosted tool') {
        params.onStreamEvent?.({ type: 'provider-event', requestAccepted: true })
        params.onStreamEvent?.({ type: 'tool-call', toolCallId: 'hosted', providerExecuted: true })
        params.onStreamEvent?.({ type: 'tool-result', toolCallId: 'hosted' })
      } else if (blocker === 'completed') {
        params.onStreamEvent?.({ type: 'finish', providerCompleted: true })
      }
      return Promise.reject(Object.assign(new Error('Connection failed'), { code: 'ECONNRESET' }))
    })
    state.agentLLMProvider = { modelName: 'celeris-1', runChatCompletion }
    state.agentLLMProviderTargetLabel = celerisTarget.label

    expect(await manager.prompt('Continue.', {
      dutyType: LLMDuties.ReAct, systemPrompt: '', shouldStream: true, onConnectionRetry,
      retryInterruptedResponse: !['accepted', 'output'].includes(blocker),
      ...(blocker === 'deadline' ? { getRetryTimeout: (): number => 0 } : {})
    })).toBeNull()
    expect(runChatCompletion).toHaveBeenCalledOnce()
    expect(onConnectionRetry).not.toHaveBeenCalled()
  })

  it('cancels a reconnect wait immediately with the owner cancellation reason', async () => {
    vi.useFakeTimers()
    try {
      const owner = new AbortController()
      const reason = new Error('Owner canceled')
      const manager = new LLMProvider()
      const state = manager as unknown as LLMProviderTestState
      const runChatCompletion = vi.fn().mockRejectedValue(
        Object.assign(new Error('Connection failed'), { code: 'ECONNRESET' })
      )
      state.agentLLMProvider = { modelName: 'celeris-1', runChatCompletion }
      state.agentLLMProviderTargetLabel = celerisTarget.label
      const onConnectionRetry = vi.fn((): void => {
        setTimeout(() => owner.abort(reason), 100)
      })
      const pending = expect(manager.prompt('Continue.', {
        dutyType: LLMDuties.ReAct, systemPrompt: '', cancellationSignal: owner.signal, onConnectionRetry
      })).rejects.toBe(reason)

      await vi.advanceTimersByTimeAsync(100)
      await pending
      expect(runChatCompletion).toHaveBeenCalledTimes(2)
      expect(onConnectionRetry).toHaveBeenCalledTimes(2)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('honors disabled connection recovery after consuming the transient retry', async () => {
    vi.useFakeTimers()

    try {
      const attempts: CompletionParams[] = []
      const onAttempt = vi.fn()
      const runChatCompletion = vi.fn((_prompt, params: CompletionParams) => {
        attempts.push(params)
        if (attempts.length === 1) {
          return new Promise(() => {})
        }

        throw Object.assign(new Error('Connection failed'), { code: 'ECONNRESET' })
      })
      const manager = new LLMProvider()
      const state = manager as unknown as LLMProviderTestState
      state.agentLLMProvider = { modelName: 'celeris-1', runChatCompletion }
      state.agentLLMProviderTargetLabel = celerisTarget.label

      const pending = manager.prompt('Continue.', {
        dutyType: LLMDuties.ReAct, systemPrompt: '', timeout: 1_000,
        maxRetries: 2, remoteProviderErrorRetries: 2, connectionErrorRetries: 0, onAttempt
      })

      await vi.advanceTimersByTimeAsync(1_000)
      expect(await pending).toBeNull()
      expect(attempts).toHaveLength(2)
      expect(attempts.map((params) => params.timeout)).toEqual([1_000, 1_000])
      expect(onAttempt.mock.calls[1]?.[0]).toMatchObject({
        retryDecision: 'retry', retryReason: 'quick_transient_failure'
      })
      expect(onAttempt.mock.calls.at(-1)?.[0]).toMatchObject({
        retryDecision: 'stop', retryReason: 'retry_budget_exhausted'
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    { message: 'tool_choice is incompatible with thinking', disableThinking: false, keepsChoice: true },
    { message: 'tool_choice is incompatible with thinking', disableThinking: true, keepsChoice: false },
    { message: 'unsupported value for tool_choice', disableThinking: false, keepsChoice: false }
  ])('preserves provider compatibility recovery without consuming transient retries: $message ($disableThinking)', async ({ message, disableThinking, keepsChoice }) => {
    const runChatCompletion = vi.fn()
      .mockRejectedValueOnce(new Error(message))
      .mockResolvedValue({ data: {
        choices: [{ message: { content: 'Recovered' } }],
        usage: { prompt_tokens: 10, completion_tokens: 1 }
      } })
    const manager = new LLMProvider()
    const state = manager as unknown as LLMProviderTestState
    state.agentLLMProvider = { modelName: 'celeris-1', runChatCompletion }
    state.agentLLMProviderTargetLabel = celerisTarget.label

    const result = await manager.prompt('Continue.', {
      dutyType: LLMDuties.ReAct, systemPrompt: '', disableThinking,
      tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }],
      toolChoice: 'required', maxRetries: 1, remoteProviderErrorRetries: 0
    })

    expect(result?.output).toBe('Recovered')
    expect(runChatCompletion).toHaveBeenCalledTimes(2)
    expect(runChatCompletion.mock.calls[1]?.[1]).toMatchObject({
      maxRetries: 0, remoteProviderErrorRetries: 0,
      ...(keepsChoice ? { disableThinking: true, toolChoice: 'required' } : { relaxForcedToolChoice: true })
    })
    if (!keepsChoice) {
      expect(runChatCompletion.mock.calls[1]?.[1].toolChoice).toBeUndefined()
    }
  })

  it('honors provider cooldowns only when time remains for a retry', () => {
    const now = Date.UTC(2026, 0, 1)
    vi.useFakeTimers({ now })

    try {
      const retry = (
        responseHeaders: Record<string, string>,
        budget = 30_000,
        statusCode = 429
      ): ReturnType<typeof prepareCompletionRetry> => {
        const error = new APICallError({
          statusCode,
          message: statusCode === 504 ? 'Gateway Timeout' : 'Busy',
          url: 'https://example.invalid',
          responseHeaders, requestBodyValues: undefined
        })

        return prepareCompletionRetry(new Error('Rejected', { cause: error }), {
          dutyType: LLMDuties.ReAct, systemPrompt: '', temperature: 0, data: null,
          timeout: 30_000, maxRetries: 1, remoteProviderErrorRetries: 1,
          getRetryTimeout: (timeout) => Math.min(timeout, budget)
        }, LLMProviders.OpenAI)
      }

      expect(retry({ 'Retry-After': '2', 'retry-after-ms': '250' }).delayMs).toBe(250)
      expect(retry({ 'retry-after': '20' }, 30_000, 504).delayMs).toBe(20_000)
      expect(retry({ 'retry-after': '90' }, 120_000).retryDecision).toBe('stop')
      expect(retry({ 'retry-after': new Date(now + 4_000).toUTCString() }).delayMs).toBe(4_000)
      const first = retry({ 'retry-after': 'unknown' }).delayMs

      expect(first).toBeGreaterThanOrEqual(3_750)
      expect(first).toBeLessThanOrEqual(5_000)
      expect(retry({ 'retry-after': '20' }, 20_000)).toMatchObject({
        retryDecision: 'stop', delayMs: 0
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    [LLMProviders.OpenAI, 429, { type: 'insufficient_quota' }, 'stop'],
    [LLMProviders.Anthropic, 429, { details: { error_code: 'enforced_spend_limit_reached' } }, 'stop'],
    [LLMProviders.OpenAI, 429, { code: 'organization_usage_limit_exceeded' }, 'stop'],
    [LLMProviders.OpenAI, 429, { code: '1113' }, 'retry'],
    [LLMProviders.ZAI, 429, { code: 1_113 }, 'stop'],
    [LLMProviders.ZAI, 429, { code: '1302' }, 'retry'],
    [LLMProviders.OpenRouter, 402, { metadata: { reason: 'in_flight_budget_exhausted' } }, 'retry'],
    [LLMProviders.OpenRouter, 402, {}, 'stop']
  ] as const)('distinguishes busy providers from billing failures on %s (%s, %j)', (provider, statusCode, error, decision) => {
    const failure = {
      statusCode, responseBody: JSON.stringify({ error }), responseHeaders: { 'retry-after': '2' }
    }
    const result = prepareCompletionRetry(failure, {
      dutyType: LLMDuties.ReAct, systemPrompt: '', temperature: 0, data: null,
      timeout: 30_000, maxRetries: 1, remoteProviderErrorRetries: 1
    }, provider)

    const kind = getCompletionFailureKind(failure, provider)

    expect(kind).toBe(decision === 'retry' ? CompletionFailureKind.Unavailable : CompletionFailureKind.Provider)
    expect(classifyInferenceFailure(failure, kind)).toBe(
      decision === 'stop' ? 'provider_error' : statusCode === 429 ? 'rate_limit' : 'provider_unavailable'
    )
    expect(result.retryDecision).toBe(decision)
    expect(result.delayMs).toBe(decision === 'retry' ? 2_000 : 0)
  })

  it.each([401, 403, 422])('does not retry permanent provider rejection %s', async (statusCode) => {
    const manager = new LLMProvider()
    const state = manager as unknown as LLMProviderTestState
    const runChatCompletion = vi.fn().mockRejectedValue(
      Object.assign(new Error('Provider rejected request'), { statusCode })
    )
    state.agentLLMProvider = { modelName: 'celeris-1', runChatCompletion }
    state.agentLLMProviderTargetLabel = celerisTarget.label

    expect(await manager.prompt('Continue.', {
      dutyType: LLMDuties.ReAct, systemPrompt: ''
    })).toBeNull()
    expect(runChatCompletion).toHaveBeenCalledOnce()
  })

  it.each([0, 20_000])('preserves the caller finishing reserve when the retry budget is %sms', async (retryBudget) => {
    vi.useFakeTimers()

    try {
      const attempts: CompletionParams[] = []
      const manager = new LLMProvider()
      const state = manager as unknown as LLMProviderTestState

      state.agentLLMProvider = {
        modelName: 'celeris-1',
        runChatCompletion: vi.fn((_prompt, params: CompletionParams) => {
          attempts.push(params)
          return new Promise(() => {})
        })
      }
      state.agentLLMProviderTargetLabel = celerisTarget.label

      const retryDeadline = Date.now() + 10_000 + retryBudget
      const result = manager.prompt('Finish the deliverable.', {
        dutyType: LLMDuties.ReAct,
        systemPrompt: '',
        shouldStream: false,
        timeout: 10_000,
        maxRetries: 2,
        remoteProviderErrorRetries: 1,
        getRetryTimeout: (timeout) => Math.min(timeout, Math.max(0, retryDeadline - Date.now()))
      })

      await vi.advanceTimersByTimeAsync(10_000)
      if (retryBudget > 0) {
        expect(attempts[1]?.timeout).toBe(Math.min(10_000, retryBudget))
        await vi.advanceTimersByTimeAsync(Math.min(10_000, retryBudget))
      }

      expect(await result).toBeNull()
      expect(attempts).toHaveLength(retryBudget > 0 ? 2 : 1)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([false, true])('bounds the initial inference/upload wait without replaying a long timeout (%s)', async (uploading) => {
    vi.useFakeTimers()

    try {
      const attempts: CompletionParams[] = []
      const runChatCompletion = vi.fn((_prompt, params: CompletionParams) => {
        attempts.push(params)
        if (uploading) {
          params.onStreamEvent?.({ type: 'request-dispatched', transport: 'websocket' })
          params.onStreamEvent?.({ type: 'request-upload-start', transport: 'websocket' })
        }

        return new Promise(() => {})
      })
      const manager = new LLMProvider()
      const state = manager as unknown as LLMProviderTestState

      state.agentLLMProvider = { modelName: 'celeris-1', runChatCompletion }
      state.agentLLMProviderTargetLabel = celerisTarget.label

      const result = manager.prompt('Hello', {
        dutyType: LLMDuties.ReAct,
        systemPrompt: '',
        shouldStream: uploading,
        timeout: 120_000,
        maxRetries: 2,
        remoteProviderErrorRetries: 1
      })

      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(120_000)
      expect(await result).toBeNull()
      expect(attempts.map((params) => params.timeout)).toEqual([120_000])
      expect(LogHelper.error).toHaveBeenCalledWith(
        expect.stringContaining('failure_exceeded_retry_window')
      )
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([false, true])('starts the acceptance wait after upload and preserves earlier acceptance (%s)', async (acceptedDuringUpload) => {
    vi.useFakeTimers()

    try {
      let params!: CompletionParams
      let complete!: (value: unknown) => void
      const manager = new LLMProvider()
      const state = manager as unknown as LLMProviderTestState
      state.agentLLMProvider = {
        modelName: 'celeris-1', transport: 'websocket',
        runChatCompletion: vi.fn((_prompt, options: CompletionParams) => {
          params = options
          params.onStreamEvent?.({ type: 'request-dispatched', transport: 'websocket' })
          return new Promise((resolve) => {
            complete = resolve
          })
        })
      }
      state.agentLLMProviderTargetLabel = celerisTarget.label
      const pending = manager.prompt('Inspect the supplied evidence.', {
        dutyType: LLMDuties.ReAct, shouldStream: true, timeout: 120_000,
        maxRetries: 0, remoteProviderErrorRetries: 0
      })

      await vi.advanceTimersByTimeAsync(8_000)
      params.onStreamEvent?.({ type: 'request-upload-start', transport: 'websocket', requestBytes: 4_000_000 })
      if (acceptedDuringUpload) {
        params.onStreamEvent?.({ type: 'provider-event', providerEventType: 'accepted', requestAccepted: true })
      }
      await vi.advanceTimersByTimeAsync(20_000)
      expect(params.signal?.aborted).toBe(false)
      params.onStreamEvent?.({ type: 'request-uploaded', transport: 'websocket', uploadDurationMs: 20_000 })
      await vi.advanceTimersByTimeAsync(11_000)
      expect(params.signal?.aborted).toBe(false)
      if (!acceptedDuringUpload) {
        params.onStreamEvent?.({ type: 'provider-event', providerEventType: 'accepted', requestAccepted: true })
      }
      await vi.advanceTimersByTimeAsync(20_000)
      expect(params.signal?.aborted).toBe(false)
      params.onToken?.('Done')
      params.onStreamEvent?.({ type: 'finish' })
      complete({ data: { choices: [{ message: { content: 'Done' } }] } })

      expect((await pending)?.output).toBe('Done')
      expect(state.agentLLMProvider.runChatCompletion).toHaveBeenCalledOnce()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('retains the initial inference allowance after HTTP fallback', async () => {
    vi.useFakeTimers()

    try {
      let params!: CompletionParams
      let complete!: (result: unknown) => void
      const manager = new LLMProvider()
      const state = manager as unknown as LLMProviderTestState

      state.agentLLMProvider = {
        modelName: 'celeris-1',
        transport: 'websocket',
        runChatCompletion: vi.fn((_prompt, options: CompletionParams) => {
          params = options
          params.onStreamEvent?.({ type: 'request-dispatched', transport: 'websocket' })
          return new Promise((resolve) => {
            complete = resolve
          })
        })
      }
      state.agentLLMProviderTargetLabel = celerisTarget.label

      const pending = manager.prompt('Think through the task.', {
        dutyType: LLMDuties.ReAct,
        shouldStream: true,
        timeout: 120_000
      })

      await vi.advanceTimersByTimeAsync(1_000)
      params.onStreamEvent?.({ type: 'request-dispatched', transport: 'http' })
      await vi.advanceTimersByTimeAsync(60_000)

      expect(params.signal?.aborted).toBe(false)
      expect(state.agentLLMProvider.runChatCompletion).toHaveBeenCalledOnce()
      params.onToken?.('Done')
      params.onStreamEvent?.({ type: 'finish' })
      complete({ data: { choices: [{ message: { content: 'Done' } }] } })

      expect((await pending)?.output).toBe('Done')
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['text', 'tool', 'final text'] as const)(
    'stops after %s stream silence while retaining progress and heartbeat evidence',
    async (output) => {
      vi.useFakeTimers()

      try {
        const attempts: CompletionParams[] = []
        const onAttempt = vi.fn()
        const runChatCompletion = vi.fn((_prompt, params: CompletionParams) => {
          attempts.push(params)
          params.onStreamEvent?.({ type: 'request-dispatched', transport: 'http' })

          return new Promise((_resolve, reject) => {
            params.signal?.addEventListener('abort', () => {
              reject(params.signal?.reason)
            }, { once: true })
          })
        })
        const manager = new LLMProvider()
        const state = manager as unknown as LLMProviderTestState

        state.agentLLMProvider = { modelName: 'celeris-1', runChatCompletion }
        state.agentLLMProviderTargetLabel = celerisTarget.label

        const pending = manager.prompt('Hello', {
          dutyType: LLMDuties.ReAct,
          systemPrompt: '',
          shouldStream: true,
          timeout: 120_000,
          maxRetries: 1,
          onAttempt
        })

        await vi.advanceTimersByTimeAsync(0)

        // Opening a connection, or an empty token, is not model output.
        attempts[0]!.onToken?.('')
        await vi.advanceTimersByTimeAsync(10)
        attempts[0]!.onStreamEvent?.({ type: 'response-headers', requestId: 'req-test' })
        const promptCache = {
          key: 'opaque-session-key', systemHash: 'system-hash', toolsHash: 'tools-hash',
          inputItems: 4, previousInputItems: 2, matchingPrefixItems: 2, changedInputs: []
        }
        attempts[0]!.onStreamEvent?.({ type: 'prompt-cache', promptCache })
        await vi.advanceTimersByTimeAsync(10)
        attempts[0]!.onStreamEvent?.({ type: 'transport-activity' })
        await vi.advanceTimersByTimeAsync(10)
        attempts[0]!.onStreamEvent?.({ type: 'stream-open', transport: 'http' })
        await vi.advanceTimersByTimeAsync(39_970)
        expect(attempts[0]!.signal?.aborted).toBe(false)

        const progress = (): void => {
          if (output !== 'tool') {
            attempts[0]!.onToken?.('partial')
          } else {
            attempts[0]!.onStreamEvent?.({ type: 'tool-input-delta' })
          }
        }

        if (output === 'final text') {
          attempts[0]!.onStreamEvent?.({ type: 'text-start', preliminary: true })
          attempts[0]!.onToken?.('Checking.')
          attempts[0]!.onStreamEvent?.({ type: 'text-start', preliminary: false })
        }
        progress()
        await vi.advanceTimersByTimeAsync(29_000)
        progress()
        await vi.advanceTimersByTimeAsync(29_000)
        expect(attempts).toHaveLength(1)
        attempts[0]!.onStreamEvent?.({ type: 'transport-activity' })
        attempts[0]!.onStreamEvent?.({
          type: 'transport-heartbeat',
          heartbeat: { pingCount: 12, pongCount: 12, lastPingAt: Date.now(), lastPongAt: Date.now(), lastPongRttMs: 25 }
        })
        await vi.advanceTimersByTimeAsync(1_001)

        const result = await pending

        expect(attempts).toHaveLength(1)
        expect(attempts[0]!.signal?.aborted).toBe(true)
        expect(result).toBeNull()
        expect(LogHelper.error).toHaveBeenCalledWith(expect.stringContaining('req-test'))
        expect(LogHelper.error).toHaveBeenCalledWith(expect.stringContaining('LLMStreamIdleTimeout'))
        const timings = onAttempt.mock.calls.map(([timing]) => timing)

        expect(timings.map((timing) => timing.outcome)).toEqual([
          'started', 'LLMStreamIdleTimeout'
        ])
        expect(timings[1]).toMatchObject({
          attemptId: timings[0].attemptId,
          promptCache,
          retryDecision: 'stop', retryReason: 'partial_output_received',
          firstOutputMs: 40_000, pingCount: 12, pongCount: 12,
          lastPingAgeMs: 1_000, lastPongAgeMs: 1_000, lastPongRttMs: 25,
          requestDispatchMs: 0,
          responseHeadersMs: 10,
          firstByteMs: 20,
          streamOpenMs: 30,
          generationStartMs: 40_000,
          transportIdleMs: 1_000,
          outputIdleMs: 30_000,
          ...(output === 'tool' ? { firstToolInputMs: 40_000 } : { firstTokenMs: 40_000 })
        })
      } finally {
        vi.useRealTimers()
      }
    }
  )

  it.each(['reasoning', 'hosted tool', 'compaction'])('allows silent %s and reports actual text arrival', async (phase) => {
    vi.useFakeTimers()

    try {
      let params: CompletionParams | undefined
      const onAttempt = vi.fn()
      let complete: (value: unknown) => void = () => {}
      const runChatCompletion = vi.fn((_prompt, options: CompletionParams) => {
        params = options

        return new Promise((resolve) => {
          complete = resolve
        })
      })
      const manager = new LLMProvider()
      const state = manager as unknown as LLMProviderTestState

      state.agentLLMProvider = { modelName: 'celeris-1', runChatCompletion }
      state.agentLLMProviderTargetLabel = celerisTarget.label

      const pending = manager.prompt('Think', {
        dutyType: LLMDuties.ReAct,
        systemPrompt: '',
        shouldStream: true,
        onAttempt,
        maxRetries: 0
      })

      await vi.advanceTimersByTimeAsync(0)
      let firstTokenAt = Date.now()
      if (phase === 'compaction') {
        params!.onToken?.('Done')
        params!.onStreamEvent?.({ type: 'text-end' })
      }
      params!.onStreamEvent?.(phase === 'reasoning'
        ? { type: 'reasoning-start' }
        : phase === 'compaction'
          ? { type: 'compaction-start' }
          : { type: 'tool-call', toolCallId: 'hosted', providerExecuted: true })
      await vi.advanceTimersByTimeAsync(60_000)
      expect(params!.signal?.aborted).toBe(false)
      params!.onStreamEvent?.(phase === 'reasoning'
        ? { type: 'reasoning-end' }
        : phase === 'compaction'
          ? { type: 'compaction-end' }
          : { type: 'tool-result', toolCallId: 'hosted' })

      if (phase !== 'compaction') {
        firstTokenAt = Date.now()
        if (phase === 'reasoning') {
          params!.onReasoningToken?.('Verified the result.')
        }
        params!.onToken?.('Done')
      }
      params!.onStreamEvent?.({ type: 'finish' })
      await vi.advanceTimersByTimeAsync(120_000)
      expect(params!.signal?.aborted).toBe(false)

      complete({ data: {
        choices: [{ message: { content: 'Done' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 1 }
      } })

      expect((await pending)?.firstTokenAt).toBe(firstTokenAt)
      expect(onAttempt.mock.calls.at(-1)?.[0].firstReasoningTokenMs).toBe(
        phase === 'reasoning' ? 60_000 : undefined
      )
    } finally {
      vi.useRealTimers()
    }
  })

  it('preserves silent reasoning across summary boundaries and accepts output within the idle allowance', async () => {
    vi.useFakeTimers()

    try {
      let params!: CompletionParams
      let complete!: (value: unknown) => void
      const onAttempt = vi.fn()
      const runChatCompletion = vi.fn((_prompt, options: CompletionParams) => {
        params = options
        params.onStreamEvent?.({ type: 'reasoning-start' })
        params.onReasoningToken?.('Checking the evidence.')
        params.onStreamEvent?.({ type: 'reasoning-end' })

        return new Promise((resolve) => {
          complete = resolve
        })
      })
      const manager = new LLMProvider()
      const state = manager as unknown as LLMProviderTestState
      state.agentLLMProvider = { modelName: 'celeris-1', runChatCompletion }
      state.agentLLMProviderTargetLabel = celerisTarget.label
      const pending = manager.prompt('Complete the task.', {
        dutyType: LLMDuties.ReAct, systemPrompt: '', shouldStream: true,
        timeout: 180_000, retryInterruptedResponse: true, onAttempt
      })

      await vi.advanceTimersByTimeAsync(20_000)
      params.onStreamEvent?.({ type: 'reasoning-start' })
      await vi.advanceTimersByTimeAsync(60_000)
      expect(params.signal?.aborted).toBe(false)
      params.onReasoningToken?.('Verifying the result.')
      params.onStreamEvent?.({ type: 'reasoning-end' })
      await vi.advanceTimersByTimeAsync(89_999)
      expect(params.signal?.aborted).toBe(false)
      params.onStreamEvent?.({ type: 'text-start' })
      params.onToken?.('Verified answer.')
      params.onStreamEvent?.({ type: 'finish' })
      complete({ data: { choices: [{ message: { content: 'Verified answer.' } }] } })

      expect((await pending)?.output).toBe('Verified answer.')
      expect(onAttempt.mock.calls.at(-1)?.[0].longestReasoningWait).toEqual({
        durationMs: 89_999,
        endedBy: 'text-start'
      })
      expect(runChatCompletion).toHaveBeenCalledOnce()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    { recovers: true, summaries: true, recoverWithContext: false },
    { recovers: false, summaries: true, recoverWithContext: false },
    { recovers: true, summaries: false, recoverWithContext: false },
    { recovers: false, summaries: true, recoverWithContext: true }
  ])('bounds reasoning stall retries (recovers: $recovers, summaries: $summaries, rebuilds context: $recoverWithContext)', async ({ recovers, summaries, recoverWithContext }) => {
    vi.useFakeTimers()

    try {
      const attempts: CompletionParams[] = []
      const onAttempt = vi.fn()
      const onToken = vi.fn()
      const runChatCompletion = vi.fn((_prompt, params: CompletionParams) => {
        attempts.push(params)
        params.onStreamEvent?.({ type: 'reasoning-start' })
        if (summaries) {
          params.onReasoningToken?.('Inspecting the evidence.')
        }
        params.onStreamEvent?.({ type: 'reasoning-end' })
        if (attempts.length === 2 && recovers) {
          params.onToken?.('Recovered answer.')
          params.onStreamEvent?.({ type: 'finish' })

          return Promise.resolve({ data: { choices: [{ message: { content: 'Recovered answer.' } }] } })
        }

        return new Promise((_resolve, reject) => {
          params.signal?.addEventListener('abort', () => reject(params.signal?.reason), { once: true })
        })
      })
      const manager = new LLMProvider()
      const state = manager as unknown as LLMProviderTestState
      state.agentLLMProvider = { modelName: 'celeris-1', runChatCompletion }
      state.agentLLMProviderTargetLabel = celerisTarget.label
      const pending = manager.prompt('Finish the original task.', {
        dutyType: LLMDuties.ReAct, systemPrompt: '', shouldStream: true,
        timeout: 180_000, maxRetries: 3, remoteProviderErrorRetries: 3,
        retryInterruptedResponse: true,
        recoverReasoningStallWithContext: recoverWithContext,
        onAttempt, onToken
      })

      await vi.advanceTimersByTimeAsync(89_999)
      expect(attempts).toHaveLength(1)
      expect(attempts[0]!.signal?.aborted).toBe(false)
      attempts[0]!.onStreamEvent?.({ type: 'transport-activity' })
      attempts[0]!.onStreamEvent?.({ type: 'transport-heartbeat' })
      await vi.advanceTimersByTimeAsync(1)
      const expectedAttempts = recoverWithContext ? 1 : 2
      expect(attempts).toHaveLength(expectedAttempts)
      expect(attempts[0]!.signal?.aborted).toBe(true)
      if (!recoverWithContext) {
        expect(attempts[1]!.signal).not.toBe(attempts[0]!.signal)
      }
      attempts[0]!.onToken?.('Late discarded output.')
      if (!recovers && !recoverWithContext) {
        await vi.advanceTimersByTimeAsync(90_000)
      }
      const result = await pending

      expect(result?.output ?? null).toBe(recovers ? 'Recovered answer.' : null)
      expect(runChatCompletion).toHaveBeenCalledTimes(expectedAttempts)
      expect(runChatCompletion.mock.calls.every(([prompt]) => prompt === 'Finish the original task.')).toBe(true)
      expect(onToken).not.toHaveBeenCalledWith('Late discarded output.')
      expect(onAttempt.mock.calls[1]![0]).toMatchObject({
        outcome: 'LLMStreamIdleTimeout', elapsedMs: 90_000, streamIdleTimeoutMs: 90_000,
        longestReasoningWait: { durationMs: 90_000, endedBy: 'LLMStreamIdleTimeout' },
        reasoningOnly: true, replaySafe: true,
        retryDecision: recoverWithContext ? 'stop' : 'retry',
        retryReason: 'reasoning_only_timeout'
      })
      if (!recovers && !recoverWithContext) {
        expect(onAttempt.mock.calls.at(-1)?.[0]).toMatchObject({
          retryDecision: 'stop', retryReason: 'retry_budget_exhausted'
        })
      }
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['text', 'commentary', 'tool arguments', 'tool callback', 'file', 'source', 'hosted tool', 'completed', 'caller opt-out', 'owner cancellation', 'deadline', 'retry budget'])(
    'does not replay a reasoning timeout blocked by %s', async (blocker) => {
      vi.useFakeTimers()

      try {
        const onAttempt = vi.fn()
        const owner = new AbortController()
        const cancellation = new Error('Owner canceled')
        const runChatCompletion = vi.fn((_prompt, params: CompletionParams) => {
          if (blocker === 'commentary') {
            params.onStreamEvent?.({ type: 'text-start', preliminary: true })
            params.onToken?.('Checking.')
          }
          params.onStreamEvent?.({ type: 'reasoning-start' })
          params.onReasoningToken?.('Inspecting the evidence.')
          params.onStreamEvent?.({ type: 'reasoning-end' })
          if (blocker === 'text') {
            params.onToken?.('Partial answer.')
          } else if (blocker === 'tool arguments') {
            params.onStreamEvent?.({ type: 'tool-input-delta' })
          } else if (blocker === 'tool callback') {
            params.onToolCall?.({
              id: 'unfinished', type: 'function', function: { name: 'inspect', arguments: '{' }
            })
          } else if (blocker === 'file' || blocker === 'source') {
            params.onStreamEvent?.({ type: blocker })
          } else if (blocker === 'hosted tool') {
            params.onStreamEvent?.({ type: 'tool-call', toolCallId: 'hosted', providerExecuted: true })
            params.onStreamEvent?.({ type: 'tool-result', toolCallId: 'hosted' })
          } else if (blocker === 'completed') {
            params.onStreamEvent?.({ type: 'provider-event', providerCompleted: true })
          }

          return new Promise((_resolve, reject) => {
            params.signal?.addEventListener('abort', () => reject(params.signal?.reason), { once: true })
          })
        })
        const manager = new LLMProvider()
        const state = manager as unknown as LLMProviderTestState
        state.agentLLMProvider = { modelName: 'celeris-1', runChatCompletion }
        state.agentLLMProviderTargetLabel = celerisTarget.label
        const pending = manager.prompt('Finish the task.', {
          dutyType: LLMDuties.ReAct, systemPrompt: '', shouldStream: true,
          timeout: 180_000, maxRetries: blocker === 'retry budget' ? 0 : 3,
          remoteProviderErrorRetries: 3, retryInterruptedResponse: blocker !== 'caller opt-out', onAttempt,
          cancellationSignal: owner.signal,
          ...(blocker === 'deadline' ? { getRetryTimeout: (): number => 0 } : {})
        })

        if (blocker === 'owner cancellation') {
          const canceled = expect(pending).rejects.toBe(cancellation)
          await vi.advanceTimersByTimeAsync(10_000)
          owner.abort(cancellation)
          await canceled
        } else {
          await vi.advanceTimersToNextTimerAsync()
          expect(await pending).toBeNull()
          if (blocker === 'tool callback') {
            expect(onAttempt.mock.calls.at(-1)?.[0].streamIdleTimeoutMs).toBe(30_000)
          }
        }
        expect(runChatCompletion).toHaveBeenCalledOnce()
        expect(onAttempt.mock.calls.at(-1)?.[0]).toMatchObject({ retryDecision: 'stop' })
        expect(vi.getTimerCount()).toBe(0)
      } finally {
        vi.useRealTimers()
      }
    }
  )

  it.each(['compaction', 'commentary'])('bounds silent %s even when transport heartbeats continue', async (phase) => {
    vi.useFakeTimers()

    try {
      let params!: CompletionParams
      const manager = new LLMProvider()
      const state = manager as unknown as LLMProviderTestState
      state.agentLLMProvider = {
        modelName: 'celeris-1',
        runChatCompletion: vi.fn((_prompt, options: CompletionParams) => {
          params = options
          if (phase === 'commentary') {
            params.onStreamEvent?.({ type: 'text-start', preliminary: true })
          }
          params.onToken?.('Drafted answer.')
          params.onStreamEvent?.({ type: 'text-end' })
          if (phase === 'compaction') {
            params.onStreamEvent?.({ type: 'compaction-start' })
          }

          return new Promise(() => {})
        })
      }
      state.agentLLMProviderTargetLabel = celerisTarget.label
      const pending = manager.prompt('Answer the question.', {
        dutyType: LLMDuties.ReAct, systemPrompt: '', shouldStream: true,
        timeout: 120_000, maxRetries: 0, remoteProviderErrorRetries: 0
      })

      await vi.advanceTimersByTimeAsync(60_000)
      expect(params.signal?.aborted).toBe(false)
      params.onStreamEvent?.({ type: 'transport-activity' })
      await vi.advanceTimersByTimeAsync(60_001)

      expect(await pending).toBeNull()
      expect(params.signal?.aborted).toBe(true)
      expect(state.agentLLMProvider.runChatCompletion).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  beforeEach(() => {
    vi.clearAllMocks()
    celerisTarget.provider = LLMProviders.Celeris
  })

  it('retains reported stream usage when the response ends unsuccessfully', async () => {
    const stream = Readable.from((async function* (): AsyncGenerator<string> {
      yield 'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":20}}\n\n'
      throw new Error('Provider stream disconnected')
    })())
    const manager = new LLMProvider()
    const state = manager as unknown as LLMProviderTestState

    state.agentLLMProvider = {
      modelName: 'celeris-1',
      runChatCompletion: vi.fn().mockResolvedValue({ data: stream })
    }
    state.agentLLMProviderTargetLabel = celerisTarget.label

    await expect(manager.prompt('Hello', {
      dutyType: LLMDuties.ReAct,
      systemPrompt: '',
      shouldStream: true,
      maxRetries: 0,
      remoteProviderErrorRetries: 0
    })).resolves.toBeNull()
    expect(appendInferenceUsage).toHaveBeenCalledOnce()
    expect(appendInferenceUsage).toHaveBeenCalledWith('test', expect.objectContaining({
      outcome: 'failed',
      usage: { inputTokens: 100, outputTokens: 20 }
    }))
  })

  it.each([LLMProviders.Celeris, LLMProviders.DeepSeek])('normalizes a %s OpenAI-compatible completion', async (provider) => {
    celerisTarget.provider = provider
    const runChatCompletion = vi.fn().mockResolvedValue({
      data: {
        choices: [
          {
            message: {
              role: 'assistant',
              content: 'Hello from Celeris.'
            },
            finish_reason: 'stop'
          }
        ],
        usage: {
          prompt_tokens: 12,
          completion_tokens: 5
        }
      }
    })
    const manager = new LLMProvider()
    const state = manager as unknown as LLMProviderTestState

    state.agentLLMProvider = {
      modelName: 'celeris-1',
      runChatCompletion
    }
    state.agentLLMProviderTargetLabel = celerisTarget.label

    const result = await manager.prompt('Hello', {
      dutyType: LLMDuties.ReAct,
      systemPrompt: '',
      data: null,
      shouldStream: false,
      maxRetries: 0,
      remoteProviderErrorRetries: 0
    })

    expect(result).toMatchObject({
      output: 'Hello from Celeris.',
      usedInputTokens: 12,
      usedOutputTokens: 5,
      finishReason: 'stop'
    })
    expect(runChatCompletion.mock.calls[0]![1].maxTokens).toBeUndefined()
    expect(appendInferenceUsage).toHaveBeenLastCalledWith('test', expect.objectContaining({
      provider,
      model: 'celeris-1',
      purpose: LLMDuties.ReAct,
      outcome: 'completed',
      usage: { inputTokens: 12, outputTokens: 5 }
    }))
    await manager.prompt('Explicit bounded request', {
      dutyType: LLMDuties.ReAct, systemPrompt: '', maxTokens: 128,
      maxRetries: 0, remoteProviderErrorRetries: 0
    })
    expect(runChatCompletion.mock.calls[1]![1].maxTokens).toBe(128)
  })

  it.each([
    {
      name: 'removes the reported empty block',
      content: '<think>\n\n</think>\n\nage_skill',
      expected: 'age_skill'
    },
    {
      name: 'removes consecutive empty blocks and surrounding whitespace',
      content: ' \n<THINK> </THINK>\n<think></think>\nHello',
      expected: 'Hello'
    },
    {
      name: 'preserves indentation without a thinking block',
      content: '    return 42'
    },
    {
      name: 'preserves embedded tags',
      content: 'Example: `<think>reasoning</think>` and `<think></think>`'
    },
    {
      name: 'preserves JSON values',
      content: '{"example":"<think></think>"}',
      data: {}
    },
    {
      name: 'preserves non-empty reasoning blocks',
      content: '<think>reasoning</think>Hello'
    },
    {
      name: 'preserves blocks when thinking is enabled',
      content: '<think></think>Hello',
      disableThinking: false
    },
    {
      name: 'preserves blocks for other providers',
      content: '<think></think>Hello',
      provider: LLMProviders.Celeris
    }
  ])('$name', async ({ content, expected, data, disableThinking, provider }) => {
    celerisTarget.provider = provider ?? LLMProviders.LlamaCPP
    const manager = new LLMProvider()
    const state = manager as unknown as LLMProviderTestState

    state.agentLLMProvider = {
      modelName: 'test-model',
      runChatCompletion: vi.fn().mockResolvedValue({
        data: {
          choices: [{ message: { role: 'assistant', content } }],
          usage: { prompt_tokens: 12, completion_tokens: 5 }
        }
      })
    }
    state.agentLLMProviderTargetLabel = celerisTarget.label

    const result = await manager.prompt('Hello', {
      dutyType: LLMDuties.ReAct,
      systemPrompt: '',
      data: data ?? null,
      disableThinking: disableThinking ?? true,
      shouldStream: false,
      maxRetries: 0,
      remoteProviderErrorRetries: 0
    })

    expect(result?.output).toEqual(
      data ? JSON.parse(content) : (expected ?? content)
    )
  })
})


describe('provider stream normalization', () => {
  it.each([false, true])('recovers completed Responses API output across split SSE chunks (reasoning streamed: %s)', async (streamed) => {
    const summaries = ['**Check the conditions**', '**Prepare the reply**\n\nKeep it clear.']
    const reasoning = { type: 'reasoning', id: 'rs-weather',
      summary: summaries.map((text) => ({ type: 'summary_text', text })) }
    const event = {
      type: 'response.completed',
      response: {
        output: [
          reasoning,
          {
            type: 'message',
            content: [{ type: 'output_text', text: 'Checking the weather.' }]
          },
          {
            type: 'function_call',
            call_id: 'call-weather',
            name: 'getWeather',
            arguments: '{"city":"Shanghai"}'
          }
        ],
        usage: { input_tokens: 24, output_tokens: 9 }
      }
    }
    const incremental = streamed ? summaries.flatMap((text, summary_index) => [
      { type: 'response.reasoning_summary_part.added', item_id: reasoning.id, summary_index },
      { type: 'response.reasoning_summary_text.delta', item_id: reasoning.id, summary_index, delta: text },
      { type: 'response.reasoning_summary_text.done', item_id: reasoning.id, summary_index, text }
    ]) : []
    const wire = [...incremental, event].map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n'
    const onReasoningToken = vi.fn()
    const response = {
      data: Readable.from([wire.slice(0, 37), wire.slice(37)])
    } as AxiosResponse

    const result = await normalizeStreamingCompletionResult(
      response,
      { dutyType: LLMDuties.ReAct, systemPrompt: '', onReasoningToken },
      LLMProviders.OpenAI
    )

    expect(result).toMatchObject({
      rawResult: 'Checking the weather.',
      reasoning: summaries.join('\n\n'),
      usedInputTokens: 24,
      usedOutputTokens: 9,
      toolCalls: [{
        id: 'call-weather',
        type: 'function',
        function: { name: 'getWeather', arguments: '{"city":"Shanghai"}' }
      }]
    })
    expect(onReasoningToken.mock.calls.map(([chunk]) => chunk).join('')).toBe(summaries.join('\n\n'))
  })

  it('preserves compatible reasoning, text deltas, and trailing usage', async () => {
    const onToken = vi.fn()
    const onReasoningToken = vi.fn()
    const events = [
      { choices: [{ delta: { reasoning_content: 'Check the conditions.' } }] },
      { choices: [{ delta: { reasoning_content: '\n\n' } }] },
      { choices: [{ delta: { reasoning_content: '**Prepare the reply**' } }] },
      { choices: [{ delta: { content: 'Hello ' } }] },
      { choices: [{ delta: { content: 'world' }, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 12, completion_tokens: 5 } }
    ]
    const wire = events.map((event) => `data: ${JSON.stringify(event)}`).join('\n\n')
    const response = { data: Readable.from([wire]) } as AxiosResponse

    const result = await normalizeStreamingCompletionResult(
      response,
      { dutyType: LLMDuties.ReAct, systemPrompt: '', onToken, onReasoningToken },
      LLMProviders.Celeris
    )

    expect(result).toMatchObject({
      rawResult: 'Hello world',
      reasoning: 'Check the conditions.\n\n**Prepare the reply**',
      usedInputTokens: 12,
      usedOutputTokens: 5,
      finishReason: 'stop'
    })
    expect(onToken.mock.calls.map(([chunk]) => chunk).join('')).toBe('Hello world')
    expect(onReasoningToken).toHaveBeenCalledWith('Check the conditions.')
    expect(onReasoningToken.mock.calls.map(([chunk]) => chunk).join(''))
      .toBe(result.reasoning)
  })
})
