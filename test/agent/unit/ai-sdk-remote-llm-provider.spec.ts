import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import path from 'node:path'
import axios from 'axios'

import type { ResolvedLLMTarget } from '@/core/llm-manager/llm-routing'
import type {
  CompletionParams,
  OpenAIToolCall,
  PromptOrChatHistory
} from '@/core/llm-manager/types'
import { InferencePurpose, LLMDuties, LLMProviders, ProviderConnectionErrorCode } from '@/core/llm-manager/types'
import OpenRouterLLMProvider from '@/core/llm-manager/llm-providers/openrouter/openrouter-llm-provider'
import OpenAILLMProvider from '@/core/llm-manager/llm-providers/openai/openai-llm-provider'
import CelerisLLMProvider from '@/core/llm-manager/llm-providers/celeris/celeris-llm-provider'
import MiniMaxLLMProvider from '@/core/llm-manager/llm-providers/minimax/minimax-llm-provider'
import MistralLLMProvider from '@/core/llm-manager/llm-providers/mistral/mistral-llm-provider'
import ZAILLMProvider from '@/core/llm-manager/llm-providers/zai/zai-llm-provider'
import GroqLLMProvider from '@/core/llm-manager/llm-providers/groq/groq-llm-provider'
import DeepSeekLLMProvider from '@/core/llm-manager/llm-providers/deepseek/deepseek-llm-provider'
import AnthropicLLMProvider from '@/core/llm-manager/llm-providers/anthropic/anthropic-llm-provider'
import HuggingFaceLLMProvider from '@/core/llm-manager/llm-providers/huggingface/huggingface-llm-provider'
import AISDKRemoteLLMProvider from '@/core/llm-manager/llm-providers/ai-sdk-remote-llm-provider'
import LlamaCPPLLMProvider from '@/core/llm-manager/llm-providers/llamacpp/llamacpp-llm-provider'
import { appendLlamaCPPToolDefinitions, prepareLlamaCPPToolDispatch } from '@/core/llm-manager/llm-providers/llamacpp/llamacpp-tool-dispatch'
import { ProviderPromptCache } from '@/core/llm-manager/llm-providers/prompt-cache'
import { AGENT_PROMPT_CACHE_KEY } from '@/core/llm-manager/llm-duties/react-llm-duty/agent-constants'
import { AgentPromptPhase } from '@/core/llm-manager/inference-contract'
import { runWithProfileContext } from '@/core/profile-runtime/profile-context'
import { readCompletionAccounting } from '@/core/llm-manager/llm-usage/usage-accounting'
import { runWithInferencePurpose } from '@/core/llm-manager/llm-usage/usage-context'
import { CONFIG_MANAGER } from '@/config'
import {
  getActiveTurnInference,
  getActiveConversationSessionId,
  runWithConversationSession
} from '@/core/session-manager/session-context'
import {
  InferenceAuthMode,
  InferenceCredentialSource,
  type TurnInference
} from '@/core/llm-manager/inference-metadata'
import { AgentAnswerStream } from '@/core/llm-manager/llm-duties/react-llm-duty/agent-answer-stream'
import { normalizeCompletionResultForOpenAICompatibleProvider } from '@/core/llm-manager/llm-provider/llm-provider-response'
import { ProviderRequestActivity } from '@/core/llm-manager/llm-provider/provider-request-activity'
import { describeLlamaCPPContextPlan, getLlamaCPPModelArguments, LlamaCPPExecutionMode, resolveLlamaCPPContextPlan } from '@/core/llm-manager/llm-providers/llamacpp/llamacpp-context'
import { RuntimeHelper } from '@/helpers/runtime-helper'
import { SystemHelper } from '@/helpers/system-helper'
import { CPUArchitectures } from '@/types'

const mediaMocks = vi.hoisted(() => ({
  persist: vi
    .fn()
    .mockResolvedValue({ artifacts: [{ id: 'image', filename: 'image.png' }] })
}))
const accountMocks = vi.hoisted(() => ({
  getCredentials: vi.fn(),
  markNeedsAttention: vi.fn()
}))
vi.mock('@/core/llm-manager/llm-accounts', () => ({
  MODEL_ACCOUNT_STORE: accountMocks
}))

const websocketMocks = vi.hoisted(() => ({
  create: vi.fn(),
  preconnect: vi.fn(),
  fetch: vi.fn(),
  close: vi.fn()
}))

vi.mock('@/core/llm-manager/llm-providers/openai/openai-responses-websocket', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/core/llm-manager/llm-providers/openai/openai-responses-websocket')>(),
  OpenAIResponsesWebSocket: class {
    constructor(url: string, headers: Record<string, string>) {
      return websocketMocks.create({ url, headers })
    }
  }
}))

vi.mock('@/core/llm-manager/media-generation/media-generation-service', () => ({
  persistGeneratedFiles: mediaMocks.persist
}))
vi.mock('@/core/session-manager/session-context', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/core/session-manager/session-context')>(),
  getActiveConversationSessionId: vi.fn((): string => 'media-session')
}))

const openRouterMocks = vi.hoisted(() => {
  const languageModel = {
    doGenerate: vi.fn(),
    doStream: vi.fn()
  }
  const chat = vi.fn(() => languageModel)
  const createOpenRouter = vi.fn(() => ({
    chat
  }))

  return {
    chat,
    createOpenRouter,
    languageModel
  }
})

vi.mock('@openrouter/ai-sdk-provider', () => ({
  createOpenRouter: openRouterMocks.createOpenRouter
}))

vi.mock('@/config', async () => {
  const { readFileSync } = await import('node:fs')
  const { parse } = await import('yaml')
  const config = parse(readFileSync(new URL('../../../config.sample.yml', import.meta.url), 'utf8'))

  return { CONFIG_MANAGER: {
    getProviderAPIKeyEnv: vi.fn(() => null),
    getProviderAPIKey: vi.fn(() => 'test-openrouter-key'),
    getProviderBaseURL: vi.fn(() => null),
    resolveSecretReference: vi.fn(() => ''),
    getConfig: vi.fn(() => config)
  } }
})

vi.mock('@/helpers/log-helper', () => ({
  LogHelper: {
    title: vi.fn(),
    success: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    warning: vi.fn(),
    error: vi.fn()
  }
}))

interface ProviderWithPrivateCallOptions {
  config: { flavor: string }
  buildCallOptions(
    prompt: PromptOrChatHistory,
    completionParams: CompletionParams
  ): Record<string, unknown>
  runChatCompletion(
    prompt: PromptOrChatHistory,
    completionParams: CompletionParams
  ): Promise<{ data: Record<string, unknown> }>
}

function createOpenRouterProvider(model = 'qwen/qwen3.8-flash'): ProviderWithPrivateCallOptions {
  const target: ResolvedLLMTarget = {
    provider: LLMProviders.OpenRouter,
    model,
    label: `openrouter/${model}`,
    isLocal: false,
    isEnabled: true,
    isResolved: true
  }

  return new OpenRouterLLMProvider(target) as unknown as ProviderWithPrivateCallOptions
}

function createCompletionParams(
  data: CompletionParams['data']
): CompletionParams {
  return {
    dutyType: LLMDuties.ReAct,
    systemPrompt: 'Plan the next step.',
    data
  }
}

const TOOL = {
  type: 'function' as const,
  function: {
    name: 'read_file',
    parameters: { type: 'object', properties: { path: { type: 'string' } } }
  }
}
const PARAMS = {
  dutyType: LLMDuties.ReAct,
  systemPrompt: 'Read the requested file.',
  tools: [TOOL],
  toolChoice: 'auto' as const,
  reasoningMode: 'on' as const
}
const TARGET = {
  label: 'Test provider',
  isEnabled: true,
  isLocal: false,
  isResolved: true,
  accountCredentials: { api_key: 'fixture-key' }
}
const CHAT_RESPONSE = {
  id: 'response-1',
  created: 1,
  model: 'fixture-model',
  choices: [{
    index: 0,
    finish_reason: 'tool_calls',
    message: {
      role: 'assistant',
      content: '',
      reasoning_content: 'Inspect the file.',
      tool_calls: [{
        id: 'call-1',
        type: 'function',
        function: { name: 'read_file', arguments: '{"path":"README.md"}' }
      }]
    }
  }],
  usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_cache_hit_tokens: 80 }
}

/**
 * Builds an empty response with the provider's explicit completion signal.
 */
function createCompletedResponsesStream(): Response {
  const event = {
    type: 'response.completed',
    response: {
      id: 'resp_completed',
      created_at: 1,
      model: 'gpt-6.1-sol',
      status: 'completed',
      output: [],
      usage: { input_tokens: 0, output_tokens: 0 }
    }
  }

  return new Response(`data: ${JSON.stringify(event)}\n\n`, {
    headers: { 'content-type': 'text/event-stream' }
  })
}

describe('AISDKRemoteLLMProvider', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it.each([
    {
      platform: 'Windows', resolve: path.win32.resolve,
      configured: 'E:/models/archive/../example.gguf', loaded: 'E:\\models\\example.gguf'
    },
    {
      platform: 'POSIX', resolve: path.posix.resolve,
      configured: '/models/archive/../example.gguf', loaded: '/models/example.gguf'
    }
  ])('recognizes equivalent absolute model paths on $platform', async ({ resolve, configured, loaded }) => {
    vi.spyOn(path, 'resolve').mockImplementation(resolve)
    const log = vi.spyOn(LlamaCPPLLMProvider as unknown as {
      writeServerLogLine(line: string): void
    }, 'writeServerLogLine').mockImplementation(() => undefined)
    vi.spyOn(axios, 'get').mockImplementation(async (url) => ({
      data: String(url).endsWith('/props')
        ? { model_path: loaded, default_generation_settings: { n_ctx: 16_384 } }
        : { data: [{ id: loaded }] }
    }))
    vi.spyOn(axios, 'post').mockResolvedValue({ data: { input_tokens: 100 } })
    const provider = new LlamaCPPLLMProvider({
      ...TARGET, provider: LLMProviders.LlamaCPP, model: configured
    })

    try {
      await provider.boot()

      expect(provider.isServerReady()).toBe(true)
      expect(provider.modelName).toBe(loaded)
      expect(provider.nativeContextWindowTokens).toBe(16_384)
    } finally {
      provider.dispose()
      log.mockRestore()
    }
  })

  it('refreshes a cached llama.cpp provider after launch settings change and active inference finishes', async () => {
    const model = path.resolve('local-model')
    const config = CONFIG_MANAGER.getConfig()
    const settings: { context_size?: number, base_url?: string } = {}
    vi.mocked(CONFIG_MANAGER.getConfig).mockReturnValue({
      llm: { providers: { llamacpp: settings } }
    } as ReturnType<typeof CONFIG_MANAGER.getConfig>)
    const log = vi.spyOn(LlamaCPPLLMProvider as unknown as {
      writeServerLogLine(line: string): void
    }, 'writeServerLogLine').mockImplementation(() => undefined)
    const get = vi.spyOn(axios, 'get').mockImplementation(async (url) => ({
      data: String(url).endsWith('/props')
        ? { model_path: model, default_generation_settings: { n_ctx: settings.context_size ?? 16_384 } }
        : { data: [{ id: model }] }
    }))
    vi.spyOn(axios, 'post').mockResolvedValue({ data: { input_tokens: 100 } })
    const provider = new LlamaCPPLLMProvider({ ...TARGET, provider: LLMProviders.LlamaCPP, model })

    try {
      await provider.boot()
      expect(provider.nativeContextWindowTokens).toBe(16_384)
      const release = await provider.acquireInference({ dutyType: LLMDuties.ReAct })
      settings.context_size = 32_768
      expect(provider.isServerReady()).toBe(false)
      expect(provider.nativeContextWindowTokens).toBeUndefined()
      const boot = provider.boot()
      await Promise.resolve()
      expect(provider.isServerReady()).toBe(false)
      release()
      await boot
      expect(provider.nativeContextWindowTokens).toBe(32_768)

      settings.base_url = 'http://127.0.0.1:8090/v1'
      await provider.boot()
      expect(get).toHaveBeenCalledWith('http://127.0.0.1:8090/v1/models', expect.anything())
    } finally {
      vi.mocked(CONFIG_MANAGER.getConfig).mockReturnValue(config)
      provider.dispose()
      log.mockRestore()
    }
  })

  it.each([false, true])('sends uploaded images and tool previews only when llama.cpp reports vision (%s)', async (vision) => {
    const model = path.resolve('local-model')
    const log = vi.spyOn(LlamaCPPLLMProvider as unknown as {
      writeServerLogLine(line: string): void
    }, 'writeServerLogLine').mockImplementation(() => undefined)
    const get = vi.spyOn(axios, 'get').mockImplementation(async (url) => ({
      data: String(url).endsWith('/props')
        ? { model_path: model, modalities: { vision }, default_generation_settings: { n_ctx: 16_384 } }
        : { data: [{ id: model }] }
    }))
    const post = vi.spyOn(axios, 'post').mockResolvedValue({ data: { input_tokens: 100 } })
    const fetch = vi.fn().mockResolvedValue(Response.json(CHAT_RESPONSE))
    vi.stubGlobal('fetch', fetch)
    const provider = new LlamaCPPLLMProvider({ ...TARGET, provider: LLMProviders.LlamaCPP, model })

    try {
      await provider.runChatCompletion([
        { role: 'user', content: 'Compare the attached and observed images.',
          files: [{ dataBase64: 'dXBsb2Fk', mediaType: 'image/png' }] },
        { role: 'assistant', content: '', toolCalls: [
          { id: 'preview', type: 'function', function: { name: 'observe', arguments: '{}' } }
        ] },
        { role: 'tool', content: 'Observed screen.', toolCallId: 'preview', toolName: 'observe',
          files: [{ dataBase64: 'c2NyZWVu', mediaType: 'image/png' }] }
      ], { ...createCompletionParams(null), shouldStream: false })

      const body = JSON.parse(fetch.mock.calls[0]![1].body)
      const parts = body.messages.flatMap((message: { content?: unknown[] }) =>
        Array.isArray(message.content) ? message.content : [])
      const images = parts.filter((part: { type: string }) => part.type === 'image_url')

      expect(images).toEqual(vision ? [
        { type: 'image_url', image_url: expect.objectContaining({ url: 'data:image/png;base64,dXBsb2Fk' }) },
        { type: 'image_url', image_url: expect.objectContaining({ url: 'data:image/png;base64,c2NyZWVu' }) }
      ] : [])
      expect(post.mock.calls.at(-1)?.[1]).toMatchObject({ messages: body.messages })
      expect(JSON.stringify(body.messages)).toContain('Observed screen.')
    } finally {
      provider.dispose()
      get.mockRestore()
      log.mockRestore()
    }
  })

  it('reports reasoning levels advertised by the managed model', async () => {
    const model = path.resolve('Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf')
    const log = vi.spyOn(LlamaCPPLLMProvider as unknown as {
      writeServerLogLine(line: string): void
    }, 'writeServerLogLine').mockImplementation(() => undefined)
    const get = vi.spyOn(axios, 'get').mockImplementation(async (url) => ({
      data: String(url).endsWith('/props')
        ? { model_path: model, chat_template_caps: { reasoning_effort_levels: ['low', 'medium', 'xhigh'] } }
        : { data: [{ id: model }] }
    }))
    const provider = new LlamaCPPLLMProvider({
      ...TARGET, provider: LLMProviders.LlamaCPP, model
    })

    try {
      await provider.boot()

      expect(provider.nativeReasoningEffortLevels).toEqual(['low', 'medium', 'xhigh'])
    } finally {
      provider.dispose()
      get.mockRestore()
      log.mockRestore()
    }
  })

  it('fits direct llama.cpp output to the context when the caller supplies no cap', async () => {
    const model = path.resolve('local-model')
    const log = vi.spyOn(LlamaCPPLLMProvider as unknown as {
      writeServerLogLine(line: string): void
    }, 'writeServerLogLine').mockImplementation(() => undefined)
    const get = vi.spyOn(axios, 'get').mockImplementation(async (url) => ({
      data: String(url).endsWith('/props')
        ? { model_path: model, default_generation_settings: { n_ctx: 4_096 } }
        : { data: [{ id: model }] }
    }))
    const post = vi.spyOn(axios, 'post').mockImplementation(async (url) => ({
      data: String(url).endsWith('/input_tokens') ? { input_tokens: 100 } : CHAT_RESPONSE
    }))
    const provider = new LlamaCPPLLMProvider({ ...TARGET, provider: LLMProviders.LlamaCPP, model })

    try {
      await provider.boot()

      const response = await provider.runChatCompletion('Reply briefly.', createCompletionParams(null))

      expect(post.mock.calls.at(-1)?.[1]).toMatchObject({ max_tokens: 3_932 })
      expect(response).toMatchObject({ effectiveMaxTokens: 3_932 })
    } finally {
      provider.dispose()
      get.mockRestore()
      post.mockRestore()
      log.mockRestore()
    }
  })

  it('uses the Qwen4 sampling preset for the active thinking mode', async () => {
    const model = path.resolve('Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf')
    vi.spyOn(axios, 'get').mockImplementation(async (url) => ({
      data: String(url).endsWith('/props') ? { model_path: model } : { data: [{ id: model }] }
    }))
    const post = vi.spyOn(axios, 'post').mockResolvedValue(CHAT_RESPONSE)
    const provider = new LlamaCPPLLMProvider({ ...TARGET, provider: LLMProviders.LlamaCPP, model })

    try {
      await provider.boot()
      await provider.runChatCompletion('Answer briefly.', createCompletionParams(null))
      await provider.runChatCompletion('Answer briefly.', {
        ...createCompletionParams(null), disableThinking: true
      })

      expect(post.mock.calls[0]?.[1]).toMatchObject({
        temperature: 1, top_p: 0.95, top_k: 20, min_p: 0
      })
      expect(post.mock.calls[1]?.[1]).toMatchObject({
        temperature: 0.7, top_p: 0.8, top_k: 20, min_p: 0, presence_penalty: 1.5,
        chat_template_kwargs: { enable_thinking: false }
      })
    } finally {
      provider.dispose()
    }
  })

  it('uses Glimmer’s sampling preset and a supported effort for each request', async () => {
    const model = path.resolve('Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf')
    vi.spyOn(axios, 'get').mockImplementation(async (url) => ({
      data: String(url).endsWith('/props') ? { model_path: model } : { data: [{ id: model }] }
    }))
    const post = vi.spyOn(axios, 'post').mockResolvedValue(CHAT_RESPONSE)
    const provider = new LlamaCPPLLMProvider({ ...TARGET, provider: LLMProviders.LlamaCPP, model })

    try {
      await provider.boot()
      await provider.runChatCompletion('Answer briefly.', {
        ...createCompletionParams(null), reasoningEffort: 'medium'
      })
      await provider.runChatCompletion('Answer briefly.', {
        ...createCompletionParams(null), disableThinking: true
      })

      expect(post.mock.calls[0]?.[1]).toMatchObject({
        temperature: 1, top_p: 0.95, top_k: 64, min_p: 0, reasoning_effort: 'medium',
        chat_template_kwargs: { reasoning_effort: 'medium' }
      })
      expect(post.mock.calls[1]?.[1]).toMatchObject({
        reasoning_effort: 'low', chat_template_kwargs: { reasoning_effort: 'low' }
      })
    } finally {
      provider.dispose()
    }
  })

  it('preserves local tool history while the callable catalog changes', () => {
    const list = {
      type: 'function' as const,
      function: { name: 'list_files', parameters: { type: 'object' } }
    }
    const read = {
      type: 'function' as const,
      function: { name: 'read_file', parameters: { type: 'object' } }
    }
    const transcript: Exclude<PromptOrChatHistory, string> = [
      { role: 'user', content: 'List the files in this workspace.' }
    ]

    appendLlamaCPPToolDefinitions(transcript, [list])
    const first = prepareLlamaCPPToolDispatch(transcript, [list])
    const name = first.tools[0]!.function.name
    const dispatched: OpenAIToolCall = {
      id: 'list-call',
      type: 'function',
      function: {
        name,
        arguments: JSON.stringify({ name: list.function.name, arguments: {} })
      }
    }
    const call = first.decode(dispatched)!

    expect(call.function.name).toBe(list.function.name)
    transcript.push(
      { role: 'assistant', content: '', toolCalls: [call] },
      { role: 'tool', content: 'report.txt', toolCallId: call.id, toolName: call.function.name }
    )
    appendLlamaCPPToolDefinitions(transcript, [read])
    const second = prepareLlamaCPPToolDispatch(transcript, [read])

    expect(second.tools).toEqual(first.tools)
    expect(second.prompt.slice(0, first.prompt.length)).toEqual(first.prompt)
    expect(second.prompt[2]).toMatchObject({ toolCalls: [dispatched] })
    expect(second.prompt[3]).toMatchObject({ toolCallId: call.id, toolName: call.function.name })
    expect(second.decode(dispatched)).toBeUndefined()
    expect(second.decode({
      ...dispatched,
      function: { name, arguments: '{"name":"read_file","arguments":[]}' }
    })).toBeUndefined()
  })

  it.each([InferencePurpose.PulsePlanning, InferencePurpose.PulseReaction])('keeps %s behind the whole owner turn while allowing active inference to finish', async (usagePurpose) => {
    const provider = new LlamaCPPLLMProvider({ ...TARGET, provider: LLMProviders.LlamaCPP, model: 'local-model' })
    let releaseActive: (() => void) | undefined
    let releaseOwner: (() => void) | undefined
    let endTurn: (() => void) | undefined
    try {
      releaseActive = await provider.acquireInference({ dutyType: LLMDuties.Inference, usagePurpose })
      endTurn = provider.beginForegroundTurn()
      let ownerStarted = false
      let nextPulseStarted = false
      const owner = provider.acquireInference({ dutyType: LLMDuties.ReAct }).then((release) => {
        ownerStarted = true
        return release
      })
      const nextPulse = provider.acquireInference({ dutyType: LLMDuties.Inference, usagePurpose }).then((release) => {
        nextPulseStarted = true
        release()
      })
      await Promise.resolve()
      expect(ownerStarted).toBe(false)
      releaseActive()
      releaseOwner = await owner
      expect(ownerStarted).toBe(true)
      expect(nextPulseStarted).toBe(false)
      releaseOwner()
      await Promise.resolve()
      expect(nextPulseStarted).toBe(false)
      endTurn()
      await nextPulse
      expect(nextPulseStarted).toBe(true)
    } finally {
      releaseActive?.()
      releaseOwner?.()
      endTurn?.()
      provider.dispose()
    }
  })

  it.each([
    { shouldStream: false, disableThinking: false, levels: ['low', 'high'] },
    { shouldStream: false, disableThinking: true, levels: ['low', 'high'] },
    { shouldStream: true, disableThinking: true, levels: ['low', 'high'] },
    { shouldStream: true, disableThinking: true, levels: ['none', 'low', 'high'] },
    { shouldStream: true, disableThinking: false, levels: ['low', 'high'] },
    { shouldStream: true, disableThinking: false, levels: undefined }
  ])('preserves llama.cpp output constraints and supported thinking controls (%j)', async ({
    shouldStream, disableThinking, levels
  }) => {
    const model = path.resolve('local-model')
    const log = vi.spyOn(LlamaCPPLLMProvider as unknown as {
      writeServerLogLine(line: string): void
    }, 'writeServerLogLine').mockImplementation(() => undefined)
    const get = vi.spyOn(axios, 'get').mockImplementation(async (url) => ({
      data: String(url).endsWith('/props')
        ? {
            model_path: model, default_generation_settings: { n_ctx: 1_024 },
            chat_template_caps: { reasoning_effort_levels: levels }
          }
        : { data: [{ id: model }] }
    }))
    const post = vi.spyOn(axios, 'post').mockResolvedValue({ data: { input_tokens: 100 } })
    const promptSamples = [80, 90, 90, 100].map((processed) => ({
      choices: [{ index: 0, delta: { role: 'assistant', content: null } }],
      prompt_progress: { total: 100, cache: 80, processed, time_ms: 15 }
    }))
    const responseStream = [...promptSamples,
      { choices: [{ index: 0, delta: { content: '{"safe":true}' } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], timings: { prompt_ms: 25 } }
    ].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n'
    const fetch = vi.fn().mockResolvedValue(shouldStream
      ? new Response(responseStream, {
          headers: { 'content-type': 'text/event-stream' }
        })
      : Response.json({
          ...CHAT_RESPONSE,
          timings: { prompt_ms: 25 },
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '{"safe":true}' } }]
        }))
    vi.stubGlobal('fetch', fetch)
    const provider = new LlamaCPPLLMProvider({
      ...TARGET, provider: LLMProviders.LlamaCPP, model
    })

    try {
      await provider.boot()
      expect(provider.nativeContextWindowTokens).toBe(1_024)
      const onStreamEvent = vi.fn()
      await provider.runChatCompletion('Verify.', {
        ...createCompletionParams({
          type: 'object', properties: { safe: { type: 'boolean' } },
          required: ['safe'], additionalProperties: false
        }),
        shouldStream, disableThinking, reasoningEffort: 'low', maxTokens: 2_048, onStreamEvent
      })

      const { return_progress: progress, ...body } = JSON.parse(fetch.mock.calls[0]![1].body)
      expect(progress).toBe(shouldStream ? true : undefined)
      expect(onStreamEvent.mock.calls.filter(([event]) => event.type === 'prompt-processing-progress'))
        .toHaveLength(shouldStream ? 2 : 0)
      expect(onStreamEvent).toHaveBeenCalledWith({ type: 'prompt-processing-timing', promptProcessingMs: 25 })
      expect(body.response_format).toMatchObject({
        type: 'json_schema', json_schema: { schema: { required: ['safe'], additionalProperties: false } }
      })
      const thinkingEnabled = shouldStream && !disableThinking
      expect(body.chat_template_kwargs.enable_thinking).toBe(thinkingEnabled)
      const expectedEffort = disableThinking ? 'none' : thinkingEnabled ? 'low' : undefined
      if (expectedEffort && levels?.includes(expectedEffort)) {
        expect(body.reasoning_effort).toBe(expectedEffort)
      } else {
        expect(body).not.toHaveProperty('reasoning_effort')
      }
      expect(body).not.toHaveProperty('reasoning_format')
      expect(body.max_tokens).toBe(860)
      expect(post.mock.calls.at(-1)?.[1]).toEqual({ ...body, stream: false, max_tokens: 2_048 })

      post.mockResolvedValue({ data: { input_tokens: 1_024 } })
      await expect(provider.runChatCompletion('Verify.', {
        ...createCompletionParams({ type: 'object', properties: {} }), shouldStream
      })).rejects.toMatchObject({ code: 'context_length_exceeded' })
      expect(fetch).toHaveBeenCalledTimes(1)
    } finally {
      provider.dispose()
      get.mockRestore()
      post.mockRestore()
      log.mockRestore()
    }
  })

  it.each([
    { shouldStream: false, subscription: false },
    { shouldStream: true, subscription: false },
    { shouldStream: true, subscription: true }
  ])('persists and replays automatic compaction (stream=$shouldStream, subscription=$subscription)', async ({ shouldStream, subscription }) => {
    const output = [
      { type: 'compaction', id: 'cmp-old', encrypted_content: 'old-window' },
      { type: 'compaction', id: 'cmp-1', encrypted_content: 'opaque-window' },
      { type: 'reasoning', id: 'rs-retained', encrypted_content: 'opaque-reasoning', summary: [] },
      { type: 'function_call', id: 'fc-retained', call_id: 'call-retained', name: 'read_file', arguments: '{}', status: 'completed'  }
    ]
    const response = {
      id: 'resp-compact', created_at: 1, model: 'gpt-6.1-sol', status: 'completed',
      output, usage: { input_tokens: 100_000, output_tokens: 200, total_tokens: 100_200 }
    }
    const events = [
      { type: 'response.created', response: { ...response, output: [], status: 'in_progress' } },
      ...output.flatMap((item, output_index) => [
        { type: 'response.output_item.added', output_index, item },
        ...(item.type === 'compaction'
          ? [{ type: 'response.compaction.compacting', output_index, item_id: item.id }]
          : []),
        { type: 'response.output_item.done', output_index, item }
      ]),
      { type: 'response.completed', response: subscription ? { ...response, output: [] } : response }
    ]
    if (subscription) {
      vi.spyOn(globalThis, 'fetch').mockImplementation(websocketMocks.fetch)
      accountMocks.getCredentials
        .mockResolvedValueOnce({ auth_kind: 'chatgpt', auth_flow: 'codex', chatgpt_account_id: 'workspace', access_token: 'expired-token' })
        .mockResolvedValue({ auth_kind: 'chatgpt', auth_flow: 'codex', chatgpt_account_id: 'workspace', access_token: 'fresh-token' })
      websocketMocks.fetch.mockResolvedValueOnce(Response.json({}, { status: 401 }))
    }
    websocketMocks.fetch.mockImplementation(async () => shouldStream
      ? new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
          headers: { 'content-type': 'text/event-stream' }
        })
      : Response.json(response))
    const target = {
      ...TARGET, provider: LLMProviders.OpenAI, model: 'gpt-6.1-sol',
      ...(subscription ? { accountCredentials: {
        auth_kind: 'chatgpt', auth_flow: 'codex', chatgpt_account_id: 'workspace', account_id: 'account', access_token: 'expired-token'
      } } : {})
    }
    const provider = new OpenAILLMProvider(target)
    const transcript: PromptOrChatHistory = [{ role: 'user', content: 'Read the file.' }]
    const onStreamEvent = vi.fn()
    const params = {
      ...PARAMS, dutyType: LLMDuties.ReAct, shouldStream, onStreamEvent,
      promptCacheKey: AGENT_PROMPT_CACHE_KEY
    }
    const result = await provider.runChatCompletion(transcript, params)
    const normalized = normalizeCompletionResultForOpenAICompatibleProvider(result)
    const context = normalized.compactionContext!
    const body = JSON.parse(websocketMocks.fetch.mock.calls.at(-1)![1].body)

    expect(body.context_management).toEqual([{ type: 'compaction', compact_threshold: subscription ? 450_000 : 945_000 }])
    expect(onStreamEvent).toHaveBeenCalledWith(expect.objectContaining({
      type: 'request-dispatched',
      nativeCompactionThresholdTokens: body.context_management[0].compact_threshold
    }))
    expect(body.store).toBe(false)
    expect(context.output).toEqual(output.slice(1))
    expect(context.sourceTranscript[0]).toEqual(transcript[0])
    expect(normalized.toolCalls?.[0]?.id).toBe('call-retained')
    if (shouldStream) {
      expect(onStreamEvent.mock.calls.map(([event]) => event.type).filter((type) =>
        type === 'compaction-start' || type === 'compaction-end'
      )).toEqual([
        'compaction-start', 'compaction-start', 'compaction-end',
        'compaction-start', 'compaction-start', 'compaction-end'
      ])
    }
    if (subscription) {
      expect(accountMocks.getCredentials).toHaveBeenCalledWith('account', undefined, true)
      expect(new Headers(websocketMocks.fetch.mock.calls.at(-1)![1].headers).get('authorization')).toBe('Bearer fresh-token')
    }

    // Resume through a fresh provider, including tool results after the window.
    const replay = JSON.parse(JSON.stringify([
      { role: 'assistant', content: 'Provider response', toolCalls: normalized.toolCalls, compactionContext: context },
      { role: 'tool', toolCallId: 'call-retained', toolName: 'read_file', content: 'Retained evidence.' }
    ]))
    const resumed = new OpenAILLMProvider(target)
    await resumed.runChatCompletion(replay, params)
    const replayBody = JSON.parse(websocketMocks.fetch.mock.calls.at(-1)![1].body)
    expect(replayBody.input.slice(1, 1 + context.output.length)).toEqual(context.output)
    expect(replayBody.input.at(-1)).toMatchObject({ type: 'function_call_output', call_id: 'call-retained', output: 'Retained evidence.' })
    expect(JSON.stringify(replayBody)).not.toContain('Read the file.')
    expect(JSON.stringify(replayBody)).not.toContain('Provider response')
    expect(replayBody.input.filter((item: Record<string, unknown>) => item['type'] === 'function_call')).toHaveLength(1)
    expect(onStreamEvent).toHaveBeenCalledWith(expect.objectContaining({
      type: 'prompt-cache',
      promptCache: expect.objectContaining({ compactionItems: 1, preCompactionItems: 0 })
    }))
    const next = normalizeCompletionResultForOpenAICompatibleProvider(
      await resumed.runChatCompletion(replay, params)
    ).compactionContext!
    expect(next.sourceTranscript.some((message) => message.role === 'assistant' && message.compactionContext)).toBe(false)
    expect(JSON.stringify(next.sourceTranscript)).toContain('Retained evidence.')
    resumed.dispose()
    provider.dispose()
  })

  it('measures compaction before terminal completion without SDK buffering or duplicate intervals', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(1_000)
    let controller!: ReadableStreamDefaultController<Uint8Array>
    websocketMocks.fetch.mockResolvedValueOnce(new Response(new ReadableStream({
      start(streamController): void {
        controller = streamController
      }
    }), { headers: { 'content-type': 'text/event-stream' } }))
    const provider = new OpenAILLMProvider({
      ...TARGET, provider: LLMProviders.OpenAI, model: 'gpt-6.1-sol'
    })
    const item = { type: 'compaction', id: 'cmp-measured', encrypted_content: 'opaque-window' }
    const response = {
      id: 'resp-measured', created_at: 1, model: 'gpt-6.1-sol', status: 'completed',
      output: [item], usage: { input_tokens: 100_000, output_tokens: 200, total_tokens: 100_200 }
    }
    const activity = new ProviderRequestActivity()
    const started = Promise.withResolvers<void>()
    const ended = Promise.withResolvers<void>()
    const onStreamEvent: CompletionParams['onStreamEvent'] = (event) => {
      activity.observe(event)
      if (event.type === 'compaction-start') {
        started.resolve()
      } else if (event.type === 'compaction-end') {
        ended.resolve()
      }
    }
    const send = (event: Record<string, unknown>): void => {
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`))
    }

    try {
      const pending = provider.runChatCompletion([{ role: 'user', content: 'Retain the evidence.' }], {
        ...PARAMS, shouldStream: true, onStreamEvent
      })
      send({ type: 'response.created', response: { ...response, output: [], status: 'in_progress' } })
      send({ type: 'response.output_item.added', output_index: 0, item })
      await started.promise
      expect(activity.snapshot()).toMatchObject({
        providerCompleted: false, compactionCount: 1, compactionDurationMs: 0
      })

      vi.setSystemTime(2_000)
      send({ type: 'response.compaction.compacting', output_index: 0, item_id: item.id })
      vi.setSystemTime(5_000)
      send({ type: 'response.output_item.done', output_index: 0, item })
      await ended.promise
      expect(activity.snapshot()).toMatchObject({
        providerCompleted: false, compactionCount: 1, compactionDurationMs: 4_000
      })

      vi.setSystemTime(7_000)
      send({ type: 'response.completed', response })
      const result = normalizeCompletionResultForOpenAICompatibleProvider(await pending)
      expect(result.compactionContext?.output).toEqual([item])
      expect(activity.snapshot()).toMatchObject({
        providerCompleted: true, compactionCount: 1, compactionDurationMs: 4_000
      })
    } finally {
      provider.dispose()
      vi.useRealTimers()
    }
  })

  it('omits automatic compaction during portable recovery', async () => {
    websocketMocks.fetch.mockResolvedValueOnce(Response.json({
      id: 'resp', created_at: 1, model: 'gpt-6.1-sol', status: 'completed',
      output: [], usage: { input_tokens: 100, output_tokens: 0, total_tokens: 100 }
    }))
    const provider = new OpenAILLMProvider({ ...TARGET, provider: LLMProviders.OpenAI, model: 'gpt-6.1-sol' })
    const onStreamEvent = vi.fn()
    await provider.runChatCompletion([{ role: 'user', content: 'Continue.' }], {
      ...PARAMS, dutyType: LLMDuties.ReAct, shouldStream: false, disableContextCompaction: true,
      onStreamEvent
    })
    expect(JSON.parse(websocketMocks.fetch.mock.calls[0]![1].body).context_management).toBeUndefined()
    expect(onStreamEvent).toHaveBeenCalledWith(expect.objectContaining({
      type: 'request-dispatched', nativeCompactionThresholdTokens: null
    }))
    provider.dispose()
  })

  it.each([
    { model: 'gpt-5.4-mini', maxTokens: undefined, expected: 360_000 },
    { model: 'gpt-6.1-sol', maxTokens: 128_000, expected: 922_000 },
    { model: 'gpt-6.3-astra', maxTokens: undefined, expected: 922_000 },
    { model: 'gpt-6.2-sol', maxTokens: 4_000, expected: 922_000 },
    { model: 'uncatalogued-model', maxTokens: undefined, expected: undefined }
  ])('uses the endpoint window and output allowance for native compaction ($model)', async ({ model, maxTokens, expected }) => {
    websocketMocks.fetch.mockResolvedValueOnce(Response.json({
      id: 'resp', created_at: 1, model, status: 'completed',
      output: [], usage: { input_tokens: 100, output_tokens: 0, total_tokens: 100 }
    }))
    const provider = new OpenAILLMProvider({ ...TARGET, provider: LLMProviders.OpenAI, model })

    try {
      await provider.runChatCompletion([{ role: 'user', content: 'Continue.' }], {
        ...PARAMS, shouldStream: false, maxTokens
      })
      const body = JSON.parse(websocketMocks.fetch.mock.calls[0]![1].body)
      expect(body.context_management).toEqual(expected === undefined
        ? undefined
        : [{ type: 'compaction', compact_threshold: expected }]
      )
    } finally {
      provider.dispose()
    }
  })

  it.each(['connection', 'legacy endpoint', 'workspace'])('restores source evidence when compaction belongs to a different %s', async (difference) => {
    websocketMocks.fetch.mockImplementation(async () => new Response(`data: ${JSON.stringify({
      type: 'response.completed', response: {
        id: 'resp_empty', created_at: 1, model: 'gpt-6.1-sol', status: 'completed', output: [],
        usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 }
      }
    })}\n\n`, {
      headers: { 'content-type': 'text/event-stream' }
    }))
    const credentials = {
      auth_kind: 'chatgpt', auth_flow: 'codex', chatgpt_account_id: 'workspace',
      account_id: 'openai.owner', access_token: 'owner-token'
    }
    if (difference !== 'connection') {
      accountMocks.getCredentials.mockResolvedValue(credentials)
      vi.spyOn(globalThis, 'fetch').mockImplementation(websocketMocks.fetch)
    }
    const ownerProvider = new OpenAILLMProvider({
      ...TARGET, provider: LLMProviders.OpenAI, model: 'gpt-6.1-sol',
      ...(difference !== 'connection' ? { accountCredentials: {
        ...credentials,
        chatgpt_account_id: difference === 'workspace' ? 'old-workspace' : 'workspace'
      } } : {})
    })
    if (difference === 'legacy endpoint') {
      // Represents the binding saved before subscription transport migration.
      const previous = ownerProvider as unknown as { config: { baseURL: string } }
      previous.config.baseURL = 'https://api.openai.com/v1'
    }
    const provider = new OpenAILLMProvider({
      ...TARGET, provider: LLMProviders.OpenAI, model: 'gpt-6.1-sol',
      accountCredentials: difference === 'connection' ? { api_key: 'other-key' } : credentials
    })
    await provider.runChatCompletion([{
      role: 'assistant', content: '', compactionContext: {
        provider: LLMProviders.OpenAI, model: 'gpt-6.1-sol',
        binding: ownerProvider.compactionBinding,
        output: [{ type: 'compaction', id: 'cmp-foreign', encrypted_content: 'foreign-window' }],
        estimatedTokens: 100,
        sourceTranscript: [
          { role: 'user', content: 'Exact source request.' },
          {
            role: 'assistant', content: 'Original result.',
            reasoningItems: [{ provider: LLMProviders.OpenAI, id: 'rs-foreign', text: '', encryptedContent: 'foreign-reasoning' }]
          }
        ]
      }
    }], { ...PARAMS, shouldStream: true })

    const body = websocketMocks.fetch.mock.calls[0]![1].body
    expect(body).toContain('Exact source request.')
    expect(body).not.toContain('foreign-window')
    expect(body).not.toContain('foreign-reasoning')
    provider.dispose()
    ownerProvider.dispose()
  })


  it('streams Z.ai before completion and replays exact reasoning with reported cache hits', async () => {
    let controller: ReadableStreamDefaultController<Uint8Array>
    const fetch = vi.fn().mockResolvedValue(new Response(new ReadableStream({
      start(streamController): void {
        controller = streamController
      }
    }), { headers: { 'content-type': 'text/event-stream' } }))
    vi.stubGlobal('fetch', fetch)
    const provider = new ZAILLMProvider({
      provider: LLMProviders.ZAI, model: 'glm-5.4', label: 'Z.ai',
      isEnabled: true, isLocal: false, isResolved: true
    })
    const onToken = vi.fn()
    const onReasoningToken = vi.fn()
    const params = {
      ...createCompletionParams(null), shouldStream: true,
      reasoningMode: 'on' as const, onToken, onReasoningToken
    }
    const pending = provider.runChatCompletion('Check.', params)
    const write = (value: Record<string, unknown>): void => {
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(value)}\n\n`))
    }
    for (const reasoning of ['  ', 'check ', 'check ', '\n']) {
      write({ choices: [{ delta: { reasoning_content: reasoning } }] })
    }
    write({ choices: [{ delta: { content: 'Done.' } }] })
    await vi.waitFor(() => {
      expect(onToken).toHaveBeenCalledWith('Done.')
      expect(onReasoningToken.mock.calls.map(([chunk]) => chunk).join('')).toBe('  check check \n')
    })
    write({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: {
      prompt_tokens: 1_000, completion_tokens: 20,
      prompt_tokens_details: { cached_tokens: 512 },
      completion_tokens_details: { reasoning_tokens: 15 }
    } })
    controller!.close()
    const normalized = normalizeCompletionResultForOpenAICompatibleProvider(await pending)
    expect(normalized.accounting).toMatchObject({ cachedInputTokens: 512, reasoningOutputTokens: 15 })
    const reasoningItems = normalized.reasoningItems!
    expect(reasoningItems[0]!.text).toBe('  check check \n')

    fetch.mockResolvedValue(new Response(
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
    ))
    await provider.runChatCompletion([
      {
        role: 'user', content: 'Check.',
        files: [{ mediaType: 'image/png', dataBase64: 'AA==' }]
      },
      { role: 'assistant', content: '', reasoningItems,
        toolCalls: [{ id: 'call_1', type: 'function', function: { name: 'check', arguments: '{}' } }] },
      { role: 'tool', toolCallId: 'call_1', toolName: 'check', content: 'Checked.' }
    ], { ...params, reasoningMode: 'off' })
    const body = JSON.parse(fetch.mock.calls[1]![1].body)
    expect(body).toMatchObject({
      model: 'glm-5.4',
      stream: true,
      reasoning_effort: 'low',
      thinking: { type: 'enabled', clear_thinking: false }
    })
    expect(body.messages.find((message: { role: string }) => message.role === 'user').content)
      .toContainEqual({ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } })
    expect(body.messages).toContainEqual(expect.objectContaining({
      role: 'assistant', reasoning_content: '  check check \n'
    }))
  })

  it.each([
    'required' as const,
    { type: 'function' as const, function: { name: 'check' } }
  ])('adapts Z.ai tool-action intent to automatic selection (%j)', async (toolChoice) => {
    const fetch = vi.fn().mockImplementation(async () => Response.json({
      id: 'chat_zai', model: 'glm-5.3', created: 1,
      choices: [{ index: 0, finish_reason: 'tool_calls', message: {
        role: 'assistant', content: '',
        tool_calls: [{ id: 'call_check', type: 'function', function: { name: 'check', arguments: '{}' } }]
      } }],
      usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 80 } }
    }))
    vi.stubGlobal('fetch', fetch)
    const provider = new ZAILLMProvider({
      provider: LLMProviders.ZAI, model: 'glm-5.3', label: 'Z.ai',
      isEnabled: true, isLocal: false, isResolved: true,
      accountCredentials: {
        api_key: 'coding-key', base_url: 'https://example.invalid/api/coding/paas/v4'
      }
    })
    const prompt: PromptOrChatHistory = [{ role: 'user', content: 'Check.' }]
    const params: CompletionParams = {
      ...createCompletionParams(null), shouldStream: false, toolChoice,
      reasoningMode: 'on', reasoningEffort: 'max',
      tools: ['check', 'other'].map((name) => ({
        type: 'function', function: { name, parameters: { type: 'object', properties: {} } }
      }))
    }
    const result = normalizeCompletionResultForOpenAICompatibleProvider(
      await provider.runChatCompletion(prompt, params)
    )
    const body = JSON.parse(fetch.mock.calls[0]![1].body)

    expect(String(fetch.mock.calls[0]![0])).toBe('https://example.invalid/api/coding/paas/v4/chat/completions')
    expect(new Headers(fetch.mock.calls[0]![1].headers).get('authorization')).toBe('Bearer coding-key')
    expect(body).toMatchObject({
      tool_choice: 'auto', reasoning_effort: 'max', thinking: { type: 'enabled', clear_thinking: false }
    })
    expect(body.tools.map((tool: { function: { name: string } }) => tool.function.name)).toEqual(
      toolChoice === 'required' ? ['check', 'other'] : ['check']
    )
    expect(body.messages[0]).toEqual({ role: 'system', content: params.systemPrompt })
    expect(body.messages.at(-1)).toMatchObject({
      role: 'user', content: expect.stringContaining('calling one of the available tools')
    })
    expect(prompt).toEqual([{ role: 'user', content: 'Check.' }])
    expect(result.toolCalls?.[0]?.function.name).toBe('check')
    expect(result.accounting?.cachedInputTokens).toBe(80)

    await provider.runChatCompletion(prompt, { ...params, toolChoice: 'none', reasoningMode: 'off' })
    const finalization = JSON.parse(fetch.mock.calls[1]![1].body)
    expect(finalization.tools).toBeUndefined()
    expect(finalization.reasoning_effort).toBe('low')
    expect(finalization.messages.at(-1)).toEqual({ role: 'user', content: 'Check.' })
  })

  it.each([
    [LLMProviders.ZAI, 'zai', 'glm-5.3'],
    [LLMProviders.MiniMax, 'openai-compatible', 'MiniMax-M3'],
    [LLMProviders.Celeris, 'openai-compatible', 'celeris-1-magnus'],
    [LLMProviders.SGLang, 'openai-compatible', 'local-model'],
    [LLMProviders.LlamaCPP, 'openai-compatible', 'local-model'],
    [LLMProviders.Cerebras, 'cerebras', 'gpt-oss-120b'],
    [LLMProviders.MoonshotAI, 'moonshotai', 'kimi-k3'],
    [LLMProviders.Groq, 'groq', 'openai/gpt-oss-120b']
  ] as const)('retains incremental text and cache usage through the %s SDK adapter', async (name, flavor, model) => {
    const usage = {
      prompt_tokens: 100, completion_tokens: 20,
      ...(name === LLMProviders.MoonshotAI
        ? { cached_tokens: 80 }
        : { prompt_tokens_details: { cached_tokens: 80 } })
    }
    const events = [
      { id: 'test', choices: [{ index: 0, delta: { content: 'Yes ' } }] },
      { id: 'test', choices: [{ index: 0, delta: { content: 'Yes ' } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage, x_groq: { usage } }
    ]
    const fetch = vi.fn().mockResolvedValue(new Response(
      events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } }
    ))
    vi.stubGlobal('fetch', fetch)
    const provider = new AISDKRemoteLLMProvider({
      name, providerName: name, model, flavor, apiKeyEnv: 'TEST_KEY', baseURL: 'https://example.invalid/v1'
    })
    const onToken = vi.fn()
    const response = await provider.runChatCompletion('Answer.', {
      ...createCompletionParams(null),
      shouldStream: true,
      onToken,
      promptCacheKey: 'agent',
      ...(name === LLMProviders.Groq
        ? { seed: 7, reasoningMode: 'off' as const }
        : {})
    })
    const normalized = normalizeCompletionResultForOpenAICompatibleProvider(response)
    expect(onToken.mock.calls.map(([chunk]) => chunk).join('')).toBe('Yes Yes ')
    expect(normalized).toMatchObject({
      usedInputTokens: 100, usedOutputTokens: 20, accounting: { cachedInputTokens: 80 }
    })

    if (name === LLMProviders.Cerebras) {
      const body = JSON.parse(fetch.mock.calls[0]![1].body)
      expect(body.prompt_cache_key).toBe('media-session')
    }

    if (name === LLMProviders.Groq) {
      const body = JSON.parse(fetch.mock.calls[0]![1].body)
      expect(body.reasoning_effort).toBeUndefined()
      expect(body.reasoning_format).toBe('hidden')
    }
  })

  it('streams Mistral tool calls and replays their results using the selected connection', async () => {
    const model = 'mistral-5-flash'
    const connection = { api_key: 'mistral-key', base_url: 'https://mistral.example/v1' }
    const call = { id: 'toolAB123', type: 'function', function: { name: TOOL.function.name, arguments: '{}' } }
    const usage = {
      prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, num_cached_tokens: 80
    }
    const completion = (choice: Record<string, unknown>): Record<string, unknown> => ({
      id: 'mistral-response', model, created: 1, choices: [{ index: 0, ...choice }]
    })
    const events = [
      completion({ delta: { content: [{ type: 'thinking', thinking: [{ type: 'text', text: 'Inspect.' }] }] } }),
      completion({ delta: { tool_calls: [{ index: 0, ...call }] } }),
      { ...completion({ delta: {}, finish_reason: 'tool_calls' }), usage }
    ]
    const fetch = vi.fn().mockResolvedValueOnce(new Response(
      events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } }
    )).mockResolvedValueOnce(Response.json({
      ...completion({ message: { role: 'assistant', content: '{"status":"done"}' }, finish_reason: 'stop' }),
      object: 'chat.completion',
      usage
    }))
    vi.stubGlobal('fetch', fetch)
    const provider = new MistralLLMProvider({
      ...TARGET, provider: LLMProviders.Mistral, model, accountCredentials: connection
    })
    const onReasoningToken = vi.fn()
    const result = normalizeCompletionResultForOpenAICompatibleProvider(
      await provider.runChatCompletion('Inspect.', {
        ...PARAMS, reasoningMode: 'off', shouldStream: true, onReasoningToken, promptCacheKey: AGENT_PROMPT_CACHE_KEY
      })
    )

    expect(String(fetch.mock.calls[0]![0])).toBe(`${connection.base_url}/chat/completions`)
    expect(new Headers(fetch.mock.calls[0]![1].headers).get('authorization')).toBe('Bearer mistral-key')
    expect(JSON.parse(fetch.mock.calls[0]![1].body)).toMatchObject({
      model, stream: true, reasoning_effort: 'low', prompt_cache_key: 'media-session'
    })
    expect(onReasoningToken).toHaveBeenCalledWith('Inspect.')
    expect(result).toMatchObject({
      toolCalls: [call], accounting: { cachedInputTokens: 80 }, usedInputTokens: 100, usedOutputTokens: 20
    })

    const schema = {
      type: 'object', properties: { status: { type: 'string' } }, required: ['status']
    }
    await provider.runChatCompletion([
      { role: 'user', content: 'Inspect.' },
      { role: 'assistant', content: '', toolCalls: result.toolCalls },
      { role: 'tool', toolName: TOOL.function.name, toolCallId: call.id, content: 'Done.' }
    ], { ...createCompletionParams(schema), shouldStream: false, reasoningEffort: 'max' })

    const next = JSON.parse(fetch.mock.calls[1]![1].body)
    expect(next).toMatchObject({
      reasoning_effort: 'max',
      response_format: { type: 'json_schema', json_schema: { schema } }
    })
    expect(next.messages[0]).toEqual({ role: 'system', content: 'Plan the next step.' })
    expect(next.messages.slice(-2)).toMatchObject([
      { role: 'assistant', tool_calls: [call] },
      { role: 'tool', tool_call_id: call.id, content: 'Done.' }
    ])
  })

  it.each([
    [LLMProviders.Groq, 'groq', 'qwen/qwen3.8-27b', 'none'],
    [LLMProviders.Cerebras, 'cerebras', 'qwen-3.8-27b', 'none'],
    [LLMProviders.OpenAI, 'openai-responses', 'gpt-6.3-astra', 'low'],
    [LLMProviders.OpenRouter, 'openrouter', 'openai/gpt-6.3-astra', 'low'],
    [LLMProviders.OpenRouter, 'openrouter', 'z-ai/glm-5.4', 'low'],
    [LLMProviders.OpenRouter, 'openrouter', 'minimax/minimax-m4', 'low'],
    [LLMProviders.OpenRouter, 'openrouter', 'google/gemini-helium', 'minimal']
  ] as const)('honors explicit reasoning controls within the limits of %s/%s', async (providerName, flavor, model, minimum) => {
    if (providerName === LLMProviders.OpenRouter) {
      const actual = await vi.importActual<typeof import('@openrouter/ai-sdk-provider')>('@openrouter/ai-sdk-provider')
      openRouterMocks.createOpenRouter.mockImplementationOnce((...args: unknown[]) =>
        actual.createOpenRouter(args[0] as Parameters<typeof actual.createOpenRouter>[0]) as unknown as
          ReturnType<typeof openRouterMocks.createOpenRouter>
      )
    }

    const fetch = vi.fn().mockImplementation(async (url) => Response.json(
      String(url).endsWith('/responses')
        ? {
            id: 'resp_reasoning', created_at: 1, model, status: 'completed',
            output: [{ type: 'message', id: 'message', role: 'assistant',
              content: [{ type: 'output_text', text: 'Done.', annotations: [] }] }],
            usage: { input_tokens: 10, output_tokens: 2 }
          }
        : {
            id: 'chat_reasoning', created: 1, model,
            choices: [{ index: 0, message: { role: 'assistant', content: 'Done.' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }
          }
    ))
    vi.stubGlobal('fetch', fetch)
    const provider = new AISDKRemoteLLMProvider({
      name: providerName, providerName, model, flavor,
      apiKeyEnv: 'TEST_KEY', baseURL: 'https://example.invalid/v1'
    })
    const params = { ...createCompletionParams(null), shouldStream: false }
    const controls = [
      { reasoningMode: 'off', reasoningEffort: 'high' },
      { reasoningMode: 'on', disableThinking: true },
      { reasoningMode: 'on', reasoningEffort: 'none' },
      { reasoningMode: 'on', reasoningEffort: 'high' },
      { disableThinking: true },
      ...(minimum === 'low' ? [{ reasoningEffort: 'minimal' as const }] : [])
    ] as const

    for (const control of controls) {
      await provider.runChatCompletion('Answer.', { ...params, ...control })
    }

    expect(fetch.mock.calls.map(([, request]) => {
      const body = JSON.parse(request.body)

      return body.reasoning?.effort ?? body.reasoning_effort
    })).toEqual([
      minimum, minimum, minimum, 'high', minimum,
      ...(minimum === 'low' ? ['low'] : [])
    ])
  })

  it.each([
    { protocol: 'anthropic', model: 'MiniMax-M3' },
    { protocol: 'openai', model: 'MiniMax-M3' },
    { protocol: 'anthropic', model: 'MiniMax-M3.1-Flash' },
    { protocol: 'openai', model: 'MiniMax-M3.1-Flash' },
    { protocol: 'anthropic', model: 'MiniMax-M4' },
    { protocol: 'openai', model: 'MiniMax-M4' },
    { protocol: 'anthropic', model: 'MiniMax-M4-Highspeed' },
    { protocol: 'openai', model: 'MiniMax-M4-Highspeed' }
  ])('preserves MiniMax connection media, reasoning controls and cache usage (%j)', async ({ protocol, model }) => {
    const mandatoryThinking = model !== 'MiniMax-M3'
    const baseURL = protocol === 'anthropic'
      ? 'https://example.invalid/anthropic'
      : 'https://example.invalid/v1'
    const fetch = vi.fn().mockImplementation(async () => Response.json(
      protocol === 'anthropic'
        ? {
            id: 'msg_minimax', type: 'message', role: 'assistant', model,
            content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn', stop_sequence: null,
            usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 80, cache_creation_input_tokens: 10 }
          }
        : {
            id: 'chat_minimax', created: 1, model,
            choices: [{ index: 0, message: { role: 'assistant', content: 'Done.', reasoning_content: 'Check.' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 100, completion_tokens: 2,
              prompt_tokens_details: { cached_tokens: 80, cache_write_tokens: 10 } }
          }
    ))
    vi.stubGlobal('fetch', fetch)
    const provider = new MiniMaxLLMProvider({
      provider: LLMProviders.MiniMax, model, label: 'MiniMax',
      isEnabled: true, isLocal: false, isResolved: true,
      accountCredentials: { api_key: 'minimax-account-key', base_url: baseURL }
    })
    const prompt: PromptOrChatHistory = [{
      role: 'user', content: 'Look.', files: [{ mediaType: 'image/png', dataBase64: 'AA==' }]
    }]
    const params: CompletionParams = {
      ...createCompletionParams(null), shouldStream: false, reasoningMode: 'on',
      ...(mandatoryThinking ? { reasoningEffort: 'xhigh' } : {})
    }
    const normalized = normalizeCompletionResultForOpenAICompatibleProvider(
      await provider.runChatCompletion(prompt, params)
    )
    const body = JSON.parse(fetch.mock.calls[0]![1].body)
    const content = body.messages.find((message: { role: string }) => message.role === 'user').content

    expect(normalized).toMatchObject({
      usedInputTokens: 100, usedOutputTokens: 2,
      accounting: { cachedInputTokens: 80, cacheWriteInputTokens: 10 }
    })
    expect(body.thinking).toEqual({ type: 'adaptive' })
    if (mandatoryThinking) {
      expect(protocol === 'anthropic' ? body.output_config.effort : body.reasoning_effort)
        .toBe('xhigh')
    }
    if (protocol === 'anthropic') {
      expect(String(fetch.mock.calls[0]![0])).toBe(`${baseURL}/v1/messages`)
      expect(content).toContainEqual({
        type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' }
      })
    } else {
      expect(String(fetch.mock.calls[0]![0])).toBe(`${baseURL}/chat/completions`)
      expect(body).not.toHaveProperty('max_tokens')
      expect(body.reasoning_split).toBe(true)
      expect(new Headers(fetch.mock.calls[0]![1].headers).get('authorization')).toBe('Bearer minimax-account-key')
      expect(content).toContainEqual({ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } })
    }

    await provider.runChatCompletion([
      ...prompt,
      {
        role: 'assistant', content: '', reasoningItems: normalized.reasoningItems,
        toolCalls: [{ id: 'call_1', type: 'function', function: { name: 'check', arguments: '{}' } }]
      },
      { role: 'tool', toolCallId: 'call_1', toolName: 'check', content: 'Checked.' }
    ], { ...params, reasoningMode: 'off', disableThinking: true })
    const guardedBody = JSON.parse(fetch.mock.calls[1]![1].body)
    if (protocol === 'openai') {
      expect(guardedBody.messages).toContainEqual(expect.objectContaining({
        role: 'assistant', reasoning_content: 'Check.'
      }))
    }
    expect(guardedBody.thinking).toEqual({
      type: mandatoryThinking ? 'adaptive' : 'disabled'
    })
    if (mandatoryThinking) {
      expect(protocol === 'anthropic' ? guardedBody.output_config.effort : guardedBody.reasoning_effort)
        .toBe('low')
    }
  })

  it('distinguishes unavailable cache accounting from a reported zero', () => {
    const inputTokens = { total: 100, cacheRead: 0, cacheWrite: 0 }
    expect(readCompletionAccounting({ inputTokens, raw: { prompt_tokens: 100 } })).toEqual({})
    expect(readCompletionAccounting({ inputTokens, raw: {
      prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 0 }
    } })).toEqual({ cachedInputTokens: 0 })
  })

  it.each([
    { ttl: undefined, model: 'gpt-6.1-sol', subscription: false, enabled: true },
    { ttl: '30m', model: 'gpt-6.1-sol', subscription: false, enabled: false },
    { ttl: '12h', model: 'gpt-6.1-sol', subscription: false, enabled: true },
    { ttl: '12h', model: 'gpt-5.5', subscription: false, enabled: false },
    { ttl: '12h', model: 'gpt-6.1-sol', subscription: true, enabled: false }
  ] as const)('defaults to mixed caching for supported API agents and respects overrides (%j)', async ({ ttl, model, subscription, enabled }) => {
    vi.mocked(CONFIG_MANAGER.getConfig).mockReturnValue({
      llm: { model_settings: { [`openai/${model}`]: { instructions_cache_ttl: ttl } } }
    } as ReturnType<typeof CONFIG_MANAGER.getConfig>)

    if (subscription) {
      vi.spyOn(globalThis, 'fetch').mockImplementation(websocketMocks.fetch)
      accountMocks.getCredentials.mockResolvedValue({
        auth_kind: 'chatgpt', auth_flow: 'codex',
        access_token: 'fixture-token', chatgpt_account_id: 'workspace'
      })
    }

    const usage = {
      input_tokens: 12_000, output_tokens: 10,
      input_tokens_details: {
        cached_tokens: 4_000, cache_write_tokens: 7_000,
        cache_write_tokens_details: { ttl_30m_tokens: 3_000, ttl_12h_tokens: 4_000 }
      }
    }
    const response = {
      id: 'resp-cache', created_at: 1, model, status: 'completed', output: [], usage
    }
    websocketMocks.fetch.mockImplementation(async () => new Response(
      `data: ${JSON.stringify({ type: 'response.completed', response })}\n\n`,
      { headers: { 'content-type': 'text/event-stream' } }
    ))
    const provider = new OpenAILLMProvider({
      ...TARGET, provider: LLMProviders.OpenAI, model,
      ...(subscription ? { accountCredentials: {
        auth_kind: 'chatgpt', account_id: 'account', access_token: 'fixture-token'
      } } : {})
    })
    const transcript: PromptOrChatHistory = [
      { role: 'user', content: 'Current owner request.' },
      { role: 'user', content: 'Current clock and mood.' }
    ]
    const params = {
      ...PARAMS, promptCacheKey: AGENT_PROMPT_CACHE_KEY, shouldStream: true
    }
    const result = await provider.runChatCompletion(transcript, params)
    const body = JSON.parse(websocketMocks.fetch.mock.calls.at(-1)![1].body)

    expect(body.input.slice(1)).toEqual([
      { role: 'user', content: [{ type: 'input_text', text: 'Current owner request.' }] },
      { role: 'user', content: [{ type: 'input_text', text: 'Current clock and mood.' }] }
    ])
    expect(body.tools[0].name).toBe(TOOL.function.name)

    if (enabled) {
      expect(body.prompt_cache_options).toEqual({ mode: 'implicit', ttl: '30m' })
      expect(body.input[0]).toEqual({
        role: 'developer',
        content: [{
          type: 'input_text', text: PARAMS.systemPrompt,
          prompt_cache_breakpoint: { mode: 'explicit', ttl: '12h' }
        }]
      })

      await provider.runChatCompletion(transcript, { ...params, systemPrompt: 'Updated rules.' })
      const updated = JSON.parse(websocketMocks.fetch.mock.calls.at(-1)![1].body)
      expect(updated.input[0].content[0].text).toBe('Updated rules.')
      expect(updated.prompt_cache_key).toBe(body.prompt_cache_key)
    } else {
      expect(body.prompt_cache_options).toBeUndefined()
      expect(JSON.stringify(body.input)).not.toContain('prompt_cache_breakpoint')
    }

    expect(normalizeCompletionResultForOpenAICompatibleProvider(result).accounting).toMatchObject({
      cachedInputTokens: 4_000, cacheWriteInputTokens: 7_000,
      cacheWrite30mInputTokens: 3_000, cacheWrite12hInputTokens: 4_000
    })
    provider.dispose()
  })

  it('preserves reasoning, tool images and cache usage on DeepSeek schema Responses', async () => {
    const reasoning = { type: 'reasoning', id: 'rs_deepseek', summary: [],
      content: [{ type: 'reasoning_text', text: '  inspect inspect \n' }] }
    const call = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'inspect', arguments: '{}' }
    const response = { id: 'resp_deepseek', created_at: 1, model: 'deepseek-flash', status: 'completed',
      output: [reasoning, call], usage: { input_tokens: 100, output_tokens: 20,
        input_tokens_details: { cached_tokens: 80 }, output_tokens_details: { reasoning_tokens: 15 } } }
    const events = [
      { type: 'response.created', response: { ...response, output: [], status: 'in_progress' } },
      { type: 'response.output_item.added', output_index: 0, item: { ...reasoning, content: [] } },
      { type: 'response.reasoning_text.delta', item_id: reasoning.id, output_index: 0, delta: '  inspect ' },
      { type: 'response.reasoning_text.delta', item_id: reasoning.id, output_index: 0, delta: 'inspect \n' },
      { type: 'response.output_item.done', output_index: 0, item: reasoning },
      { type: 'response.output_item.added', output_index: 1, item: { ...call, arguments: '' } },
      { type: 'response.function_call_arguments.delta', item_id: call.id, output_index: 1, delta: '{}' },
      { type: 'response.output_item.done', output_index: 1, item: call },
      { type: 'response.completed', response }
    ]
    const fetch = vi.fn().mockImplementation(async () => new Response(
      events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''),
      { headers: { 'content-type': 'text/event-stream' } }
    ))
    vi.stubGlobal('fetch', fetch)
    const provider = new DeepSeekLLMProvider({
      provider: LLMProviders.DeepSeek, model: response.model, label: 'DeepSeek',
      isEnabled: true, isLocal: false, isResolved: true
    })
    const params = {
      ...createCompletionParams({ inspected: { type: 'boolean' } }),
      shouldStream: true,
      reasoningMode: 'on' as const
    }
    const normalized = normalizeCompletionResultForOpenAICompatibleProvider(
      await provider.runChatCompletion('Inspect.', params)
    )
    expect(String(fetch.mock.calls[0]![0])).toBe('https://api.deepseek.com/v1/responses')
    expect(normalized).toMatchObject({
      accounting: { cachedInputTokens: 80, reasoningOutputTokens: 15 },
      toolCalls: [{ id: 'call_1', function: { name: 'inspect' } }],
      reasoningItems: [{ provider: LLMProviders.DeepSeek, id: reasoning.id, text: '  inspect inspect \n' }]
    })
    await provider.runChatCompletion([
      { role: 'user', content: 'Inspect.' },
      { role: 'assistant', content: '', reasoningItems: normalized.reasoningItems, toolCalls: normalized.toolCalls },
      { role: 'tool', toolName: 'inspect', toolCallId: 'call_1', content: 'Screenshot.',
        files: [{ dataBase64: 'aW1hZ2U=', mediaType: 'image/png', visualDetail: 'low' }] }
    ], { ...params, toolChoice: 'required' })
    const body = JSON.parse(fetch.mock.calls[1]![1].body)
    expect(body).toMatchObject({ reasoning: { effort: 'none' }, tool_choice: 'required' })
    expect(body.input).toContainEqual(reasoning)
    expect(body.input).toContainEqual({
      type: 'function_call_output', call_id: 'call_1', output: [
        { type: 'input_text', text: 'Screenshot.' },
        { type: 'input_image', image_url: 'data:image/png;base64,aW1hZ2U=', detail: 'low' }
      ]
    })
    expect(body.previous_response_id).toBeUndefined()
  })

  it('retains Hugging Face function calls and outputs in Responses history', async () => {
    const response = { id: 'resp_hf', created_at: 1, model: 'openai/gpt-oss-120b', status: 'completed',
      output: [{ type: 'function_call', call_id: 'call_hf', name: 'lookup', arguments: '{}' }],
      usage: { input_tokens: 100, output_tokens: 20, input_tokens_details: { cached_tokens: 80 } } }
    const fetch = vi.fn().mockImplementation(async () => Response.json(response))
    vi.stubGlobal('fetch', fetch)
    const provider = new HuggingFaceLLMProvider({
      provider: LLMProviders.HuggingFace, model: response.model, label: 'HF',
      isEnabled: true, isLocal: false, isResolved: true
    })
    const params = { ...createCompletionParams(null), shouldStream: false }
    const normalized = normalizeCompletionResultForOpenAICompatibleProvider(
      await provider.runChatCompletion('Lookup.', params)
    )
    expect(normalized.accounting?.cachedInputTokens).toBe(80)
    await provider.runChatCompletion([
      { role: 'user', content: 'Lookup.' },
      { role: 'assistant', content: '', toolCalls: normalized.toolCalls },
      { role: 'tool', toolCallId: 'call_hf', toolName: 'lookup', content: 'Found.' }
    ], { ...params, toolChoice: 'none' })
    expect(String(fetch.mock.calls[1]![0])).toBe('https://router.huggingface.co/v1/responses')
    const body = JSON.parse(fetch.mock.calls[1]![1].body)
    expect(body.input).toContainEqual({
      type: 'function_call', call_id: 'call_hf', name: 'lookup', arguments: '{}'
    })
    expect(body.input).toContainEqual({ type: 'function_call_output', call_id: 'call_hf', output: 'Found.' })
    expect(body.tool_choice).toBe('none')
  })

  it.each([
    {
      model: 'claude-haiku-4-5',
      thinking: { type: 'enabled', budget_tokens: 2_048 },
      effort: undefined,
      temperature: 0.5
    },
    {
      model: 'claude-haiku-5-5',
      thinking: { type: 'adaptive', display: 'summarized' },
      effort: 'medium',
      temperature: undefined
    },
    {
      model: 'claude-fable-5-2',
      thinking: {
        type: 'adaptive',
        display: 'summarized',
        block_binding: { prefix_mismatch_behavior: 'drop_block' }
      },
      effort: 'medium',
      temperature: undefined
    },
    {
      model: 'claude-mythos-5-2',
      thinking: {
        type: 'adaptive',
        display: 'summarized',
        block_binding: { prefix_mismatch_behavior: 'drop_block' }
      },
      effort: 'medium',
      temperature: undefined
    },
    {
      model: 'claude-sonnet-5-5',
      thinking: {
        type: 'adaptive',
        display: 'summarized',
        block_binding: { prefix_mismatch_behavior: 'drop_block' }
      },
      effort: 'medium',
      temperature: undefined
    }
  ])('uses supported thinking and sampling for $model', async ({
    model,
    thinking,
    effort,
    temperature
  }) => {
    const fetch = vi.fn().mockResolvedValue(Response.json({
      id: 'msg_haiku',
      type: 'message',
      role: 'assistant',
      model,
      content: [{ type: 'text', text: 'Done.' }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 2 }
    }))
    const provider = new AnthropicLLMProvider({
      ...TARGET,
      provider: LLMProviders.Anthropic,
      model
    })
    const params = {
      ...PARAMS,
      reasoningEffort: 'medium' as const,
      thoughtTokensBudget: 2_048,
      temperature: 0.5
    }
    const options = (
      provider as unknown as ProviderWithPrivateCallOptions
    ).buildCallOptions('Check.', params)

    expect(options['temperature']).toBe(temperature)

    vi.stubGlobal('fetch', fetch)

    await provider.runChatCompletion('Check.', params)

    const body = JSON.parse(fetch.mock.calls[0]![1].body)

    expect(body.thinking).toEqual(thinking)
    if ('block_binding' in thinking) {
      expect(new Headers(fetch.mock.calls[0]![1].headers).get('anthropic-beta'))
        .toContain('thinking-binding-controls-2026-08-01')
    }
    expect(body.output_config?.effort).toBe(effort)
    expect(body.temperature).toBeUndefined()
  })

  it('keeps the opt-in fast Messages request compatible with mandatory thinking', async () => {
    const model = 'claude-opus-5-6'
    const fetch = vi.fn().mockImplementation(async () => Response.json({
      id: 'msg_fast', type: 'message', role: 'assistant', model,
      content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn',
      usage: { input_tokens: 10, output_tokens: 2 }
    }))
    vi.stubGlobal('fetch', fetch)
    const provider = new AnthropicLLMProvider({ ...TARGET, provider: LLMProviders.Anthropic, model })
    const params = { ...PARAMS, disableThinking: true }

    await provider.runChatCompletion('Check.', params)
    await provider.runChatCompletion('Check.', { ...params, serviceTier: 'priority' })

    const standard = JSON.parse(fetch.mock.calls[0]![1].body)
    const fast = JSON.parse(fetch.mock.calls[1]![1].body)
    expect(standard.speed).toBeUndefined()
    expect(fast).toMatchObject({
      speed: 'fast',
      output_config: { effort: 'low' },
      thinking: {
        type: 'adaptive',
        block_binding: { prefix_mismatch_behavior: 'drop_block' }
      }
    })
    expect(new Headers(fetch.mock.calls[1]![1].headers).get('anthropic-beta'))
      .toContain('thinking-binding-controls-2026-08-01')
    await expect(provider.runChatCompletion('Check.', {
      ...params, tools: [TOOL], toolChoice: 'required'
    })).rejects.toThrow('does not support forced tool selection')
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['claude-opus-5-5', true, 'high'],
    ['claude-opus-5-5', true, 'on'],
    ['claude-opus-5', true, 'high'],
    ['claude-haiku-5-5', true, 'high'],
    ['claude-fable-5-2', true, 'high'],
    ['claude-mythos-5-2', true, 'high'],
    ['claude-sonnet-5-5', true, 'high'],
    ['claude-fable-5-1', true, 'high'],
    ['claude-mythos-5-1', true, 'high'],
    ['claude-opus-4-8', false, 'high'],
    ['claude-fable-5', false, 'high']
  ] as const)('keeps cached task configuration when applying review effort on %s (%s, %s)', async (model, perMessage, baseline) => {
    const fetch = vi.fn().mockImplementation(async () => Response.json({
      id: 'msg_review', type: 'message', role: 'assistant', model,
      content: [{ type: 'text', text: 'Verified.' }], stop_reason: 'end_turn',
      usage: { input_tokens: 100, output_tokens: 10 }
    }))
    vi.stubGlobal('fetch', fetch)
    const provider = new AnthropicLLMProvider({
      ...TARGET, provider: LLMProviders.Anthropic, model
    })
    const params: CompletionParams = {
      ...PARAMS, reasoningEffort: 'high', promptCacheKey: AGENT_PROMPT_CACHE_KEY
    }
    await provider.runChatCompletion([{ role: 'user', content: 'Check the file.' }], params)
    await provider.runChatCompletion([
      { role: 'user', content: 'Check the file.' },
      { role: 'assistant', content: 'Verified.' },
      { role: 'user', content: 'Review the evidence.' }
    ], { ...params, reasoningEffort: 'low', reasoningEffortBaseline: baseline, toolChoice: 'none' })

    const task = JSON.parse(fetch.mock.calls[0]![1].body)
    const review = JSON.parse(fetch.mock.calls[1]![1].body)
    expect(review.system).toEqual(task.system)
    expect(review.thinking).toEqual(task.thinking)
    expect(review.messages[0]).toEqual(task.messages[0])
    expect(review.output_config.effort).toBe(perMessage ? 'high' : 'low')
    if (perMessage) {
      expect(review.messages.at(-1)).toMatchObject({
        role: 'system', content: [], output_config: { effort: 'low' }
      })
      expect(new Headers(fetch.mock.calls[1]![1].headers).get('anthropic-beta'))
        .toContain('mid-conversation-output-config-2026-07-01')
    } else {
      expect(review.messages.at(-1).role).toBe('user')
    }
  })

  it.each([LLMProviders.OpenAI, LLMProviders.Anthropic])(
    'serializes native review schemas through the %s adapter', async (providerName) => {
      const model = providerName === LLMProviders.OpenAI ? 'gpt-6.1-sol' : 'claude-opus-5-5'
      const verdict = { status: 'complete' }
      const schema = {
        type: 'object',
        properties: { status: { type: 'string', enum: ['complete'] } },
        required: ['status'],
        additionalProperties: false
      }
      const fetch = vi.fn().mockImplementation(async () => Response.json(
        providerName === LLMProviders.OpenAI
          ? {
              id: 'resp_review', model, status: 'completed', created_at: 1,
              output: [{ type: 'message', id: 'message', role: 'assistant',
                content: [{ type: 'output_text', text: JSON.stringify(verdict), annotations: [] }] }],
              usage: { input_tokens: 100, output_tokens: 10 }
            }
          : {
              id: 'msg_review', type: 'message', role: 'assistant', model,
              content: [{ type: 'text', text: JSON.stringify(verdict) }], stop_reason: 'end_turn',
              usage: { input_tokens: 100, output_tokens: 10 }
            }
      ))
      vi.stubGlobal('fetch', fetch)
      const target = { ...TARGET, provider: providerName, model }
      const provider = providerName === LLMProviders.OpenAI
        ? new OpenAILLMProvider(target)
        : new AnthropicLLMProvider(target)
      const result = await provider.runChatCompletion('Review the evidence.', {
        ...PARAMS, data: schema,
        reasoningEffort: 'low', toolChoice: 'none'
      })
      const body = JSON.parse(fetch.mock.calls[0]![1].body)
      const format = providerName === LLMProviders.OpenAI
        ? body.text.format
        : body.output_config.format

      expect(format).toMatchObject({ type: 'json_schema', schema })
      if (providerName === LLMProviders.Anthropic) {
        expect(body.system).toEqual([{ type: 'text', text: PARAMS.systemPrompt }])
      } else {
        expect(body.input[0].content).toBe(PARAMS.systemPrompt)
      }
      expect(normalizeCompletionResultForOpenAICompatibleProvider(result).rawResult).toBe(JSON.stringify(verdict))
    }
  )

  it.each(['off', 'required'] as const)(
    'allows Haiku 5.5 requests with %s thinking or tool choice',
    (mode) => {
      const provider = new AnthropicLLMProvider({
        ...TARGET,
        provider: LLMProviders.Anthropic,
        model: 'claude-haiku-5-5'
      }) as unknown as ProviderWithPrivateCallOptions
      const options = provider.buildCallOptions('Read the file.', {
        ...PARAMS,
        reasoningMode: mode === 'off' ? 'off' : 'on',
        reasoningEffort: 'max',
        toolChoice: mode === 'required' ? 'required' : 'auto'
      })

      expect(options['providerOptions']).toEqual({
        anthropic: {
          thinking: { type: 'disabled' },
          sendReasoning: true
        }
      })
      expect(options['toolChoice']).toEqual({
        type: mode === 'required' ? 'required' : 'auto'
      })
    }
  )

  it.each([
    [LLMProviders.Anthropic, 'claude-opus-5-5'],
    [LLMProviders.Anthropic, 'claude-fable-5-2'],
    [LLMProviders.Anthropic, 'claude-mythos-5-2'],
    [LLMProviders.Anthropic, 'claude-sonnet-5-5'],
    [LLMProviders.MiniMax, 'MiniMax-M4']
  ] as const)('preserves %s/%s cache accounting and signed thinking through streamed tool turns', async (providerName, model) => {
    const message = { id: 'msg_claude', type: 'message', role: 'assistant', model,
      content: [], stop_reason: null, stop_sequence: null,
      usage: { input_tokens: 100, output_tokens: 0, cache_read_input_tokens: 80, cache_creation_input_tokens: 10 } }
    const events = [
      { type: 'message_start', message },
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '  check ' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'check \n' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'complete' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 20 } },
      { type: 'message_stop' }
    ]
    const fetch = vi.fn().mockImplementation(async () => new Response(
      events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
      { headers: { 'content-type': 'text/event-stream' } }
    ))
    vi.stubGlobal('fetch', fetch)
    const target = {
      provider: providerName, model, label: providerName,
      isEnabled: true, isLocal: false, isResolved: true
    }
    const provider = providerName === LLMProviders.Anthropic
      ? new AnthropicLLMProvider(target)
      : new MiniMaxLLMProvider({
          ...target,
          accountCredentials: {
            api_key: 'minimax-account-key', base_url: 'https://api.minimax.io/anthropic/v1'
          }
        })
    const params = { ...createCompletionParams(null), shouldStream: true, promptCacheKey: 'agent' }
    const normalized = normalizeCompletionResultForOpenAICompatibleProvider(
      await provider.runChatCompletion('Check.', params)
    )
    expect(normalized).toMatchObject({
      usedInputTokens: 190, usedOutputTokens: 20,
      accounting: { cachedInputTokens: 80, cacheWriteInputTokens: 10 },
      reasoningItems: [{ provider: providerName, text: '  check check \n', providerOptions: { anthropic: { signature: 'sig-complete' } } }]
    })
    await provider.runChatCompletion([
      { role: 'user', content: 'Check.' },
      { role: 'assistant', content: '', reasoningItems: normalized.reasoningItems,
        toolCalls: [{ id: 'tool_claude', type: 'function', function: { name: 'check', arguments: '{}' } }] },
      { role: 'tool', toolCallId: 'tool_claude', toolName: 'check', content: 'Checked.' }
    ], params)
    const body = JSON.parse(fetch.mock.calls[1]![1].body)
    if (providerName === LLMProviders.Anthropic) {
      expect(body.cache_control).toEqual({ type: 'ephemeral' })
    } else {
      expect(String(fetch.mock.calls[1]![0])).toBe('https://api.minimax.io/anthropic/v1/messages')
      expect(new Headers(fetch.mock.calls[1]![1].headers).get('x-api-key')).toBe('minimax-account-key')
      expect(body.thinking).toEqual({ type: 'adaptive' })
      expect(body.cache_control).toBeUndefined()
    }
    expect(body.messages[1].content).toContainEqual({
      type: 'thinking', thinking: '  check check \n', signature: 'sig-complete'
    })
  })

  it.each(['anthropic/claude-opus-5.5', 'meta/muse-ember'])(
    'preserves reasoning and supported controls when finalizing %s tool turns', async (model) => {
    const actual = await vi.importActual<typeof import('@openrouter/ai-sdk-provider')>('@openrouter/ai-sdk-provider')
    openRouterMocks.createOpenRouter.mockImplementationOnce((...args: unknown[]) =>
      actual.createOpenRouter(args[0] as Parameters<typeof actual.createOpenRouter>[0]) as unknown as
        ReturnType<typeof openRouterMocks.createOpenRouter>
    )
    const reasoningDetails = [
      { type: 'reasoning.text', text: '  check \n', signature: 'signature', format: 'anthropic-claude-v1', index: 0 },
      { type: 'reasoning.encrypted', data: 'encrypted', id: 'rs_or', format: 'openai-responses-v1', index: 1 }
    ]
    const usage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120,
      prompt_tokens_details: { cached_tokens: 80, cache_write_tokens: 10 }, cost: 0.001 }
    const events = [
      { id: 'or_test', choices: [{ index: 0, delta: { reasoning_details: reasoningDetails } }] },
      { choices: [{ index: 0, delta: { content: 'Done.' }, finish_reason: 'stop' }], usage }
    ]
    const fetch = vi.fn().mockImplementation(async () => new Response(
      events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } }
    ))
    vi.stubGlobal('fetch', fetch)
    const provider = createOpenRouterProvider(model)
    const params = { ...createCompletionParams(null), shouldStream: true, promptCacheKey: 'agent',
      serviceTier: 'priority' as const, tools: [TOOL], toolChoice: 'auto' as const }
    const normalized = normalizeCompletionResultForOpenAICompatibleProvider(
      await provider.runChatCompletion('Check.', params)
    )
    expect(normalized.accounting).toMatchObject({ cachedInputTokens: 80, cacheWriteInputTokens: 10, costUSD: 0.001 })
    await provider.runChatCompletion([
      { role: 'user', content: 'Check.' },
      { role: 'assistant', content: '', reasoningItems: normalized.reasoningItems,
        toolCalls: [{ id: 'tool_or', type: 'function', function: { name: 'check', arguments: '{}' } }] },
      { role: 'tool', toolCallId: 'tool_or', toolName: 'check', content: 'Checked.' }
    ], { ...params, toolChoice: 'none' })
    const body = JSON.parse(fetch.mock.calls[1]![1].body)
    expect(body).toMatchObject({
      provider: { sort: 'throughput' },
      session_id: 'media-session',
      cache_control: { type: 'ephemeral' }
    })
    expect(body.messages[0].content[0].cache_control).toEqual({ type: 'ephemeral' })
    expect(body.messages[2].reasoning_details).toEqual(reasoningDetails)
    if (model === 'meta/muse-ember') {
      expect(body.tools).toBeUndefined()
      expect(body.tool_choice).toBeUndefined()
    } else {
      expect(body.tools).toHaveLength(1)
      expect(body.tool_choice).toBe('none')
    }
  })
  it.each([
    { auth_kind: 'api_key', expected: 'https://openrouter.ai/api/v1' },
    { auth_kind: 'api_key', base_url: 'https://fellow.example.invalid/v1', expected: 'https://fellow.example.invalid/v1' },
    { auth_kind: 'openrouter', expected: 'https://openrouter.ai/api/v1' }
  ])('keeps a linked $auth_kind key off an older profile endpoint ($expected)', ({ expected, ...credentials }) => {
    vi.mocked(CONFIG_MANAGER.getProviderBaseURL).mockReturnValueOnce('https://old-proxy.example.invalid/v1')
    new OpenRouterLLMProvider({
      provider: LLMProviders.OpenRouter, model: 'anthropic/test-model', label: 'openrouter/anthropic/test-model',
      isEnabled: true, isLocal: false, isResolved: true,
      accountCredentials: { ...credentials, api_key: 'test-key' }
    })
    expect(openRouterMocks.createOpenRouter).toHaveBeenLastCalledWith(expect.objectContaining({ baseURL: expected }))
    vi.mocked(CONFIG_MANAGER.getProviderBaseURL).mockReset().mockReturnValue(null)
  })

  it('preserves provider endpoint formatting after resolving the configured URL', () => {
    const target: ResolvedLLMTarget = {
      provider: LLMProviders.Celeris, model: 'celeris-1-magnus', label: 'celeris/celeris-1-magnus',
      isEnabled: true, isLocal: false, isResolved: true
    }
    vi.mocked(CONFIG_MANAGER.getProviderBaseURL).mockReturnValueOnce('https://inference.celeris.ai/celeris-1/v1')
    const celeris = new CelerisLLMProvider(target) as unknown as { config: { baseURL: string } }
    expect(celeris.config.baseURL).toBe('https://inference.celeris.ai/celeris-1-magnus/v1')
    vi.mocked(CONFIG_MANAGER.getProviderBaseURL).mockReturnValueOnce('https://api.minimax.io/anthropic')
    const minimax = new MiniMaxLLMProvider({ ...target, provider: LLMProviders.MiniMax, model: 'MiniMax-M3' }) as unknown as {
      config: { baseURL: string, flavor: string }
    }
    expect(minimax.config).toMatchObject({ baseURL: 'https://api.minimax.io/anthropic/v1', flavor: 'minimax' })
  })

  it('isolates cache identities and reports changes to the final request prefix without retaining content', () => {
    const cache = new ProviderPromptCache()
    const template = {
      model: 'gpt-6.1-sol', prompt_cache_key: 'agent',
      instructions: 'Private system instructions.',
      tools: [{ type: 'function', name: 'read_note' }],
      input: [{ role: 'user', content: 'Private owner request.' }]
    }
    const request = (): typeof template => structuredClone(template)
    const initial = runWithProfileContext({ profileName: 'first' }, () =>
      cache.prepare(request(), 'first-account')
    )
    const continued = request()
    continued.input.push({ role: 'assistant', content: 'Verified result.' })
    const warm = runWithProfileContext({ profileName: 'first' }, () =>
      cache.prepare(continued, 'first-account')
    )

    expect(warm.observation).toMatchObject({
      key: initial.observation!.key,
      previousInputItems: 1, matchingPrefixItems: 1, changedInputs: []
    })

    continued.prompt_cache_key = 'agent'
    continued.tools.push({ type: 'function', name: 'write_note' })
    continued.input[0]!.content = 'Edited owner request.'
    const changed = runWithProfileContext({ profileName: 'first' }, () =>
      cache.prepare(continued, 'first-account')
    )

    expect(changed.observation).toMatchObject({
      key: initial.observation!.key, matchingPrefixItems: 0,
      changedInputs: ['tools', 'history']
    })
    expect(runWithProfileContext({ profileName: 'second' }, () =>
      cache.prepare(request(), 'first-account').observation?.key
    )).not.toBe(initial.observation!.key)
    expect(runWithProfileContext({ profileName: 'first' }, () =>
      cache.prepare(request(), 'second-account').observation?.key
    )).not.toBe(initial.observation!.key)
    vi.mocked(getActiveConversationSessionId).mockReturnValueOnce('another-session')
    expect(runWithProfileContext({ profileName: 'first' }, () =>
      cache.prepare(request(), 'first-account').observation?.key
    )).not.toBe(initial.observation!.key)
    expect(JSON.stringify(changed)).not.toContain('Private')
    expect(JSON.stringify(changed)).not.toContain('first-account')
  })

  it('identifies displaced tool and image evidence without logging their contents', () => {
    const cache = new ProviderPromptCache()
    const owner = { role: 'user', content: 'Check the preview.' }
    const result = { type: 'function_call_output', output: 'Private résumé.' }
    const image = { role: 'user', content: [{ type: 'input_image', image_url: 'private-image' }] }
    const observe = (input: unknown[]): ReturnType<ProviderPromptCache['prepare']>['observation'] => {
      return cache.prepare({ input }, 'account', { observeOnly: true }).observation
    }

    observe([owner, result, image])
    const changed = observe([owner, image])
    expect(changed).toMatchObject({
      matchingPrefixItems: 1,
      firstChangedItem: {
        previous: { kind: 'tool_result', bytes: Buffer.byteLength(JSON.stringify(result)) },
        current: { kind: 'image', bytes: Buffer.byteLength(JSON.stringify(image)) }
      }
    })
    expect(JSON.stringify(changed)).not.toContain('résumé')
    expect(JSON.stringify(changed)).not.toContain('private-image')
    expect(observe([owner])?.firstChangedItem).toMatchObject({
      previous: { kind: 'image' }, current: null
    })
    expect(observe([owner, result])?.firstChangedItem).toBeUndefined()

    const changedRetention = cache.prepare({
      input: [owner, result], prompt_cache_retention: '24h'
    }, 'account', { observeOnly: true })
    expect(changedRetention.observation?.changedInputs).toEqual(['options'])
  })

  it('preserves the owner prompt prefix across Pulse research in the same conversation', () => {
    const cache = new ProviderPromptCache()
    const prepare = (...messages: string[]): ReturnType<ProviderPromptCache['prepare']> => {
      return cache.prepare({
        model: 'test-model',
        prompt_cache_key: AGENT_PROMPT_CACHE_KEY,
        input: messages.map((content) => ({ role: 'user', content }))
      }, 'account')
    }

    const owner = prepare('Owner request', 'Earlier evidence')
    const pulse = runWithInferencePurpose(InferencePurpose.Pulse, () => prepare('Research lead'))
    const followUp = prepare('Owner request', 'Earlier evidence', 'New evidence')

    expect(pulse.observation).toMatchObject({ key: owner.observation!.key, previousInputItems: 0 })
    expect(followUp.observation).toMatchObject({ previousInputItems: 2, matchingPrefixItems: 2, changedInputs: [] })
  })

  it('compares returning agent requests with both the review and the earlier acting prefix', () => {
    const cache = new ProviderPromptCache()
    const acting = {
      model: 'fixture-model', prompt_cache_key: 'agent',
      instructions: 'Use available tools.',
      input: [{ role: 'user', content: 'Inspect the evidence.' }],
      tools: [{ type: 'function', name: 'read' }]
    }
    const first = cache.prepare(structuredClone(acting), 'account', { phase: 'agent' })
    const review = cache.prepare({
      ...acting, instructions: 'Review the evidence.',
      input: [{ role: 'user', content: 'Check the draft.' }],
      tools: []
    }, 'account', { phase: 'review' })
    const resumed = cache.prepare({
      ...acting, input: [...acting.input, { role: 'assistant', content: 'Here is the evidence.' }]
    }, 'account', { phase: 'agent' })

    expect(review.observation).toMatchObject({ key: first.observation?.key, previousPhase: 'agent' })
    expect(review.observation?.samePhase).toBeUndefined()
    expect(resumed.observation).toMatchObject({
      key: first.observation?.key,
      phase: 'agent',
      previousPhase: 'review',
      matchingPrefixItems: 0,
      changedInputs: ['system', 'tools', 'history'],
      samePhase: {
        previousInputItems: 1, matchingPrefixItems: 1, changedInputs: []
      }
    })
  })

  it('shares instruction prefixes across sessions while keeping profile, binding and observations isolated', () => {
    const cache = new ProviderPromptCache()
    const request = (): Record<string, unknown> => {
      return {
        model: 'gpt-6.1-sol', prompt_cache_key: AGENT_PROMPT_CACHE_KEY,
        input: [{ role: 'developer', content: 'Stable instructions.' }]
      }
    }
    const prepare = (
      profile = 'owner',
      binding = 'account'
    ): ReturnType<ProviderPromptCache['prepare']> => {
      return runWithProfileContext({ profileName: profile }, () =>
        cache.prepare(request(), binding, { shareAcrossSessions: true })
      )
    }
    const first = prepare()
    vi.mocked(getActiveConversationSessionId).mockReturnValueOnce('another-session')
    const otherSession = prepare()

    expect(otherSession.observation?.key).toBe(first.observation?.key)
    expect(otherSession.observation?.previousInputItems).toBe(0)
    expect(prepare().observation?.previousInputItems).toBe(1)
    expect(prepare('other-owner').observation?.key).not.toBe(first.observation?.key)
    expect(prepare('owner', 'other-account').observation?.key).not.toBe(first.observation?.key)
  })

  it.each(['messages', 'input'])('observes %s without mutating provider requests or misclassifying appended instructions', (field) => {
    const cache = new ProviderPromptCache()
    const body: Record<string, unknown> = {
      model: 'model', system: 'Stable rules.',
      tools: [
        { type: 'function', function: { name: 'read', parameters: {} } },
        { type: 'function', function: { name: 'write', parameters: {} } }
      ],
      [field]: [{ role: 'user', content: 'Inspect the workspace.' }]
    }
    const original = JSON.stringify(body)
    const first = cache.prepare(body, 'account', { observeOnly: true })
    expect(JSON.stringify(body)).toBe(original)

    const continued = structuredClone(body)
    ;(continued[field] as unknown[]).push({ role: 'developer', content: 'Current runtime state.' })
    expect(cache.prepare(continued, 'account', { observeOnly: true }).observation).toMatchObject({
      systemHash: first.observation!.systemHash,
      matchingPrefixItems: 1, changedInputs: []
    })

    ;(continued['tools'] as unknown[]).reverse()
    expect(cache.prepare(continued, 'account', { observeOnly: true }).observation).toMatchObject({
      changedInputs: ['tools'],
      toolChanges: { added: 0, removed: 0, modified: 0, reordered: true }
    })

    continued['tools'] = [{ type: 'function', function: { name: 'read', parameters: { changed: true } } }]
    expect(cache.prepare(continued, 'account', { observeOnly: true }).observation).toMatchObject({
      toolChanges: { added: 0, removed: 1, modified: 1, reordered: false }
    })
    expect(JSON.stringify(first.observation)).not.toContain('Stable rules.')
  })

  it.each(['gpt-6.2-sol', 'gpt-5.4-mini'])('only appends callable definitions on %s', async (model) => {
    const fetch = vi.fn().mockImplementation(async () => Response.json({
      id: 'response', object: 'response', status: 'completed', created_at: 1, model,
      output: [], usage: { input_tokens: 32, output_tokens: 0, total_tokens: 32 }
    }))
    vi.stubGlobal('fetch', fetch)
    const loader = { ...TOOL, function: { ...TOOL.function, name: 'load' } }
    const provider = new OpenAILLMProvider({ ...TARGET, provider: LLMProviders.OpenAI, model })
    const transcript: PromptOrChatHistory = [
      { role: 'user', content: 'Read the retained source.' },
      { role: 'assistant', content: '', toolCalls: [{
        id: 'load-1', type: 'function', function: { name: loader.function.name, arguments: '{}' }
      }] },
      { role: 'tool', content: 'Functions loaded.', toolCallId: 'load-1', toolName: loader.function.name,
        addedToolNames: [TOOL.function.name, 'retired_tool'] }
    ]

    try {
      await provider.runChatCompletion(transcript, { ...PARAMS, shouldStream: false, tools: [loader, TOOL] })
      const body = JSON.parse(fetch.mock.calls[0]![1].body)

      expect(body.tools.map(({ name }: { name: string }) => name)).toEqual([loader.function.name])
      expect(body.input.at(-2)).toMatchObject({ type: 'function_call_output', call_id: 'load-1' })
      expect(body.input.at(-1)).toMatchObject({
        type: 'additional_tools', tools: [{ name: TOOL.function.name, parameters: TOOL.function.parameters }]
      })
      expect(body.input.at(-1).tools).toHaveLength(1)

      const environment = { role: 'user' as const, runtimeContext: {}, content: 'Local environment.' }
      const request = { role: 'user' as const, content: 'Read the retained source.' }
      for (const additions of [[], [TOOL.function.name, 'retired_tool']]) {
        await provider.runChatCompletion([
          { ...environment, addedToolNames: additions }, request
        ], {
          ...PARAMS, shouldStream: false, tools: additions.length ? [loader, TOOL] : [loader]
        })
      }

      const empty = JSON.parse(fetch.mock.calls[1]![1].body)
      const populated = JSON.parse(fetch.mock.calls[2]![1].body)
      expect(populated.tools).toEqual(empty.tools)
      expect(populated.input.slice(0, -2)).toEqual(empty.input.slice(0, -1))
      expect(populated.input.at(-2)).toEqual(body.input.at(-1))
      expect(populated.input.at(-1)).toEqual(empty.input.at(-1))
    } finally {
      provider.dispose()
    }
  })

  it.each([
    [AnthropicLLMProvider, LLMProviders.Anthropic, 'claude-sonnet-5-5', '/v1/messages', true],
    [AnthropicLLMProvider, LLMProviders.Anthropic, 'claude-sonnet-4-6', '/v1/messages', false],
    [DeepSeekLLMProvider, LLMProviders.DeepSeek, 'deepseek-flash', '/anthropic/v1/messages', false],
    [OpenRouterLLMProvider, LLMProviders.OpenRouter, 'anthropic/claude-sonnet-5.6', '/api/v1/messages', false]
  ] as const)('adds discovered tools via Messages on %s %s %s', async (Adapter, name, model, endpoint, inline) => {
    const fetch = vi.fn().mockImplementation(async () => Response.json({
      id: 'msg', type: 'message', role: 'assistant', model, stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'Ready.' }],
      usage: { input_tokens: 24, output_tokens: 2 }
    }))
    vi.stubGlobal('fetch', fetch)
    const loader = { ...TOOL, function: { ...TOOL.function, name: 'load_toolkit' } }
    const provider = new Adapter({ ...TARGET, provider: name, model })
    const transcript: PromptOrChatHistory = [
      { role: 'user', content: 'Read the source.' },
      { role: 'assistant', content: '', toolCalls: [{
        id: 'load-1', type: 'function', function: { name: loader.function.name, arguments: '{}' }
      }] },
      { role: 'tool', content: 'Ready.', toolCallId: 'load-1', toolName: loader.function.name,
        addedToolNames: [TOOL.function.name, 'retired_tool'] },
      { role: 'user', content: 'Read the latest copy.' }
    ]

    try {
      await provider.runChatCompletion(transcript, {
        ...PARAMS, shouldStream: false, tools: [loader, TOOL], promptCachePhase: AgentPromptPhase.Acting,
        reasoningMode: 'off'
      })
      const [url, request] = fetch.mock.calls[0]!
      const body = JSON.parse(request.body)
      expect(new URL(url).pathname).toBe(endpoint)
      if (name === LLMProviders.OpenRouter) {
        expect(body.thinking).toEqual({ type: 'adaptive' })
        expect(body.output_config).toMatchObject({ effort: 'low' })
      }

      if (inline) {
        expect(body.tools.map(({ name }: { name: string }) => name)).toEqual([loader.function.name])
        expect(body.messages.at(-1)).toMatchObject({ role: 'system', content: [{
          type: 'tool_addition', tool: { type: 'tool_definition', definition: { name: TOOL.function.name } }
        }] })
        expect(new Headers(request.headers).get('anthropic-beta')).toContain('inline-tools-2026-09-15')
      } else {
        expect(body.tools).toContainEqual(expect.objectContaining({ name: TOOL.function.name, defer_loading: true }))
        expect(body.messages.at(-1).content[0]).toMatchObject({
          type: 'tool_result', tool_use_id: 'load-1', content: [
            { type: 'tool_reference', tool_name: TOOL.function.name }
          ]
        })
        expect(body.messages.at(-1).content.slice(1)).toMatchObject([
          { type: 'text', text: 'Ready.' },
          { type: 'text', text: 'Read the latest copy.' }
        ])
      }
      expect(JSON.stringify(body)).not.toContain('retired_tool')

      const opening = {
        role: 'user' as const, content: 'Local environment.', runtimeContext: {},
        addedToolNames: [TOOL.function.name, 'retired_tool']
      }
      await provider.runChatCompletion([opening, ...transcript], {
        ...PARAMS, shouldStream: false, tools: [loader, TOOL], promptCachePhase: AgentPromptPhase.Acting,
        reasoningMode: 'off'
      })
      const replay = JSON.parse(fetch.mock.calls[1]![1].body)
      expect(JSON.stringify(replay)).not.toContain('retired_tool')
      if (inline || name === LLMProviders.DeepSeek) {
        expect(replay.tools).toEqual(body.tools)
        expect(replay.messages[0]).toMatchObject({
          role: 'user', content: [{ text: opening.content }, { text: 'Read the source.' }]
        })
        expect(replay.messages[1]).toMatchObject({
          role: 'system',
          content: [{
            type: 'tool_addition',
            tool: inline
              ? { type: 'tool_definition', definition: { name: TOOL.function.name } }
              : { type: 'tool_reference', name: TOOL.function.name }
          }]
        })
        expect(replay.messages[2].role).toBe('assistant')
        expect(replay.messages.at(-1).content[0].content).toBe('Ready.')
      } else {
        expect(replay.messages.at(-1)).toEqual(body.messages.at(-1))
      }
    } finally {
      provider.dispose()
    }
  })

  it('preserves subscription streaming, cache usage, summaries and encrypted reasoning for replay', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(websocketMocks.fetch)
    accountMocks.getCredentials.mockResolvedValue({ auth_kind: 'chatgpt', auth_flow: 'codex', chatgpt_account_id: 'workspace', access_token: 'fresh-chatgpt-token' })
    const call = { type: 'function_call', id: 'fc_test', call_id: 'call_test',
      name: 'read_note', namespace: 'leon', arguments: '{ "name": "todo" }', status: 'completed' }
    const reasoning = {
      type: 'reasoning',
      id: 'rs_test',
      encrypted_content: 'encrypted-test',
      summary: [
        { type: 'summary_text', text: 'Checking the note.' },
        { type: 'summary_text', text: '**Preparing the reply**\n\nKeep it clear.' }
      ]
    }
    const message = {
      type: 'message', id: 'msg_progress', role: 'assistant', phase: 'commentary',
      status: 'completed',
      content: [{ type: 'output_text', text: 'Checking your note.', annotations: [] }]
    }
    const response = { id: 'resp_test', created_at: 1, model: 'gpt-6.1-sol',
      status: 'completed', output: [reasoning, message, call], usage: {
        input_tokens: 1_536, output_tokens: 24, total_tokens: 1_560,
        input_tokens_details: { cached_tokens: 1_024 }, output_tokens_details: { reasoning_tokens: 10 }
      } }
    const events = [
      { type: 'response.created', response: { ...response, output: [], status: 'in_progress' } },
      { type: 'response.output_item.added', output_index: 0, item: { ...reasoning, summary: [] } },
      { type: 'response.reasoning_summary_text.delta', item_id: reasoning.id, output_index: 0,
        summary_index: 0, delta: 'Checking the note.' },
      { type: 'response.reasoning_summary_part.added', item_id: reasoning.id, output_index: 0,
        summary_index: 1, part: { type: 'summary_text', text: '' } },
      { type: 'response.reasoning_summary_text.delta', item_id: reasoning.id, output_index: 0,
        summary_index: 1, delta: '**Preparing the reply**' },
      { type: 'response.reasoning_summary_text.delta', item_id: reasoning.id, output_index: 0,
        summary_index: 1, delta: '\n\n' },
      { type: 'response.reasoning_summary_text.delta', item_id: reasoning.id, output_index: 0,
        summary_index: 1, delta: 'Keep it clear.' },
      { type: 'response.output_item.done', output_index: 0, item: reasoning },
      { type: 'response.output_item.added', output_index: 1, item: { ...message, content: [] } },
      { type: 'response.output_text.delta', item_id: message.id, output_index: 1, content_index: 0, delta: 'Checking your note.' },
      { type: 'response.output_item.done', output_index: 1, item: message },
      { type: 'response.output_item.added', output_index: 2, item: { ...call, arguments: '', status: 'in_progress' } },
      { type: 'response.function_call_arguments.delta', item_id: call.id, output_index: 2, delta: call.arguments },
      { type: 'response.output_item.done', output_index: 2, item: call },
      { type: 'response.completed', response }
    ]
    websocketMocks.fetch.mockImplementation(async () => new Response(
      `: keep-alive\n\n${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}`,
      { headers: { 'content-type': 'text/event-stream' } }
    ))
    const provider = new OpenAILLMProvider({
      provider: LLMProviders.OpenAI, model: response.model, label: `openai/${response.model}`,
      isEnabled: true, isLocal: false, isResolved: true,
      accountCredentials: { auth_kind: 'chatgpt', auth_flow: 'codex', chatgpt_account_id: 'workspace', access_token: 'old-chatgpt-token', account_id: 'openai.test' }
    })
    const onReasoningToken = vi.fn()
    const onStreamEvent = vi.fn()
    const params = {
      ...createCompletionParams(null), shouldStream: false, temperature: 0.5,
      reasoningMode: 'on' as const, reasoningEffort: 'medium' as const,
      reasoningSummary: 'auto' as const, promptCacheKey: 'leon-test',
      onReasoningToken, onStreamEvent,
      tools: [{ type: 'function', function: { name: 'read_note', description: 'Read a note',
        parameters: { type: 'object', properties: { name: { type: 'string' } } }
      } }]
    } satisfies CompletionParams
    let inference: TurnInference | undefined
    const result = await runWithConversationSession(
      { sessionId: 'media-session' },
      async () => {
        expect(getActiveTurnInference()).toBeNull()
        const completion = await provider.runChatCompletion('Read my note.', params)
        inference = getActiveTurnInference()

        return completion
      }
    )

    expect(inference).toMatchObject({
      provider: LLMProviders.OpenAI,
      model: response.model,
      authMode: InferenceAuthMode.ChatGPTOAuth,
      credentialSource: InferenceCredentialSource.AccountBinding,
      connectionRef: expect.any(String),
      endpoint: 'wss://chatgpt.com/backend-api/codex/responses'
    })
    expect(JSON.stringify(inference)).not.toContain('openai.test')
    expect(JSON.stringify(inference)).not.toContain('chatgpt-token')
    expect(getActiveTurnInference()).toBeUndefined()

    const [url, request] = websocketMocks.fetch.mock.calls[0]!
    expect(String(url)).toBe('wss://chatgpt.com/backend-api/codex/responses')
    expect(new Headers(request?.headers).get('authorization')).toBe('Bearer fresh-chatgpt-token')
    const body = JSON.parse(request?.body as string)
    expect(body).toMatchObject({ stream: true, store: false, tools: [{ type: 'function', name: 'read_note' }] })
    expect(new Headers(request?.headers).get('chatgpt-account-id')).toBe('workspace')
    expect(body.temperature).toBeUndefined()
    expect(body.input[0].role).toBe('developer')
    expect(body).toMatchObject({
      reasoning: { effort: 'medium', summary: 'auto' },
      include: ['reasoning.encrypted_content'], prompt_cache_key: expect.stringMatching(/^leon-[a-f0-9]{48}$/)
    })
    expect(result.data.choices[0].message.tool_calls[0].function.name).toBe('read_note')
    expect(onReasoningToken).toHaveBeenCalledWith('Checking the note.')
    expect(onReasoningToken.mock.calls.map(([chunk]) => chunk).join(''))
      .toBe('Checking the note.\n\n**Preparing the reply**\n\nKeep it clear.')
    expect(provider.transport).toBe('websocket')
    expect(onStreamEvent.mock.calls.filter(([event]) => event.type !== 'prompt-cache').slice(0, 3).map(([event]) => event)).toEqual([
      expect.objectContaining({ type: 'request-dispatched', transport: 'websocket' }),
      { type: 'response-headers', transport: 'websocket' },
      { type: 'transport-activity', transport: 'websocket' }
    ])
    expect(onStreamEvent).toHaveBeenCalledWith(expect.objectContaining({
      type: 'stream-open', transport: 'websocket'
    }))
    expect(onStreamEvent).toHaveBeenCalledWith({
      type: 'transport-activity', transport: 'websocket'
    })
    const normalized = normalizeCompletionResultForOpenAICompatibleProvider(result)
    expect(normalized.accounting?.cachedInputTokens).toBe(1_024)
    expect(normalized.accounting?.reasoningOutputTokens).toBe(10)
    expect(normalized.toolCalls?.[0]?.openAINamespace).toBe(call.namespace)
    expect(normalized.reasoningItems).toEqual([{
      provider: LLMProviders.OpenAI, id: 'rs_test', text: 'Checking the note.\n\n**Preparing the reply**\n\nKeep it clear.',
      encryptedContent: 'encrypted-test', binding: provider.compactionBinding
    }])

    await provider.runChatCompletion([
      { role: 'user', content: 'Read my note.' },
      { role: 'assistant', content: normalized.rawResult, toolCalls: normalized.toolCalls,
        reasoningItems: normalized.reasoningItems, providerMessage: normalized.providerMessage },
      { role: 'tool', toolName: 'read_note', toolCallId: 'call_test', content: 'Note contents.' }
    ], params)
    const replay = JSON.parse(websocketMocks.fetch.mock.calls[1]![1].body)
    expect(replay.input).toContainEqual({
      ...reasoning,
      summary: [{ type: 'summary_text', text: reasoning.summary.map((part) => part.text).join('\n\n') }]
    })
    expect(replay.input).toContainEqual({ role: 'assistant', content: 'Checking your note.', phase: 'commentary' })
    expect(replay.input).toContainEqual(expect.objectContaining({
      type: 'function_call', call_id: call.call_id, arguments: call.arguments, namespace: call.namespace
    }))
    expect(replay.prompt_cache_key).toBe(body.prompt_cache_key)
    expect(new Headers(request?.headers).get('session_id')).toBe('media-session')
    expect(new Headers(request?.headers).get('x-client-request-id')).toBe(body.prompt_cache_key)
    const cacheEvents = onStreamEvent.mock.calls.filter(([event]) => event.type === 'prompt-cache')
    expect(cacheEvents.at(-1)?.[0].promptCache).toMatchObject({
      previousInputItems: body.input.length, matchingPrefixItems: body.input.length,
      changedInputs: [], inputTokens: 1_536, cachedInputTokens: 1_024
    })
    expect(websocketMocks.create).toHaveBeenCalled()
    expect(accountMocks.getCredentials).toHaveBeenCalledWith('openai.test')
    provider.dispose()
  })

  it.each([
    { subscription: false, contentType: 'text/event-stream' },
    { subscription: true, contentType: 'text/event-stream' },
    { subscription: true, contentType: null }
  ])('finishes terminal responses on open connections and retains usage (%j)', async ({ subscription, contentType }) => {
    if (subscription) {
      vi.spyOn(globalThis, 'fetch').mockImplementation(websocketMocks.fetch)
      accountMocks.getCredentials.mockResolvedValue({
        auth_kind: 'chatgpt', auth_flow: 'codex',
        access_token: 'fixture-token', chatgpt_account_id: 'workspace'
      })
    }

    const item = {
      type: 'message', id: 'msg_done', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: 'Ready 👋', annotations: [] }]
    }
    const response = {
      id: 'resp_done', created_at: 1, model: 'gpt-6.1-sol', status: 'completed',
      output: [item], usage: {
        input_tokens: 100, output_tokens: 10, total_tokens: 110,
        input_tokens_details: { cached_tokens: 80 }
      }
    }
    const events = [
      { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
      { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: 'Ready 👋' },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response }
    ]
    const bytes = new TextEncoder().encode(events.map((event) =>
      `event: ${event.type}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`
    ).join(''))
    const cancel = vi.fn()
    websocketMocks.fetch.mockResolvedValueOnce(new Response(new ReadableStream({
      start(controller): void {
        // Network chunks can split JSON, UTF-8 characters and SSE delimiters.
        for (let offset = 0; offset < bytes.length; offset += 7) {
          controller.enqueue(bytes.slice(offset, offset + 7))
        }
      },
      cancel
    }), { headers: contentType ? { 'content-type': contentType } : {} }))
    const provider = new OpenAILLMProvider({
      ...TARGET, provider: LLMProviders.OpenAI, model: response.model,
      ...(subscription ? { accountCredentials: {
        auth_kind: 'chatgpt', auth_flow: 'codex', access_token: 'fixture-token',
        chatgpt_account_id: 'workspace', account_id: 'openai.test'
      } } : {})
    })
    const onStreamEvent = vi.fn()

    try {
      const result = normalizeCompletionResultForOpenAICompatibleProvider(
        await provider.runChatCompletion('Report the result.', {
          ...createCompletionParams(null), shouldStream: true, onStreamEvent
        })
      )

      expect(result.rawResult).toBe('Ready 👋')
      expect(result.usedInputTokens).toBe(100)
      expect(result.usedOutputTokens).toBe(10)
      expect(result.accounting?.cachedInputTokens).toBe(80)
      expect(onStreamEvent).toHaveBeenCalledWith({ type: 'finish' })
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce())
    } finally {
      provider.dispose()
    }
  }, 2_000)

  it.each(['complete', 'disconnect'])('requires terminal completion after text-end (ending=%s)', async (ending) => {
    let controller!: ReadableStreamDefaultController<Uint8Array>
    websocketMocks.fetch.mockResolvedValueOnce(new Response(new ReadableStream({
      start(streamController): void {
        controller = streamController
      }
    }), { headers: { 'content-type': 'text/event-stream' } }))
    const provider = new OpenAILLMProvider({
      ...TARGET, provider: LLMProviders.OpenAI, model: 'gpt-6.1-sol'
    })
    const item = {
      type: 'message', id: 'msg_pending', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: 'Provisional.', annotations: [] }]
    }
    const response = {
      id: 'resp_pending', created_at: 1, model: 'gpt-6.1-sol', status: 'completed',
      output: [item], usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 }
    }
    const onStreamEvent = vi.fn()
    let settled = false
    const pending = provider.runChatCompletion('Report.', {
      ...createCompletionParams(null), shouldStream: true, onStreamEvent
    }).finally(() => {
      settled = true
    })
    const send = (event: Record<string, unknown>): void => {
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`))
    }

    try {
      controller.enqueue(new TextEncoder().encode(': keep-alive'))
      await vi.waitFor(() => expect(onStreamEvent).toHaveBeenCalledWith({
        type: 'transport-activity', transport: 'websocket'
      }))
      expect(onStreamEvent).toHaveBeenCalledWith({
        type: 'response-headers', transport: 'websocket'
      })
      expect(onStreamEvent).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'stream-open' })
      )
      controller.enqueue(new TextEncoder().encode('\n\n'))

      send({ type: 'response.created', response: { ...response, status: 'in_progress', output: [] } })
      send({ type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } })
      send({ type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: 'Provisional.' })
      send({ type: 'response.output_item.done', output_index: 0, item })
      await vi.waitFor(() => expect(onStreamEvent).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'text-end' })
      ))
      expect(settled).toBe(false)
      expect(onStreamEvent).not.toHaveBeenCalledWith({ type: 'finish' })

      if (ending === 'complete') {
        send({ type: 'response.completed', response })
        expect((await pending).data.choices[0].message.content).toBe('Provisional.')
      } else {
        controller.close()
        await expect(pending).rejects.toThrow()
        expect(onStreamEvent).not.toHaveBeenCalledWith({ type: 'finish' })
      }
    } finally {
      provider.dispose()
    }
  }, 2_000)

  it.each([
    ['anthropic', 'text'],
    ['anthropic', 'tool'],
    ['deepseek', 'text'],
    ['deepseek', 'tool']
  ] as const)('rejects unfinished %s streams after provisional %s output', async (flavor, output) => {
    const anthropic = flavor === 'anthropic'
    const model = anthropic ? 'claude-sonnet-5-5' : 'deepseek-flash'
    const events = anthropic
      ? [
          {
            type: 'message_start',
            message: {
              id: 'msg_interrupted',
              type: 'message',
              role: 'assistant',
              model,
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 10, output_tokens: 0 }
            }
          },
          {
            type: 'content_block_start',
            index: 0,
            content_block: output === 'text'
              ? { type: 'text', text: '' }
              : { type: 'tool_use', id: 'call_interrupted', name: 'read_file', input: {} }
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: output === 'text'
              ? { type: 'text_delta', text: 'Provisional.' }
              : { type: 'input_json_delta', partial_json: '{"path":"README.md"}' }
          },
          { type: 'content_block_stop', index: 0 }
        ]
      : [{
          id: 'chat_interrupted',
          choices: [{
            index: 0,
            delta: output === 'text'
              ? { content: 'Provisional.' }
              : {
                  tool_calls: [{
                    index: 0,
                    id: 'call_interrupted',
                    type: 'function',
                    function: { name: 'read_file', arguments: '{"path":"README.md"}' }
                  }]
                }
          }]
        }]
    const fetch = vi.fn().mockResolvedValue(new Response(
      events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''),
      { headers: { 'content-type': 'text/event-stream' } }
    ))
    vi.stubGlobal('fetch', fetch)
    const provider = new AISDKRemoteLLMProvider({
      name: flavor,
      providerName: anthropic ? LLMProviders.Anthropic : LLMProviders.DeepSeek,
      model,
      flavor,
      apiKeyEnv: 'TEST_KEY',
      baseURL: 'https://example.invalid/v1'
    })
    const onStreamEvent = vi.fn()
    const onToken = vi.fn()
    const onToolCall = vi.fn()

    await expect(provider.runChatCompletion('Read the file.', {
      ...createCompletionParams(null),
      shouldStream: true,
      tools: [TOOL],
      promptCachePhase: AgentPromptPhase.Acting,
      onStreamEvent,
      onToken,
      onToolCall
    })).rejects.toMatchObject({ code: ProviderConnectionErrorCode.Interrupted })

    expect(onStreamEvent).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'finish' }))
    if (output === 'text') {
      expect(onToken).toHaveBeenCalledWith('Provisional.')
    } else {
      expect(onToolCall).toHaveBeenCalledWith(expect.objectContaining({ id: 'call_interrupted' }))
    }
  })

  it.each([
    [LLMProviders.DeepSeek, 'deepseek-flash', DeepSeekLLMProvider],
    [LLMProviders.Anthropic, 'claude-sonnet-5-5', AnthropicLLMProvider],
    [LLMProviders.OpenRouter, 'anthropic/claude-sonnet-5.5', OpenRouterLLMProvider],
    [LLMProviders.MiniMax, 'MiniMax-M4', MiniMaxLLMProvider]
  ] as const)('finishes %s Messages before transport EOF', async (name, model, Adapter) => {
    const provider = new Adapter({ ...TARGET, provider: name, model,
      ...(name === LLMProviders.MiniMax ? { accountCredentials: {
        api_key: 'fixture-key', base_url: 'https://api.minimax.io/anthropic/v1'
      } } : {}) })
    try {
      for (const phase of [AgentPromptPhase.Desktop, AgentPromptPhase.Browser, AgentPromptPhase.Acting]) {
        for (const reason of ['tool_use', 'end_turn']) {
          await checkMessage(provider, model, phase, reason)
        }
      }
    } finally {
      provider.dispose()
    }
  })

  function messageEvents(model: string, reason: string): object[] {
    const tool = reason === 'tool_use'
    return [
      { type: 'message_start', message: { id: 'msg', type: 'message', role: 'assistant', model,
        content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: tool
        ? { type: 'tool_use', id: 'call', name: TOOL.function.name, input: {} }
        : { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: tool
        ? { type: 'input_json_delta', partial_json: '{"path":"README.md"}' }
        : { type: 'text_delta', text: 'Verified.' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 20 } },
      { type: 'message_stop' }
    ]
  }

  it.each([
    [LLMProviders.DeepSeek, 'deepseek-flash', DeepSeekLLMProvider, 'disabled'],
    [LLMProviders.MiniMax, 'MiniMax-M4', MiniMaxLLMProvider, 'adaptive']
  ] as const)('keeps %s Messages output limits independent of recovery phase and reasoning mode', async (name, model, Adapter, thinking) => {
    const provider = new Adapter({ ...TARGET, provider: name, model,
      ...(name === LLMProviders.MiniMax ? { accountCredentials: {
        api_key: 'fixture-key', base_url: 'https://api.minimax.io/anthropic/v1'
      } } : {}) })
    const fetch = vi.fn().mockImplementation(async () => Response.json({
      id: 'msg', type: 'message', role: 'assistant', model, stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'Ready.' }], usage: { input_tokens: 24, output_tokens: 2 }
    }))
    vi.stubGlobal('fetch', fetch)
    try {
      const params = {
        ...PARAMS, promptCachePhase: AgentPromptPhase.Desktop, reasoningMode: 'off' as const
      }
      await provider.runChatCompletion('Check.', { ...params, isOutputRecoveryAttempt: true })
      await provider.runChatCompletion('Check.', { ...params, promptCachePhase: AgentPromptPhase.Recovery })
      await provider.runChatCompletion('Check.', { ...params, isOutputRecoveryAttempt: true, maxTokens: 2_048 })
      await provider.runChatCompletion('Check.', { ...params, maxTokens: 32_768 })
      const bodies = fetch.mock.calls.map(([, request]) => JSON.parse(request.body))
      expect(bodies.map((body) => body.max_tokens)).toEqual([16_384, 8_192, 2_048, 32_768])
      expect(bodies.map((body) => body.thinking.type)).toEqual(Array(4).fill(thinking))
    } finally {
      provider.dispose()
    }
  })

  it.each([
    [AgentPromptPhase.Acting, 'pause_turn', true],
    [AgentPromptPhase.Desktop, 'max_tokens', true],
    [AgentPromptPhase.Browser, 'end_turn', false],
    [AgentPromptPhase.Review, 'end_turn', true]
  ] as const)('keeps later errors visible for %s %s with initial usage %s', async (phase, reason, includeStart) => {
    const model = 'claude-sonnet-5-5'
    const provider = new AnthropicLLMProvider({ ...TARGET, provider: LLMProviders.Anthropic, model })
    const events = messageEvents(model, reason)
    if (!includeStart) events.shift()
    const error = { type: 'error', error: { type: 'api_error', message: 'Provider failed' } }
    const body = [...events, error].map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, {
      headers: { 'content-type': 'text/event-stream' }
    })))
    try {
      await expect(provider.runChatCompletion('Check.', {
        ...PARAMS, shouldStream: true, promptCachePhase: phase
      })).rejects.toThrow('Provider failed')
    } finally {
      provider.dispose()
    }
  })

  it('honors cancellation while processing a successful Messages finish', async () => {
    const model = 'claude-sonnet-5-5'
    const provider = new AnthropicLLMProvider({ ...TARGET, provider: LLMProviders.Anthropic, model })
    const body = messageEvents(model, 'tool_use').map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, {
      headers: { 'content-type': 'text/event-stream' }
    })))
    const controller = new AbortController()
    try {
      await expect(provider.runChatCompletion('Check.', {
        ...PARAMS, shouldStream: true, promptCachePhase: AgentPromptPhase.Desktop,
        signal: controller.signal,
        onStreamEvent(event): void {
          if (event.type === 'finish') controller.abort(new Error('Canceled'))
        }
      })).rejects.toThrow('Canceled')
    } finally {
      provider.dispose()
    }
  })

  async function checkMessage(
    provider: AISDKRemoteLLMProvider, model: string, phase: AgentPromptPhase, reason: string
  ): Promise<void> {
    const events = messageEvents(model, reason)
    const cancel = vi.fn()
    let body!: ReadableStreamDefaultController<Uint8Array>
    const stream = new ReadableStream<Uint8Array>({
      start(controller): void {
        body = controller
        body.enqueue(new TextEncoder().encode(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')))
      },
      cancel
    })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(stream, {
      headers: { 'content-type': 'text/event-stream' }
    })))
    const onStreamEvent = vi.fn()
    try {
      const result = provider.runChatCompletion('Check.', {
        ...PARAMS, shouldStream: true, promptCachePhase: phase, onStreamEvent
      })
      const resolved = vi.fn()
      void result.then(resolved, resolved)
      await vi.waitFor(() => expect(resolved).toHaveBeenCalledTimes(1))
      const response = await result
      expect(response.data.usage).toMatchObject({ prompt_tokens: 100, completion_tokens: 20 })
      const message = response.data.choices[0].message
      if (reason === 'tool_use') {
        expect(message.tool_calls[0].function).toEqual({ name: TOOL.function.name, arguments: '{"path":"README.md"}' })
      } else {
        expect(message.content).toBe('Verified.')
      }
      const count = onStreamEvent.mock.calls.length
      body.enqueue(new TextEncoder().encode(': heartbeat\n\n'))
      await new Promise((resolve) => setImmediate(resolve))
      expect(onStreamEvent).toHaveBeenCalledTimes(count)
      expect(cancel).not.toHaveBeenCalled()
      expect(onStreamEvent.mock.calls.filter(([event]) => event.type === 'finish')).toHaveLength(1)
    } finally {
      if (!cancel.mock.calls.length) body.close()
    }
  }

  it('finishes an incomplete websocket response even when the adapter leaves it open', async () => {
    const response = {
      id: 'resp_limited', created_at: 1, model: 'gpt-6.1-sol', status: 'incomplete',
      output: [], incomplete_details: { reason: 'max_output_tokens' },
      usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 }
    }
    websocketMocks.fetch.mockResolvedValueOnce(new Response(new ReadableStream({
      start(controller): void {
        controller.enqueue(new TextEncoder().encode(
          `data: ${JSON.stringify({ type: 'response.incomplete', response })}\n\n`
        ))
      }
    }), { headers: { 'content-type': 'text/event-stream' } }))
    const provider = new OpenAILLMProvider({
      provider: LLMProviders.OpenAI, model: response.model, label: 'OpenAI',
      isEnabled: true, isLocal: false, isResolved: true
    })

    try {
      const result = await runWithConversationSession(
        { sessionId: 'api-session' },
        async () => {
          const completion = await provider.runChatCompletion('Continue.', {
            ...createCompletionParams(null), shouldStream: true
          })
          expect(getActiveTurnInference()).toEqual({
            provider: LLMProviders.OpenAI,
            model: response.model,
            authMode: InferenceAuthMode.APIKey,
            credentialSource: InferenceCredentialSource.ProfileAPIKey,
            endpoint: 'wss://api.openai.com/v1/responses'
          })

          return completion
        }
      )
      expect(result.data.choices[0].finish_reason).toBe('length')
      expect(result.data.usage).toMatchObject({ prompt_tokens: 100, completion_tokens: 10 })
      expect(websocketMocks.close).toHaveBeenCalled()
    } finally {
      provider.dispose()
    }
  }, 2_000)

  it('refreshes a rejected subscription token once and uses rotated credentials on later requests', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(websocketMocks.fetch)
    accountMocks.getCredentials
      .mockResolvedValueOnce({ auth_kind: 'chatgpt', auth_flow: 'codex', chatgpt_account_id: 'workspace', access_token: 'expired-token' })
      .mockResolvedValueOnce({ auth_kind: 'chatgpt', auth_flow: 'codex', chatgpt_account_id: 'workspace', access_token: 'fresh-token' })
      .mockResolvedValueOnce({ auth_kind: 'chatgpt', auth_flow: 'codex', chatgpt_account_id: 'workspace', access_token: 'rotated-token' })
    websocketMocks.fetch
      .mockResolvedValueOnce(Response.json({}, { status: 401 }))
      .mockResolvedValueOnce(createCompletedResponsesStream())
      .mockResolvedValueOnce(createCompletedResponsesStream())
    const provider = new OpenAILLMProvider({
      provider: LLMProviders.OpenAI,
      model: 'gpt-6.1-sol',
      label: 'OpenAI',
      isEnabled: true,
      isLocal: false,
      isResolved: true,
      accountCredentials: {
        auth_kind: 'chatgpt', auth_flow: 'codex', chatgpt_account_id: 'workspace',
        access_token: 'expired-token',
        account_id: 'openai.test'
      }
    })

    await provider.runChatCompletion('Hello.', createCompletionParams(null))
    await provider.runChatCompletion('Hello again.', createCompletionParams(null))

    expect(accountMocks.getCredentials).toHaveBeenCalledWith('openai.test', undefined, true)
    expect(websocketMocks.create).toHaveBeenCalled()
    expect(websocketMocks.fetch.mock.calls.map(([, request]) =>
      new Headers(request.headers).get('authorization')
    )).toEqual(['Bearer expired-token', 'Bearer fresh-token', 'Bearer rotated-token'])
    expect(websocketMocks.close).toHaveBeenCalled()
    expect(accountMocks.markNeedsAttention).not.toHaveBeenCalled()
    provider.dispose()
  })

  it('reports reconnect after a forbidden subscription response without switching accounts', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(websocketMocks.fetch)
    accountMocks.getCredentials.mockResolvedValue({ auth_kind: 'chatgpt', auth_flow: 'codex', chatgpt_account_id: 'workspace', access_token: 'revoked-token' })
    websocketMocks.fetch.mockResolvedValueOnce(Response.json({}, { status: 403 }))
    const provider = new OpenAILLMProvider({
      provider: LLMProviders.OpenAI,
      model: 'gpt-6.1-sol',
      label: 'OpenAI',
      isEnabled: true,
      isLocal: false,
      isResolved: true,
      accountCredentials: {
        auth_kind: 'chatgpt', auth_flow: 'codex', chatgpt_account_id: 'workspace',
        access_token: 'revoked-token',
        account_id: 'openai.test'
      }
    })

    await expect(provider.runChatCompletion('Hello.', createCompletionParams(null)))
      .rejects.toThrow('/connection ai connect openai.test')
    expect(accountMocks.getCredentials).toHaveBeenCalledTimes(1)
    expect(accountMocks.markNeedsAttention).toHaveBeenCalledWith('openai.test')
    provider.dispose()
  })

  it('uses subscription audio directly and leaves video to local tools', () => {
    const provider = new OpenAILLMProvider({
      provider: LLMProviders.OpenAI, model: 'gpt-6.3-astra', label: 'OpenAI',
      isEnabled: true, isLocal: false, isResolved: true,
      accountCredentials: { auth_kind: 'chatgpt', auth_flow: 'codex', access_token: 'fixture' }
    }) as unknown as ProviderWithPrivateCallOptions
    const options = provider.buildCallOptions([{
      role: 'user', content: 'Source: /local/clip.mp4',
      files: [
        { mediaType: 'audio/mpeg', dataBase64: 'YXVkaW8=' },
        { mediaType: 'video/mp4', dataBase64: 'dmlkZW8=' }
      ]
    }], createCompletionParams(null))

    expect(JSON.stringify(options['prompt'])).toContain('YXVkaW8=')
    expect(JSON.stringify(options['prompt'])).toContain('/local/clip.mp4')
    expect(JSON.stringify(options)).not.toContain('dmlkZW8=')
    expect(JSON.stringify(options)).not.toContain('video_read')
  })

  it.each([
    ['meta/muse-spark-1.3', 'audio/wav'],
    ['meta/muse-spark-1.3', 'video/mp4'],
    ['openai/gpt-6.3-astra', 'audio/wav'],
    ['openai/gpt-6.3-astra', 'audio/mpeg']
  ] as const)('preserves native media for %s (%s)', (model, mediaType) => {
    const options = createOpenRouterProvider(model).buildCallOptions([
      { role: 'user', content: 'Describe the attachment.', files: [{ dataBase64: 'bWVkaWE=', mediaType }] }
    ], createCompletionParams(null))
    expect(options['prompt']).toContainEqual({ role: 'user', content: [
      { type: 'text', text: 'Describe the attachment.' },
      { type: 'file', data: { type: 'data', data: 'bWVkaWE=' }, mediaType }
    ] })
  })
  it.each(['z-ai/glm-5.3', 'unknown-model'])('keeps local fallback references without sending unsupported media to %s', (model) => {
    const options = createOpenRouterProvider(model).buildCallOptions([{ role: 'user', content: 'Source: /local/image.png',
      files: [{ dataBase64: 'aW1hZ2U=', mediaType: 'image/png' }] }], createCompletionParams(null))
    expect(JSON.stringify(options['prompt'])).toContain('/local/image.png')
    expect(JSON.stringify(options['prompt'])).toContain('local document extraction/OCR')
    expect(JSON.stringify(options['prompt'])).not.toContain('aW1hZ2U=')
  })
  it.each(['image/png', 'application/pdf'])('preserves owner %s parts alongside the request without an auxiliary call', (mediaType) => {
    const provider = createOpenRouterProvider('openai/gpt-6.1-sol')
    const options = provider.buildCallOptions([{ role: 'user', content: 'Read this page.',
      files: [{ dataBase64: 'aW1hZ2U=', mediaType, filename: 'source' }] }], createCompletionParams(null))
    expect(options['prompt']).toContainEqual({ role: 'user', content: [
      { type: 'text', text: 'Read this page.' },
      { type: 'file', data: { type: 'data', data: 'aW1hZ2U=' }, mediaType, filename: 'source' }
    ] })
    expect(openRouterMocks.languageModel.doGenerate).not.toHaveBeenCalled()
  })
  it.each(['chatgpt', 'api_key'] as const)('uses the %s draft socket only for the matching session and authorization', async (kind) => {
    const credentials = kind === 'chatgpt'
      ? { auth_kind: kind, auth_flow: 'codex', chatgpt_account_id: 'workspace', access_token: 'draft-token' }
      : { auth_kind: kind, api_key: 'draft-token' }
    const refreshed = kind === 'chatgpt'
      ? { ...credentials, access_token: 'refreshed-token' }
      : { ...credentials, api_key: 'refreshed-token' }
    const target = { ...TARGET, provider: LLMProviders.OpenAI, model: 'gpt-6.1-sol' }
    const provider = new OpenAILLMProvider({ ...target, accountCredentials: { ...credentials, account_id: 'openai.test' } })
    const reconnected = new OpenAILLMProvider({ ...target, accountCredentials: { ...refreshed, account_id: 'openai.test' } })
    accountMocks.getCredentials.mockResolvedValue(credentials)
    websocketMocks.fetch.mockImplementation(async () => createCompletedResponsesStream())
    await provider.preconnectDraft('media-session')
    expect(websocketMocks.preconnect).toHaveBeenCalledTimes(1)
    expect(websocketMocks.fetch).not.toHaveBeenCalled()
    expect(websocketMocks.create).toHaveBeenCalledTimes(1)

    const params = {
      ...createCompletionParams(null), promptCachePhase: AgentPromptPhase.Acting,
      shouldStream: true, onStreamEvent: vi.fn()
    }

    try {
      await runWithProfileContext({ profileName: 'another-profile' }, () =>
        provider.runChatCompletion('Other profile', params))
      vi.mocked(getActiveConversationSessionId).mockReturnValue('another-session')
      await provider.runChatCompletion('Other conversation', params)
      vi.mocked(getActiveConversationSessionId).mockReturnValue('media-session')
      expect(websocketMocks.create).toHaveBeenCalledTimes(3)
      await provider.runChatCompletion('Same conversation', params)
      expect(websocketMocks.create).toHaveBeenCalledTimes(3)

      await provider.preconnectDraft('media-session')
      accountMocks.getCredentials.mockResolvedValue(refreshed)
      await reconnected.runChatCompletion('After token refresh', params)
      expect(websocketMocks.create).toHaveBeenCalledTimes(5)
      expect(new Headers(websocketMocks.fetch.mock.calls.at(-1)![1].headers).get('authorization')).toBe('Bearer refreshed-token')
    } finally {
      vi.mocked(getActiveConversationSessionId).mockReturnValue('media-session')
      provider.dispose()
      reconnected.dispose()
    }
  })

  it('opens a hosted HTTP connection without sending credentials or an inference request', async () => {
    const provider = new DeepSeekLLMProvider({
      ...TARGET, provider: LLMProviders.DeepSeek, model: 'deepseek-v4-flash',
      accountCredentials: { api_key: 'fixture-key', base_url: 'https://gateway.example.test/test/v1' }
    })
    websocketMocks.fetch.mockResolvedValue(new Response(null, { status: 401 }))
    try {
      await provider.preconnectDraft('media-session')
      expect(websocketMocks.fetch).toHaveBeenCalledExactlyOnceWith('https://gateway.example.test', {
        method: 'HEAD', redirect: 'manual', signal: expect.any(AbortSignal)
      })
    } finally {
      provider.dispose()
    }
  })

  it('retires an aborted websocket before another completion can reuse it', async () => {
    const controller = new AbortController()
    const provider = new OpenAILLMProvider({
      provider: LLMProviders.OpenAI,
      model: 'gpt-6.1-sol',
      label: 'OpenAI',
      isEnabled: true,
      isLocal: false,
      isResolved: true,
      accountCredentials: { auth_kind: 'api_key', api_key: 'selected-key' }
    })
    websocketMocks.fetch
      .mockImplementationOnce(async () => {
        controller.abort(new Error('Canceled'))
        return createCompletedResponsesStream()
      })
      .mockResolvedValueOnce(createCompletedResponsesStream())

    await expect(provider.runChatCompletion('Old turn', {
      ...createCompletionParams(null),
      shouldStream: true,
      signal: controller.signal
    })).rejects.toThrow('Canceled')
    expect(websocketMocks.close).toHaveBeenCalled()

    await provider.runChatCompletion('New turn', {
      ...createCompletionParams(null),
      shouldStream: true
    })
    expect(websocketMocks.create).toHaveBeenCalledTimes(1)
    provider.dispose()
  })

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(CONFIG_MANAGER.getConfig).mockReturnValue({
      llm: { model_settings: {} }
    } as ReturnType<typeof CONFIG_MANAGER.getConfig>)
    websocketMocks.fetch.mockReset()
    vi.spyOn(globalThis, 'fetch').mockImplementation(websocketMocks.fetch)
    websocketMocks.create.mockImplementation(({ url, headers }) => ({
      busy: false,
      preconnect: websocketMocks.preconnect,
      fetch: (body: Record<string, unknown>, signal?: AbortSignal): Promise<Response> =>
        websocketMocks.fetch(url, { headers, body: JSON.stringify(body), signal }),
      close: websocketMocks.close
    }))
    vi.stubEnv('LEON_OPENROUTER_API_KEY', 'test-openrouter-key')
  })

  it('adds a JSON instruction when structured response format is enabled', () => {
    const provider = createOpenRouterProvider()
    const options = provider.buildCallOptions('Choose a tool.', createCompletionParams({
      type: 'object',
      properties: {
        type: { type: 'string' }
      },
      required: ['type'],
      additionalProperties: false
    }))

    const messages = options['prompt'] as Array<Record<string, unknown>>
    const systemMessage = messages[0] as Record<string, unknown>

    expect(systemMessage['role']).toBe('system')
    expect(systemMessage['content']).toContain('JSON')
    expect(options['responseFormat']).toEqual({
      type: 'json',
      schema: {
        type: 'object',
        properties: {
          type: { type: 'string' }
        },
        required: ['type'],
        additionalProperties: false
      },
      name: 'structured_output'
    })
  })

  it('does not add the JSON instruction for plain text calls', () => {
    const provider = createOpenRouterProvider()
    const options = provider.buildCallOptions(
      'Answer normally.',
      createCompletionParams(null)
    )

    const messages = options['prompt'] as Array<Record<string, unknown>>
    const systemMessage = messages[0] as Record<string, unknown>

    expect(systemMessage['content']).toBe('Plan the next step.')
    expect(options['responseFormat']).toBeUndefined()
  })

  it('forwards deterministic generation options to the provider', () => {
    const provider = createOpenRouterProvider()
    const options = provider.buildCallOptions('Choose a tool.', {
      ...createCompletionParams(null),
      seed: 7,
      temperature: 0
    })

    expect(options['seed']).toBe(7)
    expect(options['temperature']).toBe(0)
  })

  it('preserves assistant tool calls and matching tool results', () => {
    const provider = createOpenRouterProvider()
    const options = provider.buildCallOptions(
      [
        { role: 'user', content: 'Look up the current value.' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              id: 'call_1',
              type: 'function',
              function: {
                name: 'test__lookup__run',
                arguments: JSON.stringify({ query: 'current value' })
              }
            }
          ]
        },
        {
          role: 'tool',
          toolCallId: 'call_1',
          toolName: 'test__lookup__run',
          content: 'The value is 42.'
        }
      ],
      createCompletionParams(null)
    )

    expect(options['prompt']).toEqual([
      { role: 'system', content: 'Plan the next step.' },
      {
        role: 'user',
        content: [{ type: 'text', text: 'Look up the current value.' }]
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call_1',
            toolName: 'test__lookup__run',
            input: { query: 'current value' }
          }
        ]
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call_1',
            toolName: 'test__lookup__run',
            output: {
              type: 'text',
              value: 'The value is 42.'
            }
          }
        ]
      }
    ])
  })

  it.each([
    'openai-responses',
    'openrouter'
  ])('delivers tool images through the portable %s schema', (flavor) => {
    const provider = createOpenRouterProvider()
    provider.config.flavor = flavor
    const options = provider.buildCallOptions(
      [
        { role: 'user', content: 'Inspect the window.' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              id: 'call_vision',
              type: 'function',
              function: {
                name: 'computer_use__cua__get_window_state',
                arguments: '{}'
              }
            }
          ]
        },
        {
          role: 'tool',
          toolCallId: 'call_vision',
          toolName: 'computer_use__cua__get_window_state',
          content: 'Window captured.',
          files: [
            {
              dataBase64: 'aW1hZ2U=',
              mediaType: 'image/png',
              filename: 'window.png',
              visualDetail: 'high'
            }
          ]
        }
      ],
      createCompletionParams(null)
    )
    const messages = options['prompt'] as Array<Record<string, unknown>>

    expect(messages[3]).toMatchObject({
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          output: {
            type: 'text',
            value: 'Window captured.'
          }
        }
      ]
    })
    const imagePart = {
      type: 'file',
      mediaType: 'image/png',
      filename: 'window.png',
      ...(flavor === 'openai-responses'
        ? {
            providerOptions: {
              openai: { imageDetail: 'high' }
            }
          }
        : {})
    }
    expect(messages[4]).toMatchObject({
      role: 'user',
      content: [
        {
          type: 'text',
          text: 'Visual evidence returned by computer_use__cua__get_window_state.'
        },
        imagePart
      ]
    })
  })

  it('keeps parallel tool results ahead of their visual evidence', () => {
    const provider = createOpenRouterProvider()
    const options = provider.buildCallOptions(
      [
        { role: 'user', content: 'Inspect both windows.' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              id: 'call_1',
              type: 'function',
              function: { name: 'inspect_first', arguments: '{}' }
            },
            {
              id: 'call_2',
              type: 'function',
              function: { name: 'inspect_second', arguments: '{}' }
            }
          ]
        },
        {
          role: 'tool',
          toolCallId: 'call_1',
          toolName: 'inspect_first',
          content: 'First window captured.',
          files: [{ dataBase64: 'Zmlyc3Q=', mediaType: 'image/png' }]
        },
        {
          role: 'tool',
          toolCallId: 'call_2',
          toolName: 'inspect_second',
          content: 'Second window captured.'
        }
      ],
      createCompletionParams(null)
    )
    const messages = options['prompt'] as Array<Record<string, unknown>>

    expect(messages[3]).toMatchObject({
      role: 'tool',
      content: [
        { toolCallId: 'call_1' },
        { toolCallId: 'call_2' }
      ]
    })
    expect(messages[4]).toMatchObject({
      role: 'user',
      content: [
        { type: 'text', text: 'Visual evidence returned by inspect_first.' },
        { type: 'file', mediaType: 'image/png' }
      ]
    })
  })

  it('makes malformed historical tool arguments safe for recovery turns', () => {
    const provider = createOpenRouterProvider()
    const malformedArguments = '{"query":"truncated'
    const options = provider.buildCallOptions(
      [
        { role: 'user', content: 'Look up the current value.' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              id: 'call_1',
              type: 'function',
              function: {
                name: 'test__lookup__run',
                arguments: malformedArguments
              }
            }
          ]
        },
        {
          role: 'tool',
          toolCallId: 'call_1',
          toolName: 'test__lookup__run',
          content: 'Tool input rejected: tool_input must be valid JSON.'
        }
      ],
      createCompletionParams(null)
    )
    const messages = options['prompt'] as Array<Record<string, unknown>>
    const assistantMessage = messages[2] as Record<string, unknown>

    expect(assistantMessage['content']).toEqual([
      {
        type: 'tool-call',
        toolCallId: 'call_1',
        toolName: 'test__lookup__run',
        input: {
          invalid_tool_arguments: true,
          raw_arguments: malformedArguments
        }
      }
    ])
  })

  it('streams provider text and clears the draft from a failed attempt', async () => {
    const emit = vi.fn()
    const answerStream = new AgentAnswerStream(emit)
    const onReasoningToken = vi.fn()
    const onStreamEvent = vi.fn()

    answerStream.push('Discard the failed attempt.')

    openRouterMocks.languageModel.doStream.mockResolvedValue({
      response: { headers: { 'x-request-id': 'req-test' } },
      stream: (async function* (): AsyncGenerator<Record<string, unknown>> {
        yield { type: 'response-metadata', id: 'resp-test' }
        yield { type: 'tool-input-delta', id: 'call-test', delta: '{}' }
        yield { type: 'reasoning-delta', delta: 'Thinking' }
        expect(emit).toHaveBeenCalledTimes(2)
        yield { type: 'text-delta', delta: 'Hello' }
        expect(emit).toHaveBeenCalledTimes(3)
        yield { type: 'text-delta', delta: ' world' }
        expect(emit).toHaveBeenCalledTimes(4)
        yield { type: 'finish', finishReason: { unified: 'stop' } }
      })()
    })

    await createOpenRouterProvider().runChatCompletion('Hello.', {
      ...createCompletionParams(null),
      shouldStream: true,
      onToken: (token) => {
        if (typeof token === 'string') answerStream.push(token)
      },
      onReasoningToken,
      onStreamEvent
    })

    expect(onStreamEvent).toHaveBeenCalledWith({
      type: 'stream-open', transport: 'http', requestId: 'req-test'
    })
    expect(onStreamEvent).toHaveBeenCalledWith({
      type: 'response-metadata', responseId: 'resp-test', requestAccepted: true
    })
    expect(onStreamEvent).toHaveBeenCalledWith({ type: 'tool-input-delta' })
    expect(onReasoningToken).toHaveBeenCalledExactlyOnceWith('Thinking')
    expect(emit).toHaveBeenCalledTimes(4)
    expect(emit.mock.calls[1]![0]).toMatchObject({ reset: true, token: '' })
    answerStream.finish()
    expect(emit).toHaveBeenCalledTimes(4)
    expect(emit).toHaveBeenLastCalledWith({
      token: ' world',
      generationId: expect.any(String)
    })
  })

  it.each([false, true])(
    'retains generated files and never dispatches hosted tools locally (stream=%s)',
    async (streaming) => {
      const parts = [
        {
          type: 'tool-call',
          toolCallId: 'hosted',
          toolName: 'image_generation',
          input: '{}',
          providerExecuted: true
        },
        {
          type: 'file',
          data: new Uint8Array([1, 2, 3]),
          mediaType: 'image/png'
        }
      ]

      openRouterMocks.languageModel.doGenerate.mockResolvedValue({
        content: parts,
        finishReason: { unified: 'stop' }
      })
      openRouterMocks.languageModel.doStream.mockResolvedValue({
        stream: (async function* (): AsyncGenerator<Record<string, unknown>> {
          for (const part of parts) {
            yield part
          }
        })()
      })
      const response = await createOpenRouterProvider().runChatCompletion(
        'Create an image.',
        {
          ...createCompletionParams(null),
          shouldStream: streaming
        }
      )

      expect(mediaMocks.persist).toHaveBeenCalledWith(
        'media-session',
        expect.any(String),
        [
          {
            data: new Uint8Array([1, 2, 3]),
            mime_type: 'image/png',
            filename: 'generated-1.png'
          }
        ]
      )
      const message = (
        response.data['choices'] as Array<{ message: Record<string, unknown> }>
      )[0]!.message

      expect(message['tool_calls']).toBeUndefined()
      expect(message['content']).toContain('image.png')
    }
  )

  it('preserves non-streaming provider accounting', async () => {
    openRouterMocks.languageModel.doGenerate.mockResolvedValue({
      content: [{ type: 'text', text: 'Done.' }],
      usage: { inputTokens: { total: 100, cacheRead: 80 }, outputTokens: { total: 20 } },
      providerMetadata: { openrouter: { usage: { cost: 0.001 } } },
      finishReason: { unified: 'stop' }
    })
    const response = await createOpenRouterProvider().runChatCompletion('Hello.', {
      ...createCompletionParams(null), shouldStream: false
    })
    expect(response.data['usage']).toMatchObject({
      prompt_tokens: 100, completion_tokens: 20,
      accounting: { cachedInputTokens: 80, costUSD: 0.001, costEstimated: false }
    })
  })

  it('preserves streaming length finishes for agent recovery', async () => {
    openRouterMocks.languageModel.doStream.mockResolvedValue({
      stream: (async function* (): AsyncGenerator<Record<string, unknown>> {
        yield {
          type: 'finish',
          finishReason: {
            unified: 'length',
            raw: 'max_tokens'
          },
          usage: {
            inputTokens: { total: 100, cacheRead: 80 },
            outputTokens: { total: 1_024 }
          },
          providerMetadata: { openrouter: { usage: { cost: 0.001 } } }
        }
      })()
    })
    const provider = createOpenRouterProvider()
    const response = await provider.runChatCompletion(
      'Continue.',
      {
        ...createCompletionParams(null),
        shouldStream: true
      }
    )
    const choices = response.data['choices'] as Array<Record<string, unknown>>

    expect(choices[0]?.['finish_reason']).toBe('length')
    expect(response.data['usage']).toMatchObject({
      prompt_tokens: 100,
      accounting: { cachedInputTokens: 80, costUSD: 0.001, costEstimated: false }
    })
  })

  it('streams Z.ai tool arguments into a provisional call before returning its completed decision', async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const fetch = vi.fn().mockResolvedValue(new Response(new ReadableStream({
      start(streamController): void {
        controller = streamController
      }
    }), { headers: { 'content-type': 'text/event-stream' } }))
    vi.stubGlobal('fetch', fetch)
    const provider = new ZAILLMProvider({ ...TARGET, provider: LLMProviders.ZAI, model: 'glm-5.4' })
    const calls: OpenAIToolCall[] = []
    const completion = provider.runChatCompletion('Read README.md', {
      ...PARAMS,
      shouldStream: true,
      onToolCall: (call): void => {
        calls.push(call)
      }
    })
    const send = (delta: Record<string, unknown>, finishReason: string | null = null): void => {
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({
        id: 'response-1', model: 'glm-5.4', created: 1,
        choices: [{ index: 0, delta, finish_reason: finishReason }]
      })}\n\n`))
    }

    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
    send({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'read_file', arguments: '{"path":' } }] })
    await vi.waitFor(() => expect(calls.at(-1)?.function.arguments).toBe('{"path":'))
    expect(JSON.parse(fetch.mock.calls[0]![1].body).tool_stream).toBe(true)
    send({ tool_calls: [{ index: 0, function: { arguments: '"README.md"}' } }] }, 'tool_calls')
    controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'))
    controller.close()

    const response = await completion
    expect(response.data.choices[0].message.tool_calls[0]).toMatchObject({
      id: 'call-1', function: { name: 'read_file', arguments: '{"path":"README.md"}' }
    })
  })

  it('keeps tools directly callable on a DeepSeek gateway without Messages support', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(CHAT_RESPONSE))
    vi.stubGlobal('fetch', fetch)
    const provider = new DeepSeekLLMProvider({
      ...TARGET,
      provider: LLMProviders.DeepSeek,
      model: 'deepseek-flash',
      accountCredentials: { api_key: 'fixture-key', base_url: 'https://gateway.example.test/v1' }
    })

    try {
      expect(provider.agentToolLoading).toBeUndefined()
      await provider.runChatCompletion([
        { role: 'user', content: 'Local environment.', runtimeContext: {}, addedToolNames: [TOOL.function.name] },
        { role: 'user', content: 'Read the file.' }
      ], { ...PARAMS, tools: [TOOL], shouldStream: false, promptCachePhase: AgentPromptPhase.Acting })

      const [url, request] = fetch.mock.calls[0]!
      expect(String(url)).toBe('https://gateway.example.test/v1/chat/completions')
      expect(JSON.parse(request.body).tools).toMatchObject([{ function: { name: TOOL.function.name } }])
      expect(request.body).not.toContain('tool_addition')
    } finally {
      provider.dispose()
    }
  })

  it('uses the native DeepSeek SDK for tool turns and Responses for schema-constrained output', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json(CHAT_RESPONSE))
      .mockResolvedValueOnce(Response.json({
        id: 'response-2', object: 'response', created_at: 1, model: 'deepseek-flash', status: 'completed',
        output: [{ type: 'message', id: 'message-1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '{"done":true}', annotations: [] }] }],
        usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120, input_tokens_details: { cached_tokens: 80 } }
      }))
    vi.stubGlobal('fetch', fetch)
    const provider = new DeepSeekLLMProvider({ ...TARGET, provider: LLMProviders.DeepSeek, model: 'deepseek-flash' })

    const onStreamEvent = vi.fn()
    const response = await provider.runChatCompletion('Read README.md', { ...PARAMS, onStreamEvent })
    expect(fetch.mock.calls[0]![0]).toMatch(/\/chat\/completions$/)
    expect(response.data.choices[0].message.tool_calls[0].function.name).toBe('read_file')
    expect(response.data.usage.prompt_tokens).toBe(100)

    await provider.runChatCompletion('Is it done?', {
      ...PARAMS,
      onStreamEvent,
      toolChoice: 'none',
      data: { done: { type: 'boolean' } }
    })
    expect(fetch.mock.calls[1]![0]).toMatch(/\/responses$/)
    expect(JSON.parse(fetch.mock.calls[0]![1].body)).not.toHaveProperty('max_tokens')
    expect(JSON.parse(fetch.mock.calls[1]![1].body)).not.toHaveProperty('max_output_tokens')
    expect(JSON.parse(fetch.mock.calls[1]![1].body).text.format.type).toBe('json_schema')
    expect(onStreamEvent.mock.calls.filter(([event]) => event.type === 'prompt-cache')).toHaveLength(2)
    expect(JSON.parse(fetch.mock.calls[0]![1].body)).not.toHaveProperty('prompt_cache_key')
  })

  it('uses Groq Responses while preserving native seed and hidden-reasoning controls', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({
        id: 'response-1', object: 'response', created_at: 1, model: 'openai/gpt-oss-120b', status: 'completed',
        output: [{ type: 'function_call', id: 'item-1', call_id: 'call-1', name: 'read_file', arguments: '{"path":"README.md"}', status: 'completed' }],
        usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120, input_tokens_details: { cached_tokens: 80 } }
      }))
      .mockResolvedValueOnce(Response.json(CHAT_RESPONSE))
    vi.stubGlobal('fetch', fetch)
    const provider = new GroqLLMProvider({ ...TARGET, provider: LLMProviders.Groq, model: 'openai/gpt-oss-120b' })

    const response = await provider.runChatCompletion('Read README.md', PARAMS)
    expect(fetch.mock.calls[0]![0]).toMatch(/\/responses$/)
    expect(response.data.usage.accounting.cachedInputTokens).toBe(80)
    expect(response.data.choices[0].message.tool_calls[0].function.name).toBe('read_file')

    await provider.runChatCompletion('Read README.md', { ...PARAMS, seed: 42, reasoningMode: 'off' })
    expect(fetch.mock.calls[1]![0]).toMatch(/\/chat\/completions$/)
    expect(JSON.parse(fetch.mock.calls[1]![1].body)).toMatchObject({ seed: 42, reasoning_format: 'hidden' })
  })

  it('uses the dedicated OpenRouter SDK for tool decisions and retains provider reasoning for replay', async () => {
    const actual = await vi.importActual<typeof import('@openrouter/ai-sdk-provider')>('@openrouter/ai-sdk-provider')
    openRouterMocks.createOpenRouter.mockImplementationOnce((...args: unknown[]) =>
      actual.createOpenRouter(args[0] as Parameters<typeof actual.createOpenRouter>[0]) as unknown as
        ReturnType<typeof openRouterMocks.createOpenRouter>
    )
    const reasoningDetails = [{ type: 'reasoning.text', text: 'Inspect the file.', signature: 'signature-1', format: 'anthropic-claude-v1', index: 0 }]
    const fixture = structuredClone(CHAT_RESPONSE)
    const message = { ...fixture.choices[0]!.message, reasoning_details: reasoningDetails }
    const fetch = vi.fn().mockResolvedValue(Response.json({
      ...fixture,
      choices: [{ ...fixture.choices[0], message }]
    }))
    vi.stubGlobal('fetch', fetch)
    const provider = new OpenRouterLLMProvider({ ...TARGET, provider: LLMProviders.OpenRouter, model: 'anthropic/claude-sonnet-5' })

    const response = await provider.runChatCompletion('Read README.md', PARAMS)
    expect(fetch.mock.calls[0]![0]).toMatch(/\/chat\/completions$/)
    expect(response.data.choices[0].message.tool_calls[0].function.name).toBe('read_file')
    expect(response.data.choices[0].message.reasoningItems[0].providerOptions.openrouter.reasoning_details).toEqual(reasoningDetails)
  })

})

describe('managed llama.cpp memory budgets', () => {
  const server = path.resolve('runtime', 'llama-server')
  const modelArguments = ['--model', path.resolve('fixture.gguf')]
  const device = { kind: 'device', name: 'GPU0', total: 16_384, free: 12_288, self: 6_000,
    model: 4_000, context: 1_000, compute: 1_000 }
  const host = { kind: 'host', name: 'Host', self: 1_000,
    model: 500, context: 250, compute: 250 }
  const estimate = (rows: unknown[]): string => JSON.stringify({
    type: 'fit_memory_breakdown', data: { unit: 'MiB', rows }
  })

  beforeEach(() => {
    vi.spyOn(SystemHelper, 'isWindows').mockReturnValue(false)
    vi.spyOn(SystemHelper, 'isMacOS').mockReturnValue(false)
    vi.spyOn(SystemHelper, 'getTotalRAM').mockReturnValue(32)
    vi.spyOn(SystemHelper, 'getFreeRAMInBytes').mockReturnValue(20 * 1_024 ** 3)
  })

  it('keeps the native fitted context and placement within independent GPU and host budgets', async () => {
    const run = vi.spyOn(RuntimeHelper, 'runBinary')
      .mockResolvedValueOnce(estimate([device, host]))
      .mockResolvedValueOnce('-c 262144 -ngl -1 -ot "blk.*.ffn_up_exps.weight=CPU"')
      .mockResolvedValueOnce(estimate([
        { ...device, self: 5_000, model: 3_000 },
        { ...host, self: 2_000, model: 1_500 }
      ]))
    const plan = await resolveLlamaCPPContextPlan(server, modelArguments)

    expect(plan.contextTokens).toBe(262_144)
    expect(plan.arguments).toEqual(['-c', '262144', '-ngl', '-1',
      '-ot', 'blk.*.ffn_up_exps.weight=CPU', '--fit', 'off', '--cache-ram', '2048'])
    expect(plan.hostBudgetMiB).toBe(15_155)
    expect(plan.executionMode).toBe(LlamaCPPExecutionMode.CPUOffload)
    expect(plan.devices[0]).toMatchObject({ modelMiB: 3_000, contextMiB: 1_000, computeMiB: 1_000 })
    expect(plan.cpuOffloadedModelRatio).toBe(0.25)
    expect(run.mock.calls[1]![1]).toContain('1639')
    expect(run.mock.calls[1]![1]).not.toContain('--ctx-size')
    expect(run.mock.calls[2]![1]).toContain('blk.*.ffn_up_exps.weight=CPU')
  })

  it.each([
    { availableHostMiB: 12_000, fits: true },
    { availableHostMiB: 12_000, fits: false },
    { availableHostMiB: 1_024, fits: true },
    { availableHostMiB: 512, fits: true }
  ])('fits routed experts without reducing context or consuming reserved RAM ($availableHostMiB MiB, $fits)',
    async ({ availableHostMiB, fits }) => {
      const args = getLlamaCPPModelArguments(path.resolve('local-quant.gguf'))
      const cuda = { ...device, name: 'CUDA0' }
      const fitted = '-c 131072 -ngl 42 -ot "blk.*.ffn_up_exps.weight=CPU"'
      const hostBudget = 15_155 - 2_048
      vi.spyOn(RuntimeHelper, 'runBinary').mockImplementation(async (_, flags) => {
        if (!flags.includes('--fit-print')) {
          return fitted
        }

        const cache = flags.includes('--moe-cache-mib') ? Number(flags[flags.indexOf('--moe-cache-mib') + 1]) : 0
        const allocated = flags.includes('-ot')
        const hostMiB = hostBudget - availableHostMiB + (allocated ? cache : 0)
        const model = allocated ? 4_096 - cache : 8_192
        const self = allocated && !fits && cache > 1_024 ? cuda.free : cuda.self

        return estimate([{ ...cuda, model, self }, { ...host, self: hostMiB }])
      })

      const plan = await resolveLlamaCPPContextPlan(server, args, undefined, undefined, {
        gguf: { architecture: 'qwen4exp', draftLayers: 1 }
      })

      expect(plan.contextTokens).toBe(131_072)
      if (availableHostMiB < 1_024) {
        expect(plan.expertCacheMiB).toBe(0)
        expect(plan.arguments).not.toContain('--moe-cache-mib')
      } else {
        expect(plan.expertCacheMiB).toBe(fits && availableHostMiB > 1_024 ? 2_048 : 1_024)
        expect(plan.arguments).toContain(String(plan.expertCacheMiB))
      }
      expect(plan.hostEstimatedMiB).toBeLessThanOrEqual(plan.hostBudgetMiB)
      expect(plan.arguments).toEqual(expect.arrayContaining([
        '--spec-type', 'draft-mtp',
        '--load-mode', 'mmap', '--lazy-mode', 'on', 'per_layer_token_embd=CPU'
      ]))
    })

  it.each([
    { devices: ['CUDA0'], batchContext: 131_072, batchWorkspaceMiB: 2_000, largerBatch: true },
    { devices: ['CUDA0'], batchContext: 131_072, batchWorkspaceMiB: 10_000, largerBatch: false },
    { devices: ['CUDA0'], batchContext: 65_536, batchWorkspaceMiB: 2_000, largerBatch: false },
    { devices: ['CUDA0', 'CUDA1'], batchContext: 131_072, batchWorkspaceMiB: 2_000, largerBatch: false }
  ])('fits prefill within the existing context, projector and device budgets ($devices, $batchContext tokens, $batchWorkspaceMiB MiB)',
    async ({ devices, batchContext, batchWorkspaceMiB, largerBatch }) => {
      const run = vi.spyOn(RuntimeHelper, 'runBinary').mockImplementation(async (_, flags) => {
        const wide = flags.includes('--ubatch-size')
        if (!flags.includes('--fit-print')) {
          return `-c ${wide ? batchContext : 131_072} -ngl 42 -ot "blk.*.ffn_up_exps.weight=CPU"`
        }

        const compute = wide ? batchWorkspaceMiB : device.compute
        const model = flags.includes('-ot') ? 2_000 : device.model
        const rows = devices.map((name) => ({
          ...device, name, model, compute, self: model + device.context + compute
        }))

        return estimate([...rows, host])
      })

      const plan = await resolveLlamaCPPContextPlan(server, modelArguments, undefined, undefined, {
        gguf: { architecture: 'qwen4exp', draftLayers: 0 },
        requireGPU: true, projectorSizeBytes: 600 * 1_024 ** 2
      })

      expect(plan.contextTokens).toBe(131_072)
      expect(plan.projectorOnGPU).toBe(true)
      expect(plan.expertCacheMiB).toBe(1_024)
      expect(plan.prefillBatchTokens).toBe(largerBatch ? 2_048 : undefined)
      const batchFlags = ['--batch-size', '2048', '--ubatch-size', '2048']
      if (largerBatch) {
        expect(plan.arguments).toEqual(expect.arrayContaining(batchFlags))
        expect(run.mock.calls.at(-1)?.[1]).toEqual(expect.arrayContaining(batchFlags))
      } else {
        expect(plan.arguments).not.toContain('--ubatch-size')
      }
      if (devices.length > 1) {
        expect(run.mock.calls.every(([, flags]) => !flags.includes('--ubatch-size'))).toBe(true)
      }
    })

  it.each([
    { backend: 'CUDA0', free: 12_288, draft: true },
    { backend: 'CUDA0', free: 9_000, draft: false },
    { backend: 'Vulkan0', free: 12_288, draft: false }
  ])('keeps 128K and enables DFlash only when the supported GPU can fit it ($backend, $free MiB)',
    async ({ backend, free, draft }) => {
      vi.spyOn(RuntimeHelper, 'runBinary').mockImplementation(async (_, flags) =>
        flags.includes('--fit-print')
          ? estimate([{ ...device, name: backend, free }, host])
          : '-c 131072 -ngl -1')

      const plan = await resolveLlamaCPPContextPlan(server, modelArguments, undefined, 131_072, {
        requireGPU: true,
        gguf: { architecture: 'muse-glimmer', draftLayers: 0 },
        draftSizeBytes: 1_800 * 1_024 ** 2
      })

      expect(plan.contextTokens).toBe(131_072)
      expect(Boolean(plan.draftOnGPU)).toBe(draft)
      expect(plan.executionMode).toBe(LlamaCPPExecutionMode.GPU)
    })

  it('keeps a Metal draft on GPU when the requested context fits with its host workspace', async () => {
    vi.spyOn(SystemHelper, 'isMacOS').mockReturnValue(true)
    vi.spyOn(SystemHelper, 'getInformation').mockReturnValue({
      cpuArchitecture: CPUArchitectures.ARM64
    } as ReturnType<typeof SystemHelper.getInformation>)
    const metal = { ...device, name: 'MTL0' }
    vi.spyOn(RuntimeHelper, 'runBinary').mockImplementation(async (_, flags) => {
      if (flags.includes('--fit-print')) {
        const fixed = flags.includes('--ctx-size') || flags.includes('-c')
        return estimate([metal, { ...host, self: fixed ? host.self : 8_000 }])
      }

      const margin = Number(flags[flags.indexOf('--fit-target') + 1])
      return `-c 131072 -ngl ${metal.free - margin >= metal.self ? -1 : 32}`
    })

    const plan = await resolveLlamaCPPContextPlan(server, modelArguments, undefined, 131_072, {
      requireGPU: true, draftSizeBytes: 1_800 * 1_024 ** 2
    })

    expect(plan).toMatchObject({ contextTokens: 131_072, executionMode: LlamaCPPExecutionMode.GPU, draftOnGPU: true })
  })

  it('loads a Qwen4 without a draft head using its native weight placement', async () => {
    vi.spyOn(RuntimeHelper, 'runBinary')
      .mockResolvedValueOnce(estimate([device, host]))
      .mockResolvedValueOnce('-c 131072 -ngl -1')
      .mockResolvedValueOnce(estimate([device, host]))

    const plan = await resolveLlamaCPPContextPlan(server, modelArguments, undefined, undefined, {
      gguf: { architecture: 'qwen4exp', draftLayers: 0 }
    })

    expect(plan.arguments).toContain('per_layer_token_embd=CPU')
    expect(plan.arguments).not.toContain('draft-mtp')
  })

  it.each([
    { free: 15_000, layers: 1, wide: true, draft: true },
    { free: 12_000, layers: 1, wide: false, draft: true },
    { free: 10_100, layers: 1, wide: true, draft: false },
    { free: 9_000, layers: 1, wide: false, draft: false },
    { free: 15_000, layers: 0, wide: true, draft: false }
  ])('keeps Ornith on the GPU with its projector while fitting the available draft head and prefill workspace ($free MiB, $layers draft layers)',
    async ({ free, layers, wide, draft }) => {
      const args = getLlamaCPPModelArguments(path.resolve('local-quant.gguf'))
      vi.spyOn(RuntimeHelper, 'runBinary').mockImplementation(async (_, flags) => {
        if (!flags.includes('--fit-print')) {
          return '-c 262144 -ngl -1'
        }

        const compute = flags.includes('--ubatch-size') ? 2_000 : 500
        const self = device.model + device.context + compute
        return estimate([{ ...device, name: 'CUDA0', free, compute, self }, host])
      })

      const plan = await resolveLlamaCPPContextPlan(server, args, undefined, undefined, {
        gguf: { name: 'Ornith-1.5-9B', architecture: 'qwen35', draftLayers: layers },
        requireGPU: true, projectorSizeBytes: 512 * 1_024 ** 2
      })

      expect(plan.executionMode).toBe(LlamaCPPExecutionMode.GPU)
      expect(plan.contextTokens).toBe(262_144)
      expect(plan.projectorOnGPU).toBe(true)
      expect(plan.prefillBatchTokens).toBe(wide ? 2_048 : undefined)
      expect(plan.arguments.includes('draft-mtp')).toBe(draft)
      expect(plan.arguments).not.toContain('--moe-cache-mib')
    })

  it('moves the projector to RAM when that keeps language decoding fully on the GPU', async () => {
    const run = vi.spyOn(RuntimeHelper, 'runBinary')
      .mockResolvedValueOnce(estimate([device, host]))
      .mockResolvedValueOnce('-c 131072 -ngl 30')
      .mockResolvedValueOnce(estimate([{ ...device, model: 3_000 }, host]))
      .mockResolvedValueOnce(estimate([device, host]))
      .mockResolvedValueOnce('-c 262144 -ngl -1')
      .mockResolvedValueOnce(estimate([device, host]))
    const plan = await resolveLlamaCPPContextPlan(server, modelArguments, undefined, undefined, {
      requireGPU: true, projectorSizeBytes: 600 * 1_024 ** 2
    })

    expect(plan).toMatchObject({
      contextTokens: 262_144, executionMode: LlamaCPPExecutionMode.GPU,
      projectorOnGPU: false, hostBudgetMiB: 14_043
    })
    expect(run.mock.calls[1]?.[1]).toContain('2751')
    expect(run.mock.calls[4]?.[1]).toContain('1639')
  })

  it('keeps full context without vision before trying a shorter window with vision', async () => {
    const minimums: number[] = []

    vi.spyOn(RuntimeHelper, 'runBinary').mockImplementation(async (_, flags) => {
      if (flags.includes('--fit-print')) {
        const self = flags.includes('131072') ? 14_500 : host.self

        return estimate([{ ...host, self }])
      }
      const minimum = Number(flags[flags.indexOf('--fit-ctx') + 1])

      minimums.push(minimum)
      return `-c ${minimum} -ngl 0`
    })

    const plan = await resolveLlamaCPPContextPlan(server, modelArguments, undefined, undefined, {
      projectorSizeBytes: 600 * 1_024 ** 2
    })

    expect(plan.contextTokens).toBe(131_072)
    expect(plan.projectorOnGPU).toBeUndefined()
    expect(minimums).toEqual([131_072, 131_072])
  })

  it('accounts for occupied RAM when the native CPU fitter uses total host memory', async () => {
    vi.spyOn(SystemHelper, 'getTotalRAM').mockReturnValue(16)
    vi.spyOn(SystemHelper, 'getFreeRAMInBytes').mockReturnValue(8 * 1_024 ** 3)
    const run = vi.spyOn(RuntimeHelper, 'runBinary')
      .mockResolvedValueOnce(estimate([{ ...host, self: 12_000 }]))
      .mockResolvedValueOnce('-c 131072 -ngl 0')
      .mockResolvedValueOnce(estimate([{ ...host, self: 4_000 }]))
    const plan = await resolveLlamaCPPContextPlan(server, modelArguments)

    expect(plan.contextTokens).toBe(131_072)
    expect(plan.executionMode).toBe(LlamaCPPExecutionMode.CPUOnly)
    expect(plan.hostBudgetMiB).toBe(5_325)
    expect(run.mock.calls[1]![1]).toContain('11059')
  })

  it('checks GPU and host allocations together on Apple unified memory', async () => {
    vi.spyOn(SystemHelper, 'isMacOS').mockReturnValue(true)
    vi.spyOn(SystemHelper, 'getInformation').mockReturnValue({ cpuArchitecture: CPUArchitectures.ARM64 } as ReturnType<typeof SystemHelper.getInformation>)
    vi.spyOn(SystemHelper, 'getTotalRAM').mockReturnValue(48)
    vi.spyOn(SystemHelper, 'getFreeRAMInBytes').mockReturnValue(12 * 1_024 ** 3)
    const metal = { ...device, total: 38_338, free: 38_337 }
    const run = vi.spyOn(RuntimeHelper, 'runBinary')
      .mockResolvedValueOnce(estimate([metal, host]))
      .mockResolvedValueOnce('-c 131072 -ngl -1')
      .mockResolvedValueOnce(estimate([{ ...metal, self: 4_500 }, host]))
    const plan = await resolveLlamaCPPContextPlan(server, modelArguments)

    expect(plan.hostBudgetMiB).toBe(6_144)
    expect(plan.estimatedMiB).toBe(5_500)
    expect(run.mock.calls[1]![1]).toContain('33193')
  })

  it('reduces context when device fitting spills more weights into RAM than the host can hold', async () => {
    const run = vi.spyOn(RuntimeHelper, 'runBinary')
      .mockResolvedValueOnce(estimate([device, host]))
      .mockResolvedValueOnce('-c 262144 -ngl 12')
      .mockResolvedValueOnce(estimate([device, { ...host, self: 16_000 }]))
      .mockResolvedValueOnce('-c 131072 -ngl 24')
      .mockResolvedValueOnce(estimate([device, { ...host, self: 2_000 }]))
    const plan = await resolveLlamaCPPContextPlan(server, modelArguments)

    expect(plan.contextTokens).toBe(131_072)
    expect(run.mock.calls[3]![1]).toContain('--ctx-size')
    expect(run.mock.calls[3]![1]).toContain('131072')
  })

  it('fits a shorter window when the preferred context exceeds shared memory on Apple silicon', async () => {
    vi.spyOn(SystemHelper, 'isMacOS').mockReturnValue(true)
    vi.spyOn(SystemHelper, 'getInformation').mockReturnValue({
      cpuArchitecture: CPUArchitectures.ARM64
    } as ReturnType<typeof SystemHelper.getInformation>)
    vi.spyOn(SystemHelper, 'getTotalRAM').mockReturnValue(16)
    vi.spyOn(SystemHelper, 'getFreeRAMInBytes').mockReturnValue(10 * 1_024 ** 3)
    const metal = { ...device, name: 'Metal', self: 7_500 }
    const minimums: number[] = []

    vi.spyOn(RuntimeHelper, 'runBinary').mockImplementation(async (_, flags) => {
      if (flags.includes('--fit-print')) {
        const self = flags.includes('49152') ? 5_800 : metal.self

        return estimate([{ ...metal, self }, host])
      }
      const minimum = Number(flags[flags.indexOf('--fit-ctx') + 1])

      minimums.push(minimum)
      return `-c ${Math.max(minimum, 49_152)} -ngl -1`
    })

    const plan = await resolveLlamaCPPContextPlan(server, modelArguments, undefined, undefined, {
      requireGPU: true
    })

    expect(minimums).toEqual([131_072, 32_768])
    expect(plan.contextTokens).toBe(49_152)
    expect(plan.hostEstimatedMiB).toBeLessThanOrEqual(plan.hostBudgetMiB)
  })

  it('retains the explicit memory reserve even at the smallest automatic context', async () => {
    const run = vi.spyOn(RuntimeHelper, 'runBinary')
      .mockResolvedValueOnce(estimate([device, host]))
      .mockResolvedValueOnce('-c 131072 -ngl 0')
      .mockResolvedValueOnce(estimate([{ ...host, self: 20_000 }]))
      .mockResolvedValueOnce(estimate([device, host]))
      .mockResolvedValueOnce('-c 32768 -ngl 0')
      .mockResolvedValueOnce(estimate([{ ...host, self: 20_000 }]))

    await expect(resolveLlamaCPPContextPlan(server, modelArguments, 4_096))
      .rejects.toThrow('cannot fit')
    expect(run.mock.calls[1]![1]).toContain('4096')
    expect(run.mock.calls[4]![1]).toContain('4096')
  })

  it('refuses automatic allocation when available RAM cannot preserve headroom', async () => {
    vi.spyOn(SystemHelper, 'getFreeRAMInBytes').mockReturnValue(1_024 ** 3)
    const run = vi.spyOn(RuntimeHelper, 'runBinary')

    await expect(resolveLlamaCPPContextPlan(server, modelArguments)).rejects.toThrow('Not enough available RAM')
    expect(run).not.toHaveBeenCalled()
  })

  it('refuses CPU fallback when hardware detection promised GPU execution', async () => {
    const run = vi.spyOn(RuntimeHelper, 'runBinary')
      .mockResolvedValueOnce(estimate([host]))

    await expect(resolveLlamaCPPContextPlan(server, modelArguments, undefined, undefined,
      { requireGPU: true })).rejects.toThrow('cannot use the detected GPU')
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('keeps GPU pressure visible even when host RAM has ample spare capacity', async () => {
    vi.spyOn(RuntimeHelper, 'runBinary')
      .mockResolvedValueOnce(estimate([device, host]))
      .mockResolvedValueOnce('-c 262144 -ngl -1')
      .mockResolvedValueOnce(estimate([{ ...device, self: 10_000 }, host]))

    const plan = await resolveLlamaCPPContextPlan(server, modelArguments)
    const description = describeLlamaCPPContextPlan(plan)

    expect(plan.executionMode).toBe(LlamaCPPExecutionMode.GPU)
    expect(plan.headroomRatio).toBeCloseTo(1 - 10_000 / (12_288 - 1_639))
    expect(description).toContain(
      'RAM (GiB) · 32.0 total · 20.0 available · 5.2 reserved · 14.8 budget · 1.0 estimated'
    )
    expect(description).toContain(
      'GPU0 (GiB) · 16.0 total · 12.0 available · 1.6 reserved · 10.4 budget · 9.8 estimated'
    )
  })

  it('rejects an explicit context that cannot preserve host headroom instead of shrinking it', async () => {
    const run = vi.spyOn(RuntimeHelper, 'runBinary')
      .mockResolvedValueOnce(estimate([device, host]))
      .mockResolvedValueOnce('-c 262144 -ngl 12')
      .mockResolvedValueOnce(estimate([device, { ...host, self: 16_000 }]))

    await expect(resolveLlamaCPPContextPlan(server, modelArguments, undefined, 262_144)).rejects.toThrow('cannot fit')
    expect(run).toHaveBeenCalledTimes(3)
  })

  it('rejects automatic fits below the context needed for agent work', async () => {
    vi.spyOn(RuntimeHelper, 'runBinary').mockImplementation(async (_, flags) => {
      return flags.includes('--fit-print') ? estimate([device, host]) : '-c 16384 -ngl -1'
    })

    await expect(resolveLlamaCPPContextPlan(server, modelArguments))
      .rejects.toThrow('required 32,768-token context')
  })

  it('allows a smaller explicit owner capacity while retaining the memory checks', async () => {
    vi.spyOn(RuntimeHelper, 'runBinary')
      .mockResolvedValueOnce(estimate([device, host]))
      .mockResolvedValueOnce('-c 65536 -ngl -1')
      .mockResolvedValueOnce(estimate([device, host]))

    const plan = await resolveLlamaCPPContextPlan(server, modelArguments, undefined, 65_536)
    expect(plan.contextTokens).toBe(65_536)
    expect(plan.devices[0]!.estimatedMiB).toBeLessThan(plan.devices[0]!.budgetMiB)
  })
})
