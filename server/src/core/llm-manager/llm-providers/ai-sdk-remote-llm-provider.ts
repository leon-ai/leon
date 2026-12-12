import { ConversationHistoryHelper } from '@/helpers/conversation-history-helper'
import type { GeneratedFile } from '@/core/llm-manager/media-generation/media-generation-types'
import {
  getActiveConversationSessionId,
  recordTurnInference
} from '@/core/session-manager/session-context'
import type { AxiosResponse } from 'axios'
import type {
  JSONObject,
  JSONSchema7,
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4FunctionTool,
  LanguageModelV4Prompt,
  LanguageModelV4ToolChoice,
  SharedV4ProviderOptions
} from '@ai-sdk/provider'
import { createOpenAI } from '@ai-sdk/openai'
import { createOpenResponses } from '@ai-sdk/open-responses'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { createAnthropic } from '@ai-sdk/anthropic'
import { createMiniMax } from '@ai-sdk/minimax'
import { createZai } from '@ai-sdk/zai'
import { createDeepSeek } from '@ai-sdk/deepseek'
import { createMoonshotAI } from '@ai-sdk/moonshotai'
import { createCerebras } from '@ai-sdk/cerebras'
import { createGroq } from '@ai-sdk/groq'
import { OpenAIHostedVideos } from './openai-hosted-videos'
import { OpenAIResponsesTransport } from './openai-responses-transport'
import { ProviderPromptCache } from './prompt-cache'
import { CHATGPT_CODEX_BASE_URL } from '../llm-accounts/chatgpt-account-config'
import { createOpenRouter } from '@openrouter/ai-sdk-provider'

import { CONFIG_MANAGER } from '@/config'
import {
  createInferenceMetadata,
  InferenceAuthMode,
  InferenceCredentialSource
} from '@/core/llm-manager/inference-metadata'
import type { LLMProviderAccountConfig } from '@/core/llm-manager/llm-provider-account-configs'
import type {
  CompletionParams,
  LLMReasoningEffort,
  LLMReasoningMode,
  AgentToolTranscriptMessage,
  OpenAITool,
  OpenAIToolCall,
  OpenAIToolChoice,
  ProviderReasoningItem,
  ProviderMessageMetadata,
  PromptOrChatHistory,
  ProviderCompactionContext
} from '@/core/llm-manager/types'
import { LLMDuties, LLMProviders, ProviderConnectionErrorCode } from '@/core/llm-manager/types'
import {
  canDisableLLMModelReasoning,
  DeferredToolLoading,
  getLLMModelCatalogEntry,
  type LLMModelReasoning
} from '@/core/llm-manager/llm-model-catalog'
import { mergeStreamingChunk } from '@/core/llm-manager/streaming-chunk'
import { LogHelper } from '@/helpers/log-helper'
import type { CompletionAccounting } from '@/core/llm-manager/llm-usage/usage-accounting'
import { readProviderUsage, recordInferenceUsage } from '@/core/llm-manager/llm-usage/usage-context'
import {
  replayCompactionWindows,
  restoreCompactionSources
} from '@/core/llm-manager/provider-compaction'
import {
  CHARS_PER_TOKEN,
  AGENT_MODEL_IMAGE_ESTIMATED_TOKENS
} from '@/core/llm-manager/llm-duties/react-llm-duty/agent-constants'
import { resolveOpenAINativeCompactionTriggerTokens } from '@/core/llm-manager/model-context-windows'

type AISDKFlavor =
  | 'openai-responses'
  | 'open-responses'
  | 'openrouter'
  | 'openai-compatible'
  | 'anthropic'
  | 'minimax'
  | 'zai'
  | 'deepseek'
  | 'moonshotai'
  | 'cerebras'
  | 'groq'

interface AISDKProviderOptionsContext {
  completionParams: CompletionParams
  reasoningMode: LLMReasoningMode | null
}

interface AISDKRemoteProviderConfig {
  credentials?: Record<string, unknown> | undefined
  name: string
  providerName: string
  apiKeyEnv: string
  model: string
  baseURL: string
  messagesBaseURL?: string
  flavor: AISDKFlavor
  requiresApiKey?: boolean
  sendApiKeyAsBearer?: boolean
  supportsToolResultFiles?: boolean
  supportsStructuredOutputs?: boolean
  headers?: (apiKey: string) => Record<string, string>
  transformRequestBody?: (args: Record<string, unknown>) => Record<string, unknown>
  prepareRequestBody?: (
    args: Record<string, unknown>,
    signal?: AbortSignal
  ) => Promise<Record<string, unknown>>
  buildProviderOptions?: (
    context: AISDKProviderOptionsContext
  ) => Record<string, unknown>
  shouldOmitTemperature?: (completionParams: CompletionParams) => boolean
  readPromptProcessingMs?: (body: unknown) => number | undefined
}

interface CallState {
  files: GeneratedFile[]
  hostedToolIds: Set<string>
  accounting?: CompletionAccounting
  text: string
  reasoning: string
  reasoningBoundaryPending?: boolean
  reasoningItems: Map<string, ProviderReasoningItem>
  toolCallsById: Record<
    string,
    {
      id: string
      functionName: string
      arguments: string
      openAINamespace?: string
    }
  >
  toolCallOrder: string[]
  usedInputTokens: number | undefined
  usedOutputTokens: number | undefined
  finishReason?: string
  compactionOutput?: Record<string, unknown>[]
  messageParts: ProviderMessageMetadata['parts']
}


const STRUCTURED_OUTPUT_JSON_INSTRUCTION =
  'Return only valid JSON matching the requested schema.'

/**
 * Preserves the intent of legacy minimal settings on models that start at low.
 */
function resolveMinimalReasoningEffort(
  requested: LLMReasoningEffort | undefined,
  supported: readonly LLMModelReasoning[] | undefined
): LLMReasoningEffort | undefined {
  if (requested === 'minimal' && supported?.includes('low') &&
      !supported.includes('minimal')) {
    return 'low'
  }

  return requested
}

export default class AISDKRemoteLLMProvider {
  protected readonly name: string
  protected readonly apiKey: string | undefined
  protected readonly model: string

  private readonly config: AISDKRemoteProviderConfig
  private languageModel: LanguageModelV4
  private responsesModel: LanguageModelV4 | undefined
  private hostedVideos: OpenAIHostedVideos | undefined
  private openAITransport: OpenAIResponsesTransport | undefined
  private readonly promptCache = new ProviderPromptCache()

  constructor(
    config: AISDKRemoteProviderConfig
  ) {
    this.config = config
    this.name = config.name
    const apiKey = config.credentials
      ? config.credentials['api_key'] || config.credentials['access_token']
      : CONFIG_MANAGER.getProviderAPIKey(config.providerName)
    this.apiKey = typeof apiKey === 'string' ? apiKey : undefined
    this.model = config.model

    LogHelper.title(this.name)
    LogHelper.success('New instance')

    this.checkAPIKey()
    this.languageModel = this.createLanguageModel()
  }

  /**
   * Resolve the connection URL before a provider applies its endpoint format.
   */
  public static resolveBaseURL(
    provider: Pick<LLMProviderAccountConfig, 'value' | 'baseURL'>,
    credentials?: Record<string, unknown>
  ): string {
    if (credentials) {
      // Browser-linked accounts use official endpoints. Imported keys stay with
      // their fellow endpoint and never inherit a previous profile's proxy.
      if (credentials['auth_kind'] === 'chatgpt') {
        return CHATGPT_CODEX_BASE_URL
      }
      if (credentials['auth_kind'] === LLMProviders.OpenRouter) {
        return provider.baseURL
      }

      return String(credentials['base_url'] || provider.baseURL)
    }

    return CONFIG_MANAGER.getProviderBaseURL(provider.value) || provider.baseURL
  }

  /**
   * Identifies the subscription endpoint whose model budgets differ from the API.
   */
  public get usesChatGPTSubscription(): boolean {
    return this.config.flavor === 'openai-responses' &&
      this.config.credentials?.['auth_kind'] === 'chatgpt'
  }

  public get modelName(): string {
    return this.model
  }

  /**
   * Identifies the selected transport even when a request fails before streaming.
   */
  public get transport(): 'http' | 'websocket' {
    return this.config.flavor === 'openai-responses'
      ? this.openAITransport?.transport ?? 'websocket'
      : 'http'
  }

  /**
   * Binds opaque context to a model and credential without persisting secrets.
   */
  public get compactionBinding(): string {
    return createInferenceMetadata({
      provider: this.config.providerName,
      model: this.model,
      endpoint: null,
      authMode: InferenceAuthMode.APIKey,
      credentialSource: InferenceCredentialSource.AccountBinding,
      connectionId: JSON.stringify([
        this.config.providerName,
        this.model,
        this.config.baseURL,
        this.config.credentials?.['account_id'] || this.apiKey,
        ...(this.config.credentials?.['auth_kind'] === 'chatgpt'
          ? [
              this.config.credentials['auth_flow'],
              this.config.credentials['chatgpt_account_id']
            ]
          : [])
      ])
    }).connectionRef!
  }

  /**
   * Selects replay windows already verified for this connection.
   */
  private getCompactionContexts(
    transcript: AgentToolTranscriptMessage[]
  ): ProviderCompactionContext[] {
    return transcript.flatMap((message) =>
      message.role === 'assistant' &&
      message.compactionContext?.binding === this.compactionBinding
        ? [message.compactionContext]
        : []
    )
  }

  public dispose(): void {
    this.hostedVideos?.close()
    this.hostedVideos = undefined
    this.openAITransport?.close()
  }

  protected setBaseURL(baseURL: string): void {
    if (this.config.baseURL === baseURL) {
      return
    }

    this.config.baseURL = baseURL
    this.dispose()
    this.openAITransport = undefined
    this.responsesModel = undefined
    this.languageModel = this.createLanguageModel()
  }

  private checkAPIKey(): void {
    if (this.config.requiresApiKey === false) {
      return
    }

    if (!this.apiKey || this.apiKey === '') {
      LogHelper.title(this.name)

      const errorMessage = `${this.name} API key is not defined. Please define it in the .env file`
      LogHelper.error(errorMessage)
      throw new Error(errorMessage)
    }
  }

  private createLanguageModel(
    flavor = this.config.flavor,
    contexts: ProviderCompactionContext[] = [],
    onStreamEvent?: CompletionParams['onStreamEvent'],
    toolCalls: OpenAIToolCall[] = [],
    cacheContext?: { scope: string, phase?: string | undefined, serviceTier?: string | undefined },
    responseTransport?: CompletionParams['responseTransport'],
    toolReferences?: ReadonlyMap<string, OpenAITool[]>
  ): LanguageModelV4 {
    const apiKey = this.apiKey || ''
    const headers = this.config.headers?.(apiKey)
    const openRouterMessages = flavor === 'anthropic' && this.config.flavor === 'openrouter'
    const originalCalls = new Map<string, OpenAIToolCall>()

    for (const call of toolCalls) {
      try {
        JSON.parse(call.function.arguments)
        originalCalls.set(call.id, call)
      } catch {
        // Invalid arguments keep the SDK's structured recovery representation.
      }
    }
    const fetch: typeof globalThis.fetch = async (input, init) => {
      let response: Response

      if (this.config.prepareRequestBody && typeof init?.body === 'string') {
        const body = await this.config.prepareRequestBody(
          JSON.parse(init.body) as Record<string, unknown>,
          init.signal ?? undefined
        )
        init = { ...init, body: JSON.stringify(body) }
      }

      if (this.config.flavor === 'openai-responses') {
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

        return this.getOpenAITransport().fetch(
          input, init, onStreamEvent, responseTransport, cacheContext?.phase
        )
      } else {
        init?.signal?.throwIfAborted()
        if ((onStreamEvent || toolReferences || openRouterMessages) && typeof init?.body === 'string') {
          const body = JSON.parse(init.body) as Record<string, unknown>
          if (toolReferences) {
            this.addToolReferences(body, toolReferences)
          }
          if (openRouterMessages) {
            const sessionId = getActiveConversationSessionId()
            if (sessionId) {
              body['session_id'] = sessionId
            }
            if (cacheContext?.serviceTier === 'priority') {
              body['provider'] = { sort: 'throughput' }
            }
          }
          if (toolReferences || openRouterMessages) {
            init = { ...init, body: JSON.stringify(body) }
          }
          this.observePromptCache(body, onStreamEvent, cacheContext)
        }
        this.recordInference(input instanceof Request ? input.url : String(input))
        onStreamEvent?.({ type: 'request-dispatched', transport: this.transport })

        response = await globalThis.fetch(input, init)
      }

      onStreamEvent?.({
        type: 'response-headers',
        transport: this.transport,
        ...((response.headers.get('x-request-id') || response.headers.get('request-id'))
          ? { requestId: (response.headers.get('x-request-id') || response.headers.get('request-id'))! }
          : {})
      })

      if (!onStreamEvent || !response.body || !response.ok) {
        return response
      }

      // Observe bytes before SDK parsing discards SSE comments and heartbeats.
      // The observer belongs to this request, never to the shared provider.
      const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform: (chunk, controller): void => {
          if (chunk.byteLength > 0 && !init?.signal?.aborted) {
            onStreamEvent({
              type: 'transport-activity',
              transport: this.transport
            })
          }

          controller.enqueue(chunk)
        }
      }))

      return new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers
      })
    }

    if (this.config.flavor === 'openai-responses') {
      const provider = createOpenAI({
        apiKey,
        baseURL: this.config.baseURL,
        fetch,
        ...(headers && Object.keys(headers).length > 0 ? { headers } : {})
      })

      return provider.responses(this.model)
    }

    if (flavor === 'open-responses') {
      const provider = createOpenResponses({
        name: this.config.providerName,
        url: `${this.config.baseURL.replace(/\/+$/, '')}/responses`,
        apiKey,
        fetch,
        ...(headers ? { headers } : {})
      })

      return provider(this.model)
    }

    if (this.config.flavor === 'openai-compatible') {
      const provider = createOpenAICompatible({
        fetch,
        name: this.config.providerName,
        baseURL: this.config.baseURL,
        includeUsage: true,
        ...(this.config.supportsStructuredOutputs === undefined
          ? {}
          : { supportsStructuredOutputs: this.config.supportsStructuredOutputs }),
        ...(this.config.transformRequestBody
          ? { transformRequestBody: this.config.transformRequestBody }
          : {}),
        ...(
          this.config.sendApiKeyAsBearer === false || !apiKey
            ? {}
            : { apiKey }
        ),
        ...(headers && Object.keys(headers).length > 0 ? { headers } : {})
      })

      return provider(this.model)
    }

    if (flavor === 'openrouter') {
      const provider = createOpenRouter({
        fetch,
        apiKey,
        baseURL: this.config.baseURL,
        compatibility: 'strict',
        ...(headers && Object.keys(headers).length > 0 ? { headers } : {})
      })

      return provider.chat(this.model, {
        usage: {
          include: true
        }
      })
    }

    if (flavor === 'anthropic' || flavor === 'minimax') {
      const createProvider = flavor === 'minimax'
        ? createMiniMax
        : createAnthropic
      const useMessagesRoute = flavor !== this.config.flavor
      const provider = createProvider({
        fetch,
        ...(openRouterMessages ? { authToken: apiKey } : { apiKey }),
        baseURL: (useMessagesRoute ? this.config.messagesBaseURL : undefined) ?? this.config.baseURL,
        ...(headers && Object.keys(headers).length > 0 ? { headers } : {})
      })

      return provider(this.model)
    }

    if (this.config.flavor === 'zai') {
      const provider = createZai({
        fetch,
        apiKey,
        baseURL: this.config.baseURL,
        ...(headers && Object.keys(headers).length > 0 ? { headers } : {})
      })

      return provider(this.model)
    }

    if (this.config.flavor === 'deepseek') {
      const provider = createDeepSeek({
        fetch,
        apiKey,
        baseURL: this.config.baseURL,
        ...(headers ? { headers } : {})
      })

      return provider(this.model)
    }

    if (this.config.flavor === 'moonshotai') {
      const provider = createMoonshotAI({
        fetch,
        apiKey,
        baseURL: this.config.baseURL,
        ...(headers && Object.keys(headers).length > 0 ? { headers } : {})
      })

      return provider(this.model)
    }

    if (this.config.flavor === 'cerebras') {
      const provider = createCerebras({
        fetch,
        apiKey,
        baseURL: this.config.baseURL,
        ...(headers && Object.keys(headers).length > 0 ? { headers } : {})
      })

      return provider(this.model)
    }

    if (this.config.flavor === 'groq') {
      const provider = createGroq({
        fetch,
        apiKey,
        baseURL: this.config.baseURL,
        ...(headers && Object.keys(headers).length > 0 ? { headers } : {})
      })

      return provider(this.model)
    }

    throw new Error(`Unsupported AI SDK flavor: ${this.config.flavor}`)
  }
  private getLanguageModel(
    completionParams: CompletionParams,
    prompt: PromptOrChatHistory,
    onStreamEvent?: CompletionParams['onStreamEvent']
  ): LanguageModelV4 {
    let flavor = this.config.flavor
    const toolLoading = this.getToolLoadingMode(completionParams)

    // The dedicated DeepSeek SDK only exposes Chat Completions and downgrades
    // JSON schemas there. Responses retains Leon's schema-constrained calls.
    if (this.config.flavor === 'deepseek' && completionParams.data) {
      flavor = 'open-responses'
    }

    if (toolLoading === DeferredToolLoading.ToolReferences && this.config.messagesBaseURL) {
      flavor = 'anthropic'
    }

    // Groq Responses supports streaming and tool calls, but has no seed or
    // hidden-reasoning format. Keep its native SDK for those explicit controls.
    if (
      this.config.flavor === 'groq' && completionParams.seed === undefined &&
      completionParams.disableThinking !== true &&
      completionParams.reasoningMode !== 'off' &&
      completionParams.reasoningEffort !== 'none'
    ) {
      flavor = 'open-responses'
    }

    const contexts = Array.isArray(prompt) && this.config.flavor === 'openai-responses'
      ? this.getCompactionContexts(prompt)
      : []

    const toolCalls = Array.isArray(prompt) && this.config.flavor === 'openai-responses'
      ? prompt.flatMap((message) => message.role === 'assistant' ? message.toolCalls || [] : [])
      : []

    if (contexts.length > 0 || toolCalls.length > 0 || onStreamEvent || completionParams.responseTransport ||
      toolLoading === DeferredToolLoading.ToolReferences) {
      return this.createLanguageModel(
        flavor, contexts, onStreamEvent, toolCalls,
        {
          scope: completionParams.usagePurpose ?? completionParams.dutyType,
          phase: completionParams.usagePurpose ?? completionParams.promptCachePhase,
          serviceTier: completionParams.serviceTier
        },
        completionParams.responseTransport,
        toolLoading === DeferredToolLoading.ToolReferences
          ? this.getDeferredToolDefinitions(prompt, completionParams.tools) : undefined
      )
    }

    if (flavor === 'open-responses') {
      this.responsesModel ??= this.createLanguageModel(flavor)
      return this.responsesModel
    }

    return this.languageModel
  }

  /**
   * Lazily creates the shared transport for this provider binding.
   */
  private getOpenAITransport(): OpenAIResponsesTransport {
    this.openAITransport ??= new OpenAIResponsesTransport(
      this.config.baseURL,
      this.config.credentials?.['auth_kind'] === 'chatgpt'
        ? String(this.config.credentials['account_id'] || '')
        : undefined,
      (endpoint) => {
        this.recordInference(endpoint)
      }
    )

    return this.openAITransport
  }

  /**
   * Attributes dispatched requests to this provider instance's resolved binding.
   */
  protected recordInference(
    endpoint: string,
    apiKey: string | undefined = this.apiKey
  ): void {
    const credentials = this.config.credentials
    const authMode = this.usesChatGPTSubscription
      ? InferenceAuthMode.ChatGPTOAuth
      : apiKey
        ? InferenceAuthMode.APIKey
        : InferenceAuthMode.None

    recordTurnInference(createInferenceMetadata({
      provider: this.config.providerName,
      model: this.modelName,
      authMode,
      privateValues: apiKey ? [apiKey] : [],
      credentialSource: credentials
        ? InferenceCredentialSource.AccountBinding
        : authMode === InferenceAuthMode.APIKey
          ? InferenceCredentialSource.ProfileAPIKey
          : InferenceCredentialSource.None,
      ...(credentials?.['account_id']
        ? { connectionId: String(credentials['account_id']) }
        : {}),
      endpoint
    }))
  }

  /**
   * Compares dispatched prompts without changing the provider's cache identity.
   */
  protected observePromptCache(
    body: Record<string, unknown>,
    onStreamEvent?: CompletionParams['onStreamEvent'],
    context?: { scope: string, phase?: string | undefined }
  ): void {
    if (onStreamEvent) {
      const { observation } = this.promptCache.prepare(body, this.compactionBinding, {
        observeOnly: true, ...context
      })
      if (observation) {
        onStreamEvent({ type: 'prompt-cache', promptCache: observation })
      }
    }
  }

  /**
   * Reports prefill only when the inference engine supplies an explicit timing.
   */
  protected observePromptProcessing(
    body: unknown,
    onStreamEvent?: CompletionParams['onStreamEvent']
  ): void {
    const promptProcessingMs = this.config.readPromptProcessingMs?.(body)
    if (promptProcessingMs !== undefined) {
      onStreamEvent?.({ type: 'prompt-processing-timing', promptProcessingMs })
    }
  }

  private toTextPrompt(
    prompt: PromptOrChatHistory,
    completionParams: CompletionParams,
    requiresStructuredOutputInstruction: boolean,
    deferredTools?: ReadonlyMap<string, OpenAITool[]>,
    toolLoading?: DeferredToolLoading
  ): LanguageModelV4Prompt {
    const normalizedSystemPrompt = [
      String(completionParams.systemPrompt ?? '').trim(),
      requiresStructuredOutputInstruction
        ? STRUCTURED_OUTPUT_JSON_INSTRUCTION
        : ''
    ]
      .filter(Boolean)
      .join('\n\n')
    const messages: LanguageModelV4Prompt = []

    if (normalizedSystemPrompt) {
      messages.push({
        role: 'system',
        content: normalizedSystemPrompt,
        ...(completionParams.promptCacheKey && this.config.flavor === 'openrouter'
          ? { providerOptions: { openrouter: { cacheControl: { type: 'ephemeral' } } } }
          : {})
      })
    }

    if (this.isAgentToolTranscript(prompt)) {
      messages.push(...this.toAgentToolMessages(prompt, deferredTools, toolLoading))
      return messages
    }

    if (completionParams.history) {
      for (const message of completionParams.history) {
        messages.push({
          role: message.who === 'leon' ? 'assistant' : 'user',
          content: [
            {
              type: 'text',
              text: ConversationHistoryHelper.getModelMessage(message)
            }
          ]
        })
      }
    }

    const promptText =
      typeof prompt === 'string' ? prompt : JSON.stringify(prompt)
    const lastMessage = messages[messages.length - 1]
    let lastMessageText = ''
    if (
      lastMessage &&
      (lastMessage.role === 'user' || lastMessage.role === 'assistant')
    ) {
      const firstContentPart = lastMessage.content[0]
      if (firstContentPart?.type === 'text') {
        lastMessageText = firstContentPart.text
      }
    }

    if (!lastMessage || lastMessageText !== promptText) {
      messages.push({
        role: 'user',
        content: [
          {
            type: 'text',
            text: promptText
          }
        ]
      })
    }

    return messages
  }

  protected isAgentToolTranscript(
    prompt: PromptOrChatHistory
  ): prompt is AgentToolTranscriptMessage[] {
    return (
      Array.isArray(prompt) &&
      prompt.length > 0 &&
      prompt.every((message) => {
        if (!message || typeof message !== 'object' || !('role' in message)) {
          return false
        }

        const candidate = message as Record<string, unknown>
        return (
          (candidate['role'] === 'user' ||
            candidate['role'] === 'assistant' ||
            candidate['role'] === 'tool') &&
          typeof candidate['content'] === 'string'
        )
      })
    )
  }

  /**
   * Reports media accepted by the selected provider and model.
   */
  public get inputMediaTypes(): readonly string[] | undefined {
    const types = getLLMModelCatalogEntry(
      this.config.providerName as LLMProviders, this.model
    )?.inputMediaTypes

    // The Codex connection accepts direct media inputs but does not advertise
    // the Responses API video tool.
    return this.usesChatGPTSubscription
      ? types?.filter((type) => !type.startsWith('video/'))
      : types ?? undefined
  }

  /**
   * Converts Leon's canonical transcript into the AI SDK provider protocol.
   * Keeping this conversion at the provider boundary lets the agent loop retain
   * exact tool-call IDs without coupling orchestration to one API flavor.
   */
  private toAgentToolMessages(
    transcript: AgentToolTranscriptMessage[],
    deferredTools?: ReadonlyMap<string, OpenAITool[]>,
    toolLoading?: DeferredToolLoading
  ): LanguageModelV4Prompt {
    const messages: LanguageModelV4Prompt = []
    const pendingInlineTools: OpenAITool[] = []
    transcript = restoreCompactionSources(transcript, this.compactionBinding)
    const supported = this.inputMediaTypes
    // A session can change models. Keep extracted text and source references,
    // but never replay unsupported binary inputs or claim they were observed.
    transcript = transcript.map((message) => {
      if (message.role === 'assistant' || !message.files?.length) {
        return message
      }
      const files = message.files.filter((file) =>
        supported?.includes(file.mediaType) &&
        (!file.ownerVideoId || this.config.flavor === 'openai-responses')
      )
      if (files.length === message.files.length) {
        return message
      }
      return { ...message, files, content: `${message.content}\n[Some media inputs were not sent: native support is unavailable or unverified for this model. Use the attached source paths with local document extraction/OCR, transcription or FFmpeg tools. OCR/transcription cannot describe non-text visual content.]` }
    })

    for (let index = 0; index < transcript.length; index += 1) {
      const message = transcript[index]!

      if (message.role === 'user') {
        if (!message.content && message.localToolDefinitions && !message.files?.length) {
          continue
        }
        messages.push({
          role: 'user',
          content: [
            { type: 'text', text: message.content },
            ...(message.files || []).map((file) => ({
              type: 'file' as const,
              data: file.ownerVideoId
                ? { type: 'reference' as const, reference: { leon: file.ownerVideoId } }
                : { type: 'data' as const, data: file.dataBase64 },
              mediaType: file.mediaType,
              ...(file.filename ? { filename: file.filename } : {}),
              ...this.getVisualFileProviderOptions(file.visualDetail)
            }))
          ]
        })
        continue
      }

      if (message.role === 'tool') {
        const toolResults: Extract<
          LanguageModelV4Prompt[number],
          { role: 'tool' }
        >['content'] = []
        const visualEvidence: Extract<
          LanguageModelV4Prompt[number],
          { role: 'user' }
        >['content'] = []
        const additions: OpenAITool[] = []

        // Keep every result from a parallel tool-call batch contiguous. Some
        // provider protocols reject a user message before all results arrive.
        while (index < transcript.length) {
          const toolMessage = transcript[index]!
          if (toolMessage.role !== 'tool') {
            index -= 1
            break
          }

          const addedTools = deferredTools?.get(toolMessage.toolCallId)
          if (addedTools) {
            additions.push(...addedTools)
          }
          toolResults.push({
            type: 'tool-result',
            toolCallId: toolMessage.toolCallId,
            toolName: toolMessage.toolName,
            output: this.config.supportsToolResultFiles && toolMessage.files?.length
              ? {
                  type: 'content',
                  value: [
                    { type: 'text', text: toolMessage.content },
                    ...toolMessage.files.map((file) => ({
                      type: 'file' as const,
                      data: { type: 'data' as const, data: file.dataBase64 },
                      mediaType: file.mediaType,
                      ...(file.filename ? { filename: file.filename } : {}),
                      ...this.getVisualFileProviderOptions(file.visualDetail)
                    }))
                  ]
                }
              : { type: 'text', value: toolMessage.content }
          })

          if (toolMessage.files?.length && !this.config.supportsToolResultFiles) {
            visualEvidence.push({
              type: 'text',
              text: `Visual evidence returned by ${toolMessage.toolName}.`
            })
            visualEvidence.push(
              ...toolMessage.files.map((file) => ({
                type: 'file' as const,
                data: {
                  type: 'data' as const,
                  data: file.dataBase64
                },
                mediaType: file.mediaType,
                ...(file.filename ? { filename: file.filename } : {}),
                ...this.getVisualFileProviderOptions(file.visualDetail)
              }))
            )
          }

          index += 1
        }

        messages.push({
          role: 'tool',
          content: toolResults
        })
        if (toolLoading === DeferredToolLoading.InlineTools) {
          pendingInlineTools.push(...additions)
        } else if (additions.length > 0) {
          messages.push({
            role: 'system',
            content: '',
            providerOptions: { openai: {
              additionalTools: additions.map(({ type, function: tool }) => ({
                type,
                ...tool,
                parameters: tool.parameters as JSONObject,
                strict: false
              }))
            } }
          })
        }
        if (visualEvidence.length > 0) {
          // User-role image parts are the common multimodal input surface.
          // Tool-result image parts are not preserved by every compatible API.
          messages.push({ role: 'user', content: visualEvidence })
        }
        continue
      }

      this.appendInlineTools(messages, pendingInlineTools)

      const content: Extract<
        LanguageModelV4Prompt[number],
        { role: 'assistant' }
      >['content'] = []
      if (message.compactionContext) {
        const item = message.compactionContext.output.find(
          (output) => output['type'] === 'compaction'
        )!

        content.push({
          type: 'custom',
          kind: 'openai.compaction',
          providerOptions: {
            openai: {
              itemId: String(item['id']),
              encryptedContent: String(item['encrypted_content'])
            }
          }
        })
        messages.push({ role: 'assistant', content })
        continue
      }
      const reasoningItems = (message.reasoningItems || []).filter(
        (item) => item.provider === this.config.providerName &&
          // Old subscription reasoning has no route binding. Preserve source
          // messages, but don't replay opaque state from token-sharing grants.
          (item.binding
            ? item.binding === this.compactionBinding
            : this.config.credentials?.['auth_kind'] !== 'chatgpt')
      )
      for (const item of reasoningItems) {
        content.push({
          type: 'reasoning',
          text: item.text,
          ...(item.providerOptions
            ? { providerOptions: item.providerOptions }
            : item.provider === LLMProviders.OpenAI
              ? { providerOptions: { openai: {
                  itemId: item.id,
                  ...(item.encryptedContent
                    ? { reasoningEncryptedContent: item.encryptedContent }
                    : {})
                } } }
              : {})
        })
      }
      // Plain-text reasoning must be replayed with tool results on compatible
      // APIs, including older checkpoints without provider-owned items.
      if (
        reasoningItems.length === 0 && message.reasoning &&
        (this.config.flavor === 'openai-compatible' ||
          this.config.flavor === 'open-responses' ||
          this.config.flavor === 'zai' ||
          this.config.flavor === 'deepseek' ||
          this.config.flavor === 'moonshotai')
      ) {
        content.push({ type: 'reasoning', text: message.reasoning })
      }
      if (message.content.trim()) {
        const metadata = message.providerMessage
        const parts = metadata?.provider === this.config.providerName &&
          metadata.binding === this.compactionBinding &&
          metadata.parts.map((part) => part.text).join('').trim() === message.content.trim()
          ? metadata.parts
          : [{ text: message.content }]

        for (const part of parts) {
          content.push({
            type: 'text',
            text: part.text,
            ...('phase' in part && part.phase ? {
              providerOptions: { openai: { phase: part.phase } }
            } : {})
          })
        }
      }
      for (const toolCall of message.toolCalls || []) {
        content.push({
          type: 'tool-call',
          toolCallId: toolCall.id,
          toolName: toolCall.function.name,
          input: this.parseAgentToolInput(toolCall.function.arguments),
          ...(this.config.flavor === 'openai-responses' && toolCall.openAINamespace !== undefined
            ? { providerOptions: { openai: { namespace: toolCall.openAINamespace } } } : {})
        })
      }

      messages.push({
        role: 'assistant',
        content
      })
    }

    this.appendInlineTools(messages, pendingInlineTools)

    return messages
  }

  private getVisualFileProviderOptions(
    visualDetail: 'auto' | 'low' | 'high' | undefined
  ): { providerOptions: SharedV4ProviderOptions } | Record<string, never> {
    if (
      !visualDetail ||
      (this.config.flavor !== 'openai-responses' &&
        this.config.flavor !== 'open-responses' &&
        this.config.flavor !== 'deepseek')
    ) {
      return {}
    }

    return {
      providerOptions: {
        [this.config.flavor === 'openai-responses' ? 'openai' : this.config.providerName]: {
          imageDetail: visualDetail
        }
      }
    }
  }

  private parseAgentToolInput(input: string): unknown {
    try {
      return JSON.parse(input)
    } catch {
      // Some local chat templates require tool arguments to be objects. Keep
      // the raw model output available without making the recovery turn fail
      // before it can observe and correct the matching tool validation error.
      return {
        invalid_tool_arguments: true,
        raw_arguments: input
      }
    }
  }

  private normalizeSchema(
    schema: Record<string, unknown> | null | undefined
  ): JSONSchema7 | undefined {
    if (!schema) {
      return undefined
    }

    if ('type' in schema || 'oneOf' in schema) {
      return schema as JSONSchema7
    }

    return {
      type: 'object',
      properties: schema
    } as JSONSchema7
  }

  private toTools(
    tools: OpenAITool[] | undefined
  ): LanguageModelV4FunctionTool[] {
    if (!Array.isArray(tools) || tools.length === 0) {
      return []
    }

    return tools.map((tool) => ({
      type: 'function',
      name: tool.function.name,
      ...(tool.function.description
        ? { description: tool.function.description }
        : {}),
      inputSchema: tool.function.parameters as JSONSchema7,
      strict: false
    }))
  }

  /**
   * Selects the documented loading protocol for automatic tool calls.
   */
  private getToolLoadingMode(params: CompletionParams): DeferredToolLoading | undefined {
    if (params.toolChoice !== 'auto' || params.data) {
      return undefined
    }

    const provider = this.config.providerName as LLMProviders
    if (provider === LLMProviders.OpenRouter && params.promptCachePhase && this.config.messagesBaseURL &&
      this.model.startsWith('anthropic/')) {
      // OpenRouter's Messages route passes references through to Claude.
      const model = this.model.slice('anthropic/'.length).replaceAll('.', '-')
      return getLLMModelCatalogEntry(LLMProviders.Anthropic, model)?.deferredToolLoading
        ? DeferredToolLoading.ToolReferences : undefined
    }

    if (provider === LLMProviders.DeepSeek && (!params.promptCachePhase || !this.config.messagesBaseURL)) {
      return undefined
    }

    return getLLMModelCatalogEntry(provider, this.model)?.deferredToolLoading
  }

  /**
   * Claude accepts tool additions after a complete user turn, including its results.
   */
  private appendInlineTools(messages: LanguageModelV4Prompt, pending: OpenAITool[]): void {
    if (pending.length > 0) {
      messages.push({
        role: 'system',
        content: '',
        providerOptions: { anthropic: {
          toolChanges: pending.splice(0).map(({ type, function: tool }) => ({
            type: 'tool_addition',
            tool: { type, name: tool.name, description: tool.description ?? '', inputSchema: tool.parameters as JSONObject }
          }))
        } }
      })
    }
  }

  /**
   * Adds Messages API references to the result that discovered each callable tool.
   */
  private addToolReferences(body: Record<string, unknown>, byResult: ReadonlyMap<string, OpenAITool[]>): void {
    const messages = body['messages'] as Array<{ role: string, content: Record<string, unknown>[] }> | undefined
    const tools = body['tools'] as Array<{ name: string, defer_loading?: boolean }> | undefined
    const definitions = new Map(tools?.map((tool) => [tool.name, tool]))

    for (const message of messages ?? []) {
      if (message.role !== 'user' || !Array.isArray(message.content)) {
        continue
      }

      const discoveryOutputs: Record<string, unknown>[] = []
      for (const part of message.content) {
        if (part['type'] !== 'tool_result' || typeof part['tool_use_id'] !== 'string') {
          continue
        }

        const references = byResult.get(part['tool_use_id'])?.flatMap(({ function: tool }) => {
          const definition = definitions.get(tool.name)
          if (!definition) {
            return []
          }

          definition.defer_loading = true
          return [{ type: 'tool_reference', tool_name: definition.name }]
        })
        if (references?.length) {
          const content = part['content']
          const resultBlocks = Array.isArray(content) ? content
            : typeof content === 'string' ? [{ type: 'text', text: content }] : []
          // Messages endpoints require dedicated tool-reference results.
          // Preserve the discovery text after the complete tool-result batch.
          part['content'] = references
          discoveryOutputs.push(...resultBlocks)
        }
      }
      message.content.push(...discoveryOutputs)
    }
  }

  /**
   * Places current catalog definitions after their original discovery result.
   * Keep header definitions for earlier calls and for opaque provider windows.
   */
  private getDeferredToolDefinitions(
    prompt: PromptOrChatHistory,
    tools: OpenAITool[] | undefined
  ): Map<string, OpenAITool[]> | undefined {
    if (!tools?.length || !this.isAgentToolTranscript(prompt) || prompt.some((message) =>
      message.role === 'assistant' && message.compactionContext
    )) {
      return undefined
    }

    const byName = new Map(tools.map((tool) => [tool.function.name, tool]))
    const byResult = new Map<string, OpenAITool[]>()

    for (const message of prompt) {
      if (message.role === 'assistant') {
        for (const call of message.toolCalls ?? []) {
          byName.delete(call.function.name)
        }
      } else if (message.role === 'tool' && Array.isArray(message.addedToolNames)) {
        const added = message.addedToolNames.flatMap((name) => {
          const tool = byName.get(name)
          byName.delete(name)
          return tool ? [tool] : []
        })

        if (added.length > 0) {
          byResult.set(message.toolCallId, added)
        }
      }
    }

    return byResult.size > 0 ? byResult : undefined
  }

  private toToolChoice(
    toolChoice: OpenAIToolChoice | undefined
  ): LanguageModelV4ToolChoice | undefined {
    if (!toolChoice) {
      return undefined
    }

    if (typeof toolChoice === 'string') {
      if (toolChoice === 'auto' || toolChoice === 'required' || toolChoice === 'none') {
        return { type: toolChoice }
      }

      return undefined
    }

    return {
      type: 'tool',
      toolName: toolChoice.function.name
    }
  }

  private resolveManagedReasoningMode(
    completionParams: CompletionParams
  ): LLMReasoningMode | null {
    if (!completionParams.reasoningMode) {
      return null
    }

    return completionParams.disableThinking === true
      ? 'off'
      : completionParams.reasoningMode
  }

  private getReasoningBudget(
    completionParams: CompletionParams,
    minimum = 0
  ): number | null {
    const budget = completionParams.thoughtTokensBudget
    if (typeof budget !== 'number' || !Number.isFinite(budget)) {
      return minimum > 0 ? minimum : null
    }

    return Math.max(minimum, Math.floor(budget))
  }

  private getOpenAIReasoningEffort(
    reasoningMode: LLMReasoningMode,
    completionParams: CompletionParams
  ): LLMReasoningEffort {
    if (
      (reasoningMode === 'off' || completionParams.reasoningEffort === 'none') &&
      !canDisableLLMModelReasoning(LLMProviders.OpenAI, this.model)
    ) {
      return 'low'
    }

    const requestedEffort = resolveMinimalReasoningEffort(
      completionParams.reasoningEffort,
      getLLMModelCatalogEntry(LLMProviders.OpenAI, this.model)?.reasoning
    )
    if (requestedEffort) {
      return requestedEffort
    }

    if (reasoningMode === 'off') {
      return 'none'
    }

    return reasoningMode === 'guarded' ? 'low' : 'medium'
  }

  private buildOpenAICommonProviderOptions(
    completionParams: CompletionParams
  ): Record<string, unknown> {
    const compactThreshold = resolveOpenAINativeCompactionTriggerTokens(
      this.model,
      completionParams.maxTokens,
      this.usesChatGPTSubscription
    )

    return {
      // Configure storage before SDK serialization so encrypted reasoning is included.
      store: false,
      ...(completionParams.dutyType === LLMDuties.ReAct &&
        !completionParams.disableContextCompaction && compactThreshold !== undefined
        ? {
            contextManagement: [
              {
                type: 'compaction',
                compactThreshold
              }
            ]
          }
        : {}),
      ...(completionParams.promptCacheKey
        ? { promptCacheKey: completionParams.promptCacheKey }
        : {}),
      ...(completionParams.promptCacheRetention
        ? { promptCacheRetention: completionParams.promptCacheRetention }
        : {}),
      ...(completionParams.textVerbosity
        ? { textVerbosity: completionParams.textVerbosity }
        : {}),
      ...(completionParams.serviceTier
        ? { serviceTier: completionParams.serviceTier }
        : {})
    }
  }

  private buildManagedProviderOptions(
    reasoningMode: LLMReasoningMode,
    completionParams: CompletionParams
  ): Record<string, unknown> {
    if (this.config.flavor === 'openai-responses') {
      return {
        openai: {
          ...this.buildOpenAICommonProviderOptions(completionParams),
          reasoningEffort: this.getOpenAIReasoningEffort(
            reasoningMode,
            completionParams
          ),
          ...(reasoningMode !== 'off' && completionParams.reasoningSummary
            ? { reasoningSummary: completionParams.reasoningSummary }
            : {})
        }
      }
    }

    if (this.config.flavor === 'openrouter') {
      // OpenRouter's equivalent of Fast Mode is provider routing optimized for
      // throughput, not an OpenAI-style service tier.
      const routing = completionParams.serviceTier === 'priority'
        ? { provider: { sort: 'throughput' } }
        : {}
      const catalogEntry = getLLMModelCatalogEntry(LLMProviders.OpenRouter, this.model)
      const reasoningEffort = resolveMinimalReasoningEffort(
        completionParams.reasoningEffort,
        catalogEntry?.reasoning
      )

      if (catalogEntry?.reasoning.includes('on')) {
        const enabled = reasoningMode !== 'off' &&
          completionParams.reasoningEffort !== 'none'
        const reasoningBudget = this.getReasoningBudget(completionParams)

        return {
          openrouter: {
            ...routing,
            reasoning: {
              enabled,
              ...(!enabled ? { exclude: true } : {}),
              ...(enabled && typeof reasoningBudget === 'number'
                ? { max_tokens: reasoningBudget }
                : {})
            }
          }
        }
      }

      if (reasoningMode === 'off' || completionParams.reasoningEffort === 'none') {
        const reasoning = canDisableLLMModelReasoning(
          LLMProviders.OpenRouter,
          this.model
        )
          ? {
              enabled: false,
              effort: 'none',
              exclude: true
            }
          : { effort: 'low' }

        return {
          openrouter: {
            ...routing,
            reasoning
          }
        }
      }

      if (reasoningMode === 'guarded') {
        return {
          openrouter: {
            ...routing,
            reasoning: {
              effort: reasoningEffort || 'low'
            }
          }
        }
      }

      if (completionParams.reasoningUseDefaultEffort) {
        return {
          openrouter: {
            ...routing,
            reasoning: { enabled: true }
          }
        }
      }

      const reasoningBudget = this.getReasoningBudget(completionParams)
      // With no explicit effort, let the provider choose its model default.
      return {
        openrouter: {
          ...routing,
          reasoning: {
            ...(typeof reasoningBudget === 'number'
              ? { max_tokens: reasoningBudget }
              : reasoningEffort
                ? { effort: reasoningEffort }
                : { enabled: true })
          }
        }
      }
    }

    if (this.config.flavor === 'openai-compatible') {
      return {
        openaiCompatible: {
          ...(completionParams.reasoningEffort
            ? { reasoningEffort: completionParams.reasoningEffort }
            : {}),
          ...(completionParams.textVerbosity
            ? { textVerbosity: completionParams.textVerbosity }
            : {})
        }
      }
    }

    if (this.config.flavor === 'moonshotai') {
      // Moonshot's supported models always reason. Short and recovery calls
      // use the lowest effort instead of attempting to disable reasoning.
      const reasoningEffort = reasoningMode === 'off' ||
        reasoningMode === 'guarded' || completionParams.reasoningEffort === 'none'
        ? 'low'
        : completionParams.reasoningEffort

      return reasoningEffort
        ? { moonshotai: { reasoningEffort } }
        : {}
    }

    if (this.config.flavor === 'cerebras') {
      const entry = getLLMModelCatalogEntry(LLMProviders.Cerebras, this.model)
      const disabled = completionParams.disableThinking === true ||
        reasoningMode === 'off' || completionParams.reasoningEffort === 'none'

      return {
        cerebras: {
          reasoningEffort: disabled
            ? entry?.reasoning.includes('none')
              ? 'none'
              : 'low'
            : completionParams.reasoningEffort ||
              (reasoningMode === 'on' ? 'medium' : 'low')
        }
      }
    }

    if (this.config.flavor === 'groq') {
      if (reasoningMode === 'off') {
        const entry = getLLMModelCatalogEntry(LLMProviders.Groq, this.model)

        // Hiding reasoning is supported without inventing an effort value for
        // an uncataloged model whose reasoning may be mandatory.
        return {
          groq: {
            ...(entry?.reasoning.includes('none')
              ? { reasoningEffort: 'none' }
              : entry?.reasoning.includes('low')
                ? { reasoningEffort: 'low' }
                : {}),
            reasoningFormat: 'hidden'
          }
        }
      }

      return {
        groq: {
          reasoningEffort: completionParams.reasoningEffort ||
            (reasoningMode === 'guarded' ? 'low' : 'medium'),
          reasoningFormat: 'parsed'
        }
      }
    }

    return {}
  }

  /**
   * Builds SDK options while allowing provider-specific compatibility policies.
   */
  protected buildCallOptions(
    prompt: PromptOrChatHistory,
    completionParams: CompletionParams
  ): LanguageModelV4CallOptions {
    const catalogEntry = getLLMModelCatalogEntry(
      this.config.providerName as LLMProviders,
      this.model
    )
    const shouldOmitTemperature =
      catalogEntry?.supportsTemperature === false ||
      this.config.shouldOmitTemperature?.(completionParams) === true
    const normalizedSchema = this.normalizeSchema(completionParams.data)
    const toolLoading = this.getToolLoadingMode(completionParams)
    const usesAnthropicMessages = toolLoading === DeferredToolLoading.ToolReferences && this.config.messagesBaseURL
    const deferredTools = toolLoading && toolLoading !== DeferredToolLoading.ToolReferences
      ? this.getDeferredToolDefinitions(prompt, completionParams.tools)
      : undefined
    const options: LanguageModelV4CallOptions = {
      ...(this.config.readPromptProcessingMs ||
        (this.config.flavor === 'openai-responses' && completionParams.dutyType === LLMDuties.ReAct)
        ? { includeRawChunks: true }
        : {}),
      prompt: this.toTextPrompt(
        prompt,
        completionParams,
        // Native schemas already constrain the response. Preserve the shared
        // system prefix instead of adding redundant JSON instructions to it.
        Boolean(normalizedSchema) &&
          this.config.flavor !== 'openai-responses' &&
          this.config.flavor !== 'anthropic',
        deferredTools,
        toolLoading
      ),
      ...(completionParams.signal ? { abortSignal: completionParams.signal } : {}),
      ...(typeof completionParams.maxTokens === 'number'
        ? { maxOutputTokens: completionParams.maxTokens }
        : {}),
      ...(typeof completionParams.seed === 'number'
        ? { seed: completionParams.seed }
        : {}),
      ...(this.config.flavor !== 'moonshotai' &&
        !shouldOmitTemperature &&
        typeof completionParams.temperature === 'number'
        ? { temperature: completionParams.temperature }
        : {})
    }

    const toolChoice = this.toToolChoice(completionParams.toolChoice)
    // Auto-only endpoints need an empty tool catalog to request a final answer.
    const omitTools = toolChoice?.type === 'none' &&
      catalogEntry?.supportsToolChoiceNone === false
    let tools = this.toTools(omitTools ? undefined : completionParams.tools)
    if (tools.length > 0) {
      if (deferredTools) {
        const deferredNames = new Set([...deferredTools.values()].flatMap((entries) =>
          entries.map((tool) => tool.function.name)
        ))
        if (toolLoading === DeferredToolLoading.InlineTools) {
          tools = tools.filter((tool) => !deferredNames.has(tool.name))
        } else {
          for (const tool of tools) {
            if (deferredNames.has(tool.name)) {
              tool.providerOptions = { openai: { omitFromRequestTools: true } }
            }
          }
        }
      }

      options.tools = tools

      if (this.config.flavor === 'anthropic' && completionParams.shouldStream) {
        // Claude can emit long arguments without buffering each JSON value.
        // MiniMax shares this SDK but does not document the same API option.
        for (const tool of tools) {
          tool.providerOptions = { anthropic: { eagerInputStreaming: true } }
        }
      }
    }

    if (
      catalogEntry?.supportsForcedToolChoice === false &&
      (toolChoice?.type === 'required' || toolChoice?.type === 'tool')
    ) {
      throw new Error(
        `${this.model} does not support forced tool selection. Use toolChoice "auto".`
      )
    }
    if (toolChoice) {
      options.toolChoice = omitTools ? { type: 'auto' } : toolChoice
    }

    if (normalizedSchema) {
      options.responseFormat = {
        type: 'json',
        schema: normalizedSchema,
        name: 'structured_output'
      }
    }

    const providerOptions: Record<string, unknown> = {}
    const managedReasoningMode = this.resolveManagedReasoningMode(
      completionParams
    )
    const customProviderOptions = this.config.buildProviderOptions?.({
      completionParams,
      reasoningMode: managedReasoningMode
    })

    if (usesAnthropicMessages) {
      const disabled = completionParams.disableThinking || managedReasoningMode === 'off' ||
        managedReasoningMode === 'guarded'
      const effort = completionParams.reasoningEffort
      providerOptions['anthropic'] = {
        thinking: { type: disabled ? 'disabled' : 'adaptive' },
        ...(!disabled && (effort === 'low' || effort === 'medium' || effort === 'high' || effort === 'max')
          ? { effort } : {})
      }
    } else if (customProviderOptions) {
      Object.assign(providerOptions, customProviderOptions)
    } else if (catalogEntry?.reasoning.length === 1) {
      // Auto-only entries use the provider's reasoning defaults. Do not invent
      // an effort level for gateways with undocumented model-specific controls.
      if (
        this.config.flavor === 'openrouter' &&
        completionParams.serviceTier === 'priority'
      ) {
        providerOptions['openrouter'] = { provider: { sort: 'throughput' } }
      }
    } else if (managedReasoningMode) {
      Object.assign(
        providerOptions,
        this.buildManagedProviderOptions(managedReasoningMode, completionParams)
      )
    } else if (this.config.flavor === 'openai-responses') {
      const openAIOptions = this.buildOpenAICommonProviderOptions(
        completionParams
      )
      if (
        completionParams.disableThinking === true ||
        completionParams.reasoningEffort
      ) {
        providerOptions['openai'] = {
          ...openAIOptions,
          reasoningEffort: this.getOpenAIReasoningEffort(
            completionParams.disableThinking === true ? 'off' : 'on',
            completionParams
          )
        }
      } else {
        providerOptions['openai'] = {
          ...openAIOptions,
          ...(completionParams.reasoningSummary
            ? { reasoningSummary: completionParams.reasoningSummary }
            : {})
        }
      }
    } else if (this.config.flavor === 'openrouter') {
      const routing = completionParams.serviceTier === 'priority'
        ? { provider: { sort: 'throughput' } }
        : {}

      if (completionParams.disableThinking === true || completionParams.reasoningEffort) {
        Object.assign(
          providerOptions,
          this.buildManagedProviderOptions(
            completionParams.disableThinking === true ? 'off' : 'on',
            completionParams
          )
        )
      } else if (Object.keys(routing).length > 0) {
        providerOptions['openrouter'] = routing
      }
    } else if (this.config.flavor === 'openai-compatible') {
      if (completionParams.disableThinking === true) {
        providerOptions['openaiCompatible'] = {
          reasoningEffort: 'low',
          ...(completionParams.textVerbosity
            ? { textVerbosity: completionParams.textVerbosity }
            : {})
        }
      } else {
        providerOptions['openaiCompatible'] = {
          reasoningEffort: 'high',
          ...(completionParams.textVerbosity
            ? { textVerbosity: completionParams.textVerbosity }
            : {})
        }
      }
    } else if (this.config.flavor === 'moonshotai') {
      Object.assign(
        providerOptions,
        this.buildManagedProviderOptions(
          completionParams.disableThinking === true ? 'off' : 'on',
          completionParams
        )
      )
    } else if (this.config.flavor === 'cerebras') {
      Object.assign(
        providerOptions,
        this.buildManagedProviderOptions(
          completionParams.disableThinking === true ? 'off' : 'on',
          {
            ...completionParams,
            reasoningEffort: completionParams.reasoningEffort || 'high'
          }
        )
      )
    } else if (this.config.flavor === 'groq') {
      Object.assign(
        providerOptions,
        this.buildManagedProviderOptions(
          completionParams.disableThinking === true ? 'off' : 'on',
          completionParams
        )
      )
    }

    // OpenRouter's SDK omits tool_choice when the tool list is empty. Preserve
    // an explicit text-only request even if the transcript contains tool calls.
    if (
      this.config.flavor === 'openrouter' &&
      toolChoice?.type === 'none' && !omitTools
    ) {
      providerOptions['openrouter'] = {
        ...(providerOptions['openrouter'] as Record<string, unknown> | undefined),
        tool_choice: 'none'
      }
    }

    if (this.config.flavor === 'openrouter') {
      const sessionId = getActiveConversationSessionId()

      // Cache the growing conversation as well as the stable system prefix.
      if (completionParams.promptCacheKey) {
        providerOptions['openrouter'] = {
          ...(providerOptions['openrouter'] as Record<string, unknown> | undefined),
          cacheControl: { type: 'ephemeral' }
        }
      }

      if (sessionId) {
        // Stable session routing lets gateway providers reuse their prompt cache.
        providerOptions['openrouter'] = {
          ...(providerOptions['openrouter'] as Record<string, unknown> | undefined),
          session_id: sessionId
        }
      }
    }

    if (this.config.flavor === 'cerebras' && completionParams.promptCacheKey) {
      const sessionId = getActiveConversationSessionId()

      // Routing hints belong to one conversation, not the shared agent prefix.
      if (sessionId) {
        providerOptions['cerebras'] = {
          ...(providerOptions['cerebras'] as Record<string, unknown> | undefined),
          promptCacheKey: sessionId
        }
      }
    }

    if (Object.keys(providerOptions).length > 0) {
      options.providerOptions = providerOptions as SharedV4ProviderOptions
    }

    if (completionParams.promptCacheKey && (this.config.providerName === LLMProviders.Anthropic ||
      (usesAnthropicMessages && this.config.providerName === LLMProviders.OpenRouter))) {
      // Claude caching is opt-in; the agent already marks requests whose
      // growing prompt prefix should be reused across iterations.
      options.providerOptions = {
        ...options.providerOptions,
        anthropic: {
          ...options.providerOptions?.['anthropic'],
          cacheControl: { type: 'ephemeral' }
        }
      }
    }

    return options
  }

  private ensureToolCall(state: CallState, toolCallId: string): void {
    if (!state.toolCallsById[toolCallId]) {
      state.toolCallsById[toolCallId] = {
        id: toolCallId,
        functionName: '',
        arguments: ''
      }
      state.toolCallOrder.push(toolCallId)
    }
  }

  private rememberToolNamespace(state: CallState, id: string, part: Record<string, unknown>): void {
    const metadata = part['providerMetadata'] as SharedV4ProviderOptions | undefined
    const namespace = metadata?.['openai']?.['namespace']
    if (typeof namespace === 'string') {
      state.toolCallsById[id]!.openAINamespace = namespace
    }
  }

  /**
   * Publishes a snapshot for display without executing incomplete arguments.
   */
  private emitToolCall(
    state: CallState,
    toolCallId: string,
    completionParams: CompletionParams
  ): void {
    const call = state.toolCallsById[toolCallId]!

    if (!state.hostedToolIds.has(toolCallId)) {
      completionParams.onToolCall?.({
        id: toolCallId,
        type: 'function',
        function: { name: call.functionName, arguments: call.arguments }
      })
    }
  }

  private createCallState(): CallState {
    return {
      files: [],
      hostedToolIds: new Set(),
      text: '',
      reasoning: '',
      reasoningItems: new Map(),
      messageParts: [],
      toolCallsById: {},
      toolCallOrder: [],
      usedInputTokens: undefined,
      usedOutputTokens: undefined
    }
  }

  /**
   * Retains assistant message boundaries and the latest server compaction window.
   */
  private captureResponseOutput(state: CallState, output: unknown): void {
    if (this.config.flavor !== 'openai-responses' || !Array.isArray(output)) {
      return
    }

    state.messageParts = output.flatMap((item) => {
      if (item?.type !== 'message' || item.role !== 'assistant' || !Array.isArray(item.content)) {
        return []
      }

      return item.content.flatMap((part: Record<string, unknown>) =>
        part['type'] === 'output_text' && typeof part['text'] === 'string'
          ? [{
              text: part['text'],
              ...(item.phase === 'commentary' || item.phase === 'final_answer'
                ? { phase: item.phase as 'commentary' | 'final_answer' }
                : {})
            }]
          : []
      )
    })

    const index = output.findLastIndex((item) =>
      item?.type === 'compaction' &&
      typeof item.id === 'string' &&
      typeof item.encrypted_content === 'string' && item.encrypted_content
    )
    if (index >= 0) {
      state.compactionOutput = output.slice(index)
    }
  }

  /**
   * Saves provider context alongside flattened source evidence for target changes.
   */
  private buildCompactionContext(
    state: CallState,
    prompt: PromptOrChatHistory,
    message: AgentToolTranscriptMessage
  ): ProviderCompactionContext | undefined {
    if (!state.compactionOutput || !Array.isArray(prompt)) {
      return undefined
    }

    let imageCount = 0
    const retainedText = JSON.stringify(state.compactionOutput, (key, value) => {
      if (key === 'image_url') {
        imageCount += 1
        return undefined
      }

      return key === 'encrypted_content' || key === 'file_data'
        ? undefined
        : value
    })

    return {
      provider: LLMProviders.OpenAI,
      model: this.model,
      binding: this.compactionBinding,
      output: state.compactionOutput,
      // Usage bounds opaque context without counting ciphertext as ordinary text.
      estimatedTokens: Math.ceil(
        (state.usedOutputTokens ?? 0) + retainedText.length / CHARS_PER_TOKEN +
        imageCount * AGENT_MODEL_IMAGE_ESTIMATED_TOKENS
      ),
      sourceTranscript: [...restoreCompactionSources(prompt), message]
    }
  }

  private readFinishReason(finishReason: unknown): string | undefined {
    if (typeof finishReason === 'string') {
      return finishReason || undefined
    }

    if (!finishReason || typeof finishReason !== 'object') {
      return undefined
    }

    // Language Model V4 exposes both a provider-agnostic reason and the raw
    // provider value. Leon relies on the unified value for recovery decisions.
    const finishReasonObject = finishReason as Record<string, unknown>
    const unified = finishReasonObject['unified']
    if (typeof unified === 'string' && unified) {
      return unified
    }

    const raw = finishReasonObject['raw']
    return typeof raw === 'string' && raw ? raw : undefined
  }

  private appendUsageFromUnknown(state: CallState, usage: unknown): void {
    if (!usage || typeof usage !== 'object') {
      return
    }

    const { inputTokens, outputTokens, ...accounting } = readProviderUsage(usage)

    state.accounting = { ...state.accounting, ...accounting }
    recordInferenceUsage({
      prompt_tokens: inputTokens,
      completion_tokens: outputTokens,
      accounting
    })

    if (typeof inputTokens === 'number' && Number.isFinite(inputTokens)) {
      state.usedInputTokens = inputTokens
    }
    if (typeof outputTokens === 'number' && Number.isFinite(outputTokens)) {
      state.usedOutputTokens = outputTokens
    }
  }

  private appendProviderMetadataUsageFromUnknown(
    state: CallState,
    providerMetadata: unknown
  ): void {
    if (!providerMetadata || typeof providerMetadata !== 'object') {
      return
    }

    const providerMetadataObject = providerMetadata as Record<string, unknown>

    if (
      providerMetadataObject['openrouter'] &&
      typeof providerMetadataObject['openrouter'] === 'object'
    ) {
      const openrouterMetadata = providerMetadataObject['openrouter'] as Record<
        string,
        unknown
      >
      this.appendUsageFromUnknown(state, openrouterMetadata['usage'])
    }
  }

  private serializeStreamError(error: unknown): string {
    if (error instanceof Error) {
      return error.message
    }

    if (typeof error === 'string') {
      return error
    }

    if (!error || typeof error !== 'object') {
      return String(error)
    }

    try {
      return JSON.stringify(error)
    } catch {
      return String(error)
    }
  }

  private createStreamError(error: unknown): Error {
    if (error instanceof Error) {
      return error
    }

    const streamError = new Error(this.serializeStreamError(error), { cause: error })

    if (error && typeof error === 'object') {
      const errorObject = error as Record<string, unknown>
      const streamErrorWithMetadata = streamError as Error & {
        status?: number
        statusCode?: number
      }

      if (typeof errorObject['name'] === 'string') {
        streamError.name = errorObject['name'] as string
      }
      if (typeof errorObject['statusCode'] === 'number') {
        streamErrorWithMetadata.statusCode = errorObject['statusCode'] as number
      }
      if (typeof errorObject['status'] === 'number') {
        streamErrorWithMetadata.status = errorObject['status'] as number
      }
    }

    return streamError
  }

  private buildOpenAICompatiblePayload(
    state: CallState,
    prompt: PromptOrChatHistory
  ): Record<string, unknown> {
    const providerMessage: ProviderMessageMetadata | undefined = state.messageParts.length > 0
      ? {
          provider: LLMProviders.OpenAI,
          binding: this.compactionBinding,
          parts: state.messageParts
        }
      : undefined
    const toolCalls: OpenAIToolCall[] = state.toolCallOrder
      .map((toolCallId, index) => {
        const call = state.toolCallsById[toolCallId]
        if (!call) {
          return null
        }

        return {
          id: call.id || `tool_call_${index}`,
          type: 'function',
          ...(call.openAINamespace !== undefined ? { openAINamespace: call.openAINamespace } : {}),
          function: {
            name: call.functionName,
            arguments: call.arguments || '{}'
          }
        } satisfies OpenAIToolCall
      })
      .filter(
        (toolCall): toolCall is OpenAIToolCall =>
          !!toolCall && toolCall.function.name.trim().length > 0
      )

    const compactionContext = this.buildCompactionContext(state, prompt, {
      role: 'assistant',
      content: state.text,
      ...(state.reasoning ? { reasoning: state.reasoning } : {}),
      ...(providerMessage ? { providerMessage } : {}),
      ...(state.reasoningItems.size > 0
        ? { reasoningItems: [...state.reasoningItems.values()] }
        : {}),
      ...(toolCalls.length > 0 ? { toolCalls } : {})
    })

    return {
      choices: [
        {
          ...(state.finishReason
            ? { finish_reason: state.finishReason }
            : {}),
          message: {
            content: state.text,
            ...(providerMessage ? { providerMessage } : {}),
            ...(compactionContext ? { compactionContext } : {}),
            ...(state.reasoning.length > 0
              ? { reasoning: state.reasoning }
              : {}),
            ...(state.reasoningItems.size > 0
              ? { reasoningItems: [...state.reasoningItems.values()] }
              : {}),
            ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {})
          }
        }
      ],
      usage: {
        // Preserve absence rather than turning unreported usage into zero.
        prompt_tokens: state.usedInputTokens,
        completion_tokens: state.usedOutputTokens,
        accounting: state.accounting ?? {}
      }
    }
  }

  /**
   * Retains SDK reasoning metadata, including items with no public summary.
   */
  private appendReasoningItem(
    state: CallState,
    part: Record<string, unknown>
  ): void {
    const metadata = part['providerMetadata'] as SharedV4ProviderOptions | undefined
    // MiniMax reuses Anthropic's signed reasoning parts and metadata namespace.
    const namespace = metadata?.['anthropic'] || this.config.flavor === 'anthropic' || this.config.flavor === 'minimax'
      ? 'anthropic'
      : this.config.flavor === 'openai-responses' ? 'openai' : this.config.providerName
    const providerData = metadata?.[namespace]
    const reasoningDetails = providerData?.['reasoning_details']
    const isReasoning = String(part['type']).startsWith('reasoning')

    if (!isReasoning && !Array.isArray(reasoningDetails)) {
      return
    }
    if (this.config.flavor === 'openrouter' && namespace === 'openrouter') {
      // The SDK emits complete snapshots, sometimes on a tool call rather
      // than a reasoning part. Preserve signed/encrypted entries verbatim.
      if (Array.isArray(reasoningDetails) && reasoningDetails.length > 0) {
        state.reasoningItems.set('openrouter-reasoning', {
          provider: LLMProviders.OpenRouter,
          id: 'openrouter-reasoning',
          text: '',
          providerOptions: { openrouter: { reasoning_details: reasoningDetails } }
        })
      }
      return
    }

    const itemId = providerData?.['itemId'] ?? part['id'] ??
      (part['type'] === 'reasoning' ? `reasoning-${state.reasoningItems.size}` : 'reasoning-0')
    if (typeof itemId !== 'string') {
      return
    }
    const item: ProviderReasoningItem = state.reasoningItems.get(itemId) || {
      provider: this.config.providerName as LLMProviders,
      id: itemId,
      text: '',
      ...(this.config.credentials?.['auth_kind'] === 'chatgpt'
        ? { binding: this.compactionBinding }
        : {})
    }
    const encryptedContent = providerData?.['reasoningEncryptedContent']
    if (typeof encryptedContent === 'string' && this.config.flavor === 'openai-responses') {
      item.encryptedContent = encryptedContent
    } else if (providerData && this.config.flavor !== 'openai-responses') {
      const previous = item.providerOptions?.[namespace]
      item.providerOptions = { [namespace]: { ...previous, ...providerData } }
      if (typeof providerData['signature'] === 'string') {
        item.providerOptions[namespace]!['signature'] =
          String(previous?.['signature'] ?? '') + providerData['signature']
      }
    }
    if (part['type'] === 'reasoning-delta' && typeof part['delta'] === 'string') {
      item.text += part['delta']
    } else if (part['type'] === 'reasoning' && typeof part['text'] === 'string') {
      item.text += part['text']
    } else if (part['type'] === 'reasoning-start' && item.text) {
      // Providers can split one signed/encrypted item into several summaries.
      // Keep those paragraphs distinct in its text replay, not just the feed.
      item.text += '\n\n'
    }

    state.reasoningItems.set(itemId, item)
  }

  /**
   * Retains binary model output and separates provider-executed tools from local calls.
   */
  private acceptMediaPart(
    state: CallState,
    part: Record<string, unknown>
  ): boolean {
    const id = String(part['toolCallId'] || part['id'] || '')

    if (id && part['providerExecuted'] === true) {
      state.hostedToolIds.add(id)
      delete state.toolCallsById[id]
    }

    if (part['type'] === 'file') {
      const data = part['data']
      const mediaType = String(
        part['mediaType'] || part['mimeType'] || 'application/octet-stream'
      )

      if (typeof data === 'string' || data instanceof Uint8Array) {
        const extension =
          (
            {
              'image/png': 'png',
              'image/jpeg': 'jpg',
              'image/webp': 'webp',
              'video/mp4': 'mp4',
              'audio/mpeg': 'mp3',
              'application/pdf': 'pdf'
            } as Record<string, string>
          )[mediaType] || 'bin'

        state.files.push({
          data: typeof data === 'string' ? Buffer.from(data, 'base64') : data,
          mime_type: mediaType,
          filename: `generated-${state.files.length + 1}.${extension}`
        })
      }

      return true
    }

    if (
      part['type'] === 'tool-result' &&
      part['toolName'] === 'image_generation'
    ) {
      const result = part['result'] as { result?: string } | undefined

      if (result?.result && part['preliminary'] !== true) {
        state.files.push({
          data: Buffer.from(result.result, 'base64'),
          mime_type: 'image/png',
          filename: `image-${state.files.length + 1}.png`
        })
      }

      return true
    }

    return state.hostedToolIds.has(id)
  }

  /**
   * Persists binary parts before reducing the provider response to text/tool metadata.
   */
  private async completeMediaOutput(state: CallState): Promise<void> {
    if (!state.files.length) {
      return
    }

    const sessionId = getActiveConversationSessionId()

    if (!sessionId) {
      throw new Error('Generated model files require a conversation session.')
    }

    const { persistGeneratedFiles } = await import(
      '@/core/llm-manager/media-generation/media-generation-service'
    )
    const result = await persistGeneratedFiles(
      sessionId,
      `${this.config.providerName}:${this.config.model}`,
      state.files
    )

    // Keep the agent grounded in what was delivered, even for image-only responses.
    state.text += `\nGenerated artifacts: ${result.artifacts.map((artifact) => artifact.filename).join(', ')}`
  }

  /**
   * Resolve videos only after filtering the transcript for the active model.
   * The Files API uses the same credential and endpoint as Responses, but
   * multipart uploads bypass the JSON-only Responses transport.
   */
  private async prepareCallOptions(
    prompt: PromptOrChatHistory,
    params: CompletionParams
  ): Promise<LanguageModelV4CallOptions> {
    const options = this.buildCallOptions(prompt, params)
    if (this.config.flavor !== 'openai-responses' || this.usesChatGPTSubscription) {
      return options
    }

    let hasVideo = false
    for (const message of options.prompt) {
      if (message.role !== 'user') {
        continue
      }
      for (const part of message.content) {
        if (part.type !== 'file' || !part.mediaType.startsWith('video/')) {
          continue
        }

        this.hostedVideos ??= new OpenAIHostedVideos(createOpenAI({
          apiKey: this.apiKey!,
          baseURL: this.config.baseURL
        }).files())
        await this.hostedVideos.prepare(part, params.signal)
        hasVideo = true
      }
    }
    if (hasVideo) {
      // Hosted video cannot share a Responses request with local functions.
      // The agent resumes with its full catalog after the private inspection.
      options.toolChoice = { type: 'auto' }
      options.tools = [
        { type: 'provider', id: 'openai.video_read', name: 'video_read', args: { execution: 'server' } }
      ]
    }

    return options
  }

  private async runNonStreamingCompletion(
    prompt: PromptOrChatHistory,
    completionParams: CompletionParams
  ): Promise<Record<string, unknown>> {
    const state = this.createCallState()
    const callOptions = await this.prepareCallOptions(prompt, completionParams)
    const languageModel = this.getLanguageModel(
      completionParams,
      prompt,
      completionParams.onStreamEvent
    )
    const result = await languageModel.doGenerate(callOptions)
    this.observePromptProcessing(result.response?.body, completionParams.onStreamEvent)
    this.captureResponseOutput(
      state,
      (result.response?.body as Record<string, unknown> | undefined)?.['output']
    )
    const content = result.content as Array<Record<string, unknown>>

    completionParams.onStreamEvent?.({
      type: 'response-metadata',
      transport: this.transport,
      ...(result.response?.id ? { responseId: result.response.id } : {}),
      ...(result.response?.headers?.['x-request-id']
        ? { requestId: result.response.headers['x-request-id'] }
        : {})
    })

    for (const part of content) {
      const type = typeof part['type'] === 'string' ? (part['type'] as string) : ''
      this.appendReasoningItem(state, part)

      if (this.acceptMediaPart(state, part)) {
        continue
      }

      if (type === 'text' && typeof part['text'] === 'string') {
        state.text += part['text'] as string
        continue
      }

      if (type === 'reasoning' && typeof part['text'] === 'string') {
        state.reasoning += `${state.reasoning ? '\n\n' : ''}${part['text']}`
        continue
      }

      if (type === 'tool-call') {
        const toolCallId =
          typeof part['toolCallId'] === 'string'
            ? (part['toolCallId'] as string)
            : `tool_call_${state.toolCallOrder.length}`
        const toolName =
          typeof part['toolName'] === 'string' ? (part['toolName'] as string) : ''
        const input =
          typeof part['input'] === 'string'
            ? (part['input'] as string)
            : JSON.stringify(part['input'] ?? {})

        this.ensureToolCall(state, toolCallId)
        state.toolCallsById[toolCallId]!.functionName = toolName
        state.toolCallsById[toolCallId]!.arguments = input
        this.rememberToolNamespace(state, toolCallId, part)
      }
    }

    this.appendUsageFromUnknown(state, result.usage)
    this.appendReasoningItem(state, {
      type: 'finish',
      providerMetadata: result.providerMetadata
    })
    this.appendProviderMetadataUsageFromUnknown(state, result.providerMetadata)
    const finishReason = this.readFinishReason(result.finishReason)
    if (finishReason) {
      state.finishReason = finishReason
    }

    await this.completeMediaOutput(state)

    return this.buildOpenAICompatiblePayload(state, prompt)
  }

  private async runStreamingCompletion(
    prompt: PromptOrChatHistory,
    completionParams: CompletionParams,
    onRawStreamChunk?: (chunk: Record<string, unknown>) => void
  ): Promise<Record<string, unknown>> {
    const state = this.createCallState()
    const callOptions = await this.prepareCallOptions(prompt, completionParams)
    // Concurrent conversations can use different transports after fallback.
    let transport = this.transport
    const languageModel = this.getLanguageModel(
      completionParams,
      prompt,
      this.config.flavor === 'openai-responses' && completionParams.onStreamEvent
        ? (event): void => {
            if ('transport' in event && event.transport) {
              transport = event.transport
            }

            completionParams.onStreamEvent?.(event)
          }
        : completionParams.onStreamEvent
    )
    const result = await languageModel.doStream(onRawStreamChunk
      ? { ...callOptions, includeRawChunks: true }
      : callOptions)
    const outputItems: Record<string, unknown>[] = []
    let hasCompleteOutput = false

    // Clear a previous attempt's provisional text without claiming model output.
    completionParams.onToken?.('')
    completionParams.onStreamEvent?.({
      type: 'stream-open',
      transport,
      ...(result.response?.headers?.['x-request-id']
        ? { requestId: result.response.headers['x-request-id'] }
        : {})
    })

    for await (const streamPart of result.stream) {
      const part = streamPart as unknown as Record<string, unknown>
      const type = typeof part['type'] === 'string' ? (part['type'] as string) : ''

      if (type === 'raw') {
        const raw = part['rawValue'] as Record<string, unknown> | undefined
        if (raw) {
          onRawStreamChunk?.(raw)
          this.observePromptProcessing(raw, completionParams.onStreamEvent)
        }

        if (
          raw?.['type'] === 'response.output_item.done' &&
          typeof raw['output_index'] === 'number'
        ) {
          outputItems[raw['output_index']] = raw['item'] as Record<string, unknown>
        }
        if (raw?.['type'] === 'response.completed') {
          const response = raw['response'] as Record<string, unknown>
          this.captureResponseOutput(state, response['output'])
          hasCompleteOutput = Array.isArray(response['output']) && response['output'].length > 0
        }
        continue
      }

      this.appendReasoningItem(state, part)

      if (
        (type === 'finish' || type === 'finish-step') &&
        this.readFinishReason(part['finishReason']) === 'interrupted'
      ) {
        this.appendUsageFromUnknown(state, part['usage'])
        this.appendProviderMetadataUsageFromUnknown(state, part['providerMetadata'])

        // An SDK finish event can describe a disconnect. Keep provisional
        // output out of completed decisions and use the host's recovery policy.
        throw Object.assign(new Error('The provider stream ended before completing the response.'), {
          code: ProviderConnectionErrorCode.Interrupted
        })
      }

      completionParams.onStreamEvent?.({
        type,
        // Intermediate commentary can precede silent planning of tool calls.
        // Carry that distinction into the provider-independent watchdog.
        ...(type === 'text-start' ? {
          preliminary: (part['providerMetadata'] as SharedV4ProviderOptions | undefined)
            ?.['openai']?.['phase'] === 'commentary'
        } : {}),
        ...(this.config.flavor !== 'openai-responses' &&
          type === 'response-metadata' && typeof part['id'] === 'string'
          ? { requestAccepted: true }
          : {}),
        ...(type === 'response-metadata' && typeof part['id'] === 'string'
          ? { responseId: part['id'] }
          : {}),
        ...(typeof part['toolCallId'] === 'string'
          ? { toolCallId: part['toolCallId'] }
          : {}),
        ...(part['providerExecuted'] === true ? { providerExecuted: true } : {}),
        ...(part['preliminary'] === true ? { preliminary: true } : {})
      })

      if (this.acceptMediaPart(state, part)) {
        continue
      }

      const readString = (...values: unknown[]): string => {
        for (const value of values) {
          if (typeof value === 'string') {
            return value
          }
        }
        return ''
      }

      if (type === 'text-delta') {
        const delta = readString(part['delta'], part['textDelta'], part['text'])
        if (!delta) {
          continue
        }
        state.text += delta
        completionParams.onToken?.(delta)
        continue
      }

      if (type === 'text') {
        const delta = readString(part['delta'], part['textDelta'], part['text'])
        if (!delta) {
          continue
        }
        const mergedDelta = mergeStreamingChunk(state.text, delta)
        if (!mergedDelta) {
          continue
        }
        state.text += mergedDelta
        completionParams.onToken?.(mergedDelta)
        continue
      }

      if (type === 'reasoning-start') {
        // Summary parts are separate paragraphs, not adjacent pieces of one word.
        state.reasoningBoundaryPending = state.reasoning.length > 0
        continue
      }

      if (type === 'reasoning-delta' || type === 'reasoning') {
        const delta = readString(part['delta'], part['textDelta'], part['text'])
        if (!delta) {
          continue
        }
        // SDK delta events are incremental. Overlap removal corrupts repeated
        // words and whitespace needed for provider reasoning replay.
        const chunk = type === 'reasoning-delta'
          ? delta
          : mergeStreamingChunk(state.reasoning, delta)
        if (!chunk) {
          continue
        }
        const mergedDelta = `${state.reasoningBoundaryPending ? '\n\n' : ''}${chunk}`
        state.reasoningBoundaryPending = false
        state.reasoning += mergedDelta
        completionParams.onReasoningToken?.(mergedDelta)
        continue
      }

      if (type === 'tool-call') {
        const toolCallId =
          typeof part['toolCallId'] === 'string'
            ? (part['toolCallId'] as string)
            : typeof part['id'] === 'string'
              ? (part['id'] as string)
              : `tool_call_${state.toolCallOrder.length}`
        const toolName =
          readString(part['toolName'], part['name'])
        const rawInput = part['input']
        const input =
          typeof rawInput === 'string'
            ? rawInput
            : JSON.stringify(
                rawInput ??
                  (typeof part['arguments'] === 'string'
                    ? part['arguments']
                    : {})
              )

        this.ensureToolCall(state, toolCallId)
        state.toolCallsById[toolCallId]!.functionName = toolName
        state.toolCallsById[toolCallId]!.arguments = input
        this.rememberToolNamespace(state, toolCallId, part)
        this.emitToolCall(state, toolCallId, completionParams)
        continue
      }

      if (type === 'tool-input-start') {
        const toolCallId =
          typeof part['id'] === 'string'
            ? (part['id'] as string)
            : `tool_call_${state.toolCallOrder.length}`
        const toolName =
          typeof part['toolName'] === 'string' ? (part['toolName'] as string) : ''

        this.ensureToolCall(state, toolCallId)
        if (toolName) {
          state.toolCallsById[toolCallId]!.functionName = toolName
        }
        this.emitToolCall(state, toolCallId, completionParams)
        continue
      }

      if (type === 'tool-input-delta') {
        const toolCallId =
          typeof part['id'] === 'string'
            ? (part['id'] as string)
            : `tool_call_${state.toolCallOrder.length}`
        const delta = readString(
          part['delta'],
          part['inputTextDelta'],
          part['argsTextDelta']
        )

        this.ensureToolCall(state, toolCallId)
        state.toolCallsById[toolCallId]!.arguments += delta
        this.emitToolCall(state, toolCallId, completionParams)
        continue
      }

      if (type === 'tool-call-delta') {
        const toolCallId =
          typeof part['toolCallId'] === 'string'
            ? (part['toolCallId'] as string)
            : typeof part['id'] === 'string'
              ? (part['id'] as string)
              : `tool_call_${state.toolCallOrder.length}`
        const toolName = readString(part['toolName'], part['name'])
        const delta =
          readString(part['argsTextDelta'], part['inputTextDelta'], part['delta'])

        this.ensureToolCall(state, toolCallId)
        if (toolName) {
          state.toolCallsById[toolCallId]!.functionName = toolName
        }
        if (delta) {
          state.toolCallsById[toolCallId]!.arguments += delta
        }
        this.emitToolCall(state, toolCallId, completionParams)
        continue
      }

      if (type === 'finish' || type === 'finish-step') {
        this.appendUsageFromUnknown(state, part['usage'])
        this.appendProviderMetadataUsageFromUnknown(
          state,
          part['providerMetadata']
        )
        const finishReason =
          this.readFinishReason(part['finishReason']) ||
          readString(part['rawFinishReason'])
        if (finishReason) {
          state.finishReason = finishReason
        }
        continue
      }

      if (type === 'error') {
        throw this.createStreamError(part['error'])
      }
    }

    if (!hasCompleteOutput) {
      // Some completed events omit output; item events retain the ordered window.
      this.captureResponseOutput(state, outputItems)
    }

    await this.completeMediaOutput(state)

    return this.buildOpenAICompatiblePayload(state, prompt)
  }

  public async runChatCompletion(
    prompt: PromptOrChatHistory,
    completionParams: CompletionParams,
    onRawStreamChunk?: (chunk: Record<string, unknown>) => void
  ): Promise<AxiosResponse> {
    completionParams.signal?.throwIfAborted()
    this.checkAPIKey()

    const shouldStream = completionParams.shouldStream === true ||
      this.config.credentials?.['auth_kind'] === 'chatgpt'
    const responseData = await (shouldStream
      ? this.runStreamingCompletion(prompt, completionParams, onRawStreamChunk)
      : this.runNonStreamingCompletion(prompt, completionParams))

    completionParams.signal?.throwIfAborted()

    return { data: responseData } as AxiosResponse
  }
}
