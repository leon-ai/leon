import { loadProvider } from './load-provider'
import { CONFIG_STATE } from '@/core/config-states/config-state'
import { runCompletionAttempt } from '@/core/llm-manager/llm-provider/llm-provider-attempt'
import { runTurnPhase, TurnPhase } from '../turn-lifecycle/observability/timing'
import { classifyInferenceFailure, InferenceDiagnosticError } from '../turn-lifecycle/observability/failure'
import { LOCAL_SERVER_PROVIDERS } from '@/core/llm-manager/llm-provider/llm-provider-constants'
import { getConnectionErrorCode } from '@/core/llm-manager/llm-provider/provider-request-activity'
import { prepareCompletionRequest } from '@/core/llm-manager/llm-provider/llm-provider-request'
import { cleanUpResult } from '@/core/llm-manager/llm-provider/llm-provider-response'
import {
  type CompletionResult,
  type Provider
} from '@/core/llm-manager/llm-provider/llm-provider-types'
import {
  getRoutingModeLLMDisplay,
  type ResolvedLLMTarget
} from '@/core/llm-manager/llm-routing'
import {
  LLMDuties,
  LLMProviders,
  type CompletionParams,
  type PromptOrChatHistory,
  type AgentToolTranscriptMessage
} from '@/core/llm-manager/types'
import { restoreCompactionSources } from '@/core/llm-manager/provider-compaction'
import { getActiveProfileName } from '@/core/profile-runtime/profile-context'
import { getPublicModel } from '@/core/telemetry/report-contract'
import { getModelAccountCredentials } from '@/core/llm-manager/llm-accounts'
import { trackInferenceUsage } from '@/core/llm-manager/llm-usage'
import { getActiveInferencePurpose } from '@/core/llm-manager/llm-usage/usage-context'
import { LogHelper } from '@/helpers/log-helper'
import { StringHelper } from '@/helpers/string-helper'

const LLM_PROVIDER_NOT_READY_MESSAGE =
  'The LLM provider is not ready yet. Use the built-in command "/model <provider> <model name>" to configure a model. Just press "/" to open built-in commands.'

const NO_LLM_ENABLED_MESSAGE =
  'I need an AI engine before I can answer. Use the built-in command "/model <provider> <model name>" to configure a model. Just press "/" to open built-in commands.'

export default class LLMProvider {
  private workflowLLMProvider: Provider | undefined = undefined
  private agentLLMProvider: Provider | undefined = undefined
  private workflowLLMProviderTargetLabel: string | null = null
  private agentLLMProviderTargetLabel: string | null = null
  private readonly sessionLLMProviders = new Map<string, Provider>()
  private readonly activeCompletions = new Map<Provider, Set<Promise<CompletionResult | null>>>()
  private lastProviderErrorMessage: string | null = null
  private llamaCPPServerBootErrorMessage: string | null = null
  private promptSequence = 0

  constructor() {
    LogHelper.title('LLM Provider')
    LogHelper.success(`New instance for profile ${getActiveProfileName()}`)
  }

  public get isLLMProviderReady(): boolean {
    return !!this.workflowLLMProvider || !!this.agentLLMProvider
  }

  /**
   * Prepare the profile's first local turn without holding up onboarding.
   */
  public prefillAgentPrompt(): void {
    void this.agentLLMProvider?.prefillAgentPrompt?.().catch(() => {
      // A cold first request remains valid if the optional prefill fails.
      LogHelper.debug('Skipped local agent prompt prefill.')
    })
  }

  public get agentLLMName(): string {
    const provider = this.getProviderForDuty(LLMDuties.ReAct)
    if (!provider) {
      return 'unknown'
    }

    return provider.modelName || 'unknown'
  }

  /**
   * Resolves native admission for the active session before preparing its context.
   */
  public async getAgentNativeContextWindowTokens(): Promise<number | undefined> {
    const { contextWindowTokens } = await this.getAgentNativeModelCapabilities()

    return contextWindowTokens
  }

  /**
   * Returns the active agent model's native capabilities for request preparation.
   */
  public async getAgentNativeModelCapabilities(): Promise<{
    agentToolLoading: Provider['agentToolLoading']
    usesChatGPTSubscription: boolean
    videoInspectionTool: string | undefined
    contextWindowTokens: number | undefined
    reasoningEffortLevels: readonly string[] | undefined
    inputMediaTypes: readonly string[] | undefined
  }> {
    const provider = await this.resolveProviderForDuty(LLMDuties.ReAct)

    return {
      agentToolLoading: provider?.agentToolLoading,
      usesChatGPTSubscription: provider?.usesChatGPTSubscription === true,
      videoInspectionTool: provider?.videoInspectionTool,
      contextWindowTokens: provider?.nativeContextWindowTokens,
      reasoningEffortLevels: provider?.nativeReasoningEffortLevels,
      inputMediaTypes: provider?.inputMediaTypes
    }
  }

  /**
   * Keeps a local owner's multi-call turn ahead of deferred auxiliary inference.
   * Remote providers retain their ordinary independent request lifecycle.
   */
  public async runForegroundTurn<T>(execute: () => Promise<T>): Promise<T> {
    const provider = await this.resolveProviderForDuty(LLMDuties.ReAct)
    const release = provider?.beginForegroundTurn?.()

    try {
      if (provider?.isServerReady?.() === false) {
        await provider.boot?.()
      }
      return await execute()
    } finally {
      release?.()
    }
  }

  public get workflowLLMName(): string {
    const provider = this.getProviderForDuty(null)
    if (!provider) {
      return 'unknown'
    }

    return provider.modelName || 'unknown'
  }

  public get localLLMName(): string {
    const modelState = CONFIG_STATE.getModelState()
    const workflowProviderName = modelState.getWorkflowProvider()
    const agentProviderName = modelState.getAgentProvider()

    if (
      workflowProviderName &&
      LOCAL_SERVER_PROVIDERS.has(workflowProviderName) &&
      this.workflowLLMProvider?.modelName
    ) {
      return this.workflowLLMProvider.modelName
    }

    if (
      agentProviderName &&
      LOCAL_SERVER_PROVIDERS.has(agentProviderName) &&
      this.agentLLMProvider?.modelName
    ) {
      return this.agentLLMProvider.modelName
    }

    return 'none'
  }

  public get isLlamaCPPServerReady(): boolean {
    const providers = new Set([
      this.workflowLLMProvider,
      this.agentLLMProvider
    ])

    for (const provider of providers) {
      if (provider?.isServerReady?.()) {
        return true
      }
    }

    return false
  }

  public get llamaCPPServerBootStatus(): 'success' | 'loading' | 'error' {
    if (this.isLlamaCPPServerReady) {
      return 'success'
    }

    if (this.llamaCPPServerBootErrorMessage) {
      return 'error'
    }

    return 'loading'
  }

  public get hasLlamaCPPServerBootError(): boolean {
    return !!this.llamaCPPServerBootErrorMessage
  }

  public consumeLastProviderErrorMessage(): string | null {
    const message = this.lastProviderErrorMessage
    this.lastProviderErrorMessage = null
    return message
  }

  /**
   * Initialize the LLM provider
   */
  public async init(options?: { reuseLocal?: boolean }): Promise<boolean> {
    LogHelper.title('LLM Provider')
    LogHelper.info('Initializing LLM provider...')
    this.llamaCPPServerBootErrorMessage = null
    this.lastProviderErrorMessage = null

    const modelState = CONFIG_STATE.getModelState()
    const workflowTarget = modelState.getWorkflowTarget()
    const agentTarget = modelState.getAgentTarget()

    for (const target of [workflowTarget, agentTarget]) {
      if (target.isEnabled && !target.isResolved) {
        LogHelper.error(
          target.resolutionError ||
            `The LLM target "${target.label}" is not resolved.`
        )

        return false
      }
    }

    if (!workflowTarget.isEnabled && !agentTarget.isEnabled) {
      this.disposeCurrentProviders()
      this.workflowLLMProvider = undefined
      this.agentLLMProvider = undefined
      this.workflowLLMProviderTargetLabel = null
      this.agentLLMProviderTargetLabel = null

      LogHelper.title('LLM Provider')
      LogHelper.warning(
        'No LLM is enabled. I’ll start without AI responses until you enable local AI or configure an online provider.'
      )

      return false
    }

    const configuredProviders = new Set<LLMProviders>(
      [workflowTarget, agentTarget]
        .filter((target) => target.isEnabled && target.provider)
        .map((target) => target.provider as LLMProviders)
    )

    for (const providerName of configuredProviders) {
      if (!Object.values(LLMProviders).includes(providerName)) {
        LogHelper.error(
          `The LLM provider "${providerName}" does not exist or is not yet supported`
        )

        return false
      }
    }

    const shouldShareLocalProvider = this.shouldShareLocalProviderInstance(
      workflowTarget,
      agentTarget
    )

    // Onboarding already loaded the selected weights. Recheck the native
    // server in case it stopped or another profile loaded a different model.
    if (options?.reuseLocal && shouldShareLocalProvider &&
        workflowTarget.provider === LLMProviders.LlamaCPP &&
        this.workflowLLMProvider === this.agentLLMProvider &&
        this.workflowLLMProvider?.modelName === workflowTarget.model &&
        this.workflowLLMProvider.boot) {
      await this.workflowLLMProvider.boot()
      return true
    }

    this.dispose()

    try {
      this.workflowLLMProvider = workflowTarget.isEnabled
        ? await this.createProvider(workflowTarget)
        : undefined
      this.agentLLMProvider = shouldShareLocalProvider
        ? this.workflowLLMProvider
        : agentTarget.isEnabled
          ? await this.createProvider(agentTarget)
          : undefined
    } catch (error) {
      // Account reconnection must remain available even when model creation fails.
      this.dispose()
      this.lastProviderErrorMessage = StringHelper.redactSecrets(
        error instanceof Error
          ? error.message
          : 'The LLM provider could not be initialized.'
      )
      LogHelper.error(this.lastProviderErrorMessage)

      return false
    }

    this.workflowLLMProviderTargetLabel = workflowTarget.isEnabled
      ? workflowTarget.label
      : null
    this.agentLLMProviderTargetLabel = agentTarget.isEnabled
      ? agentTarget.label
      : null

    try {
      await this.bootLocalServerProviders()
    } catch (error) {
      if (
        workflowTarget.provider === LLMProviders.LlamaCPP ||
        agentTarget.provider === LLMProviders.LlamaCPP
      ) {
        this.llamaCPPServerBootErrorMessage =
          error instanceof Error ? error.message : String(error)
      }

      throw error
    }

    LogHelper.title('LLM Provider')
    const routingMode = CONFIG_STATE.getRoutingModeState().getRoutingMode()
    const llmDisplay = getRoutingModeLLMDisplay(
      routingMode,
      workflowTarget,
      agentTarget
    )
    LogHelper.success(`Initialized ${llmDisplay.heading.toLowerCase()} ${llmDisplay.value}`)

    return true
  }

  /**
   * Retires provider bindings while allowing their current responses to finish.
   */
  public dispose(): void {
    this.disposeCurrentProviders()
    this.workflowLLMProvider = undefined
    this.agentLLMProvider = undefined
    this.workflowLLMProviderTargetLabel = null
    this.agentLLMProviderTargetLabel = null
  }

  private async createProvider(target: ResolvedLLMTarget): Promise<Provider> {
    const accountCredentials = target.provider
      ? await getModelAccountCredentials(target.provider) : null

    if (accountCredentials?.['auth_kind'] === 'claude_code') {
      // The linked account selects Anthropic's CLI adapter rather than its API client.
      const { default: AnthropicClaudeCodeAdapter } = await import(
        './llm-providers/anthropic/anthropic-claude-code-adapter'
      )

      return new AnthropicClaudeCodeAdapter(target, accountCredentials)
    }

    return loadProvider({ ...target, accountCredentials: accountCredentials || undefined })
  }

  private disposeCurrentProviders(): void {
    const providers = new Set([
      this.workflowLLMProvider,
      this.agentLLMProvider,
      ...this.sessionLLMProviders.values()
    ])

    for (const provider of providers) {
      if (!provider) {
        continue
      }

      this.retireProvider(provider)
    }

    this.sessionLLMProviders.clear()
  }

  /**
   * A session can still hold a client authenticated with the previous account.
   * Leave unrelated providers (especially loaded local weights) running.
   */
  public retireSessionProviders(provider: string): void {
    for (const [key, client] of this.sessionLLMProviders) {
      if (key.startsWith(`${provider}/`)) {
        this.sessionLLMProviders.delete(key)
        this.retireProvider(client)
      }
    }
  }

  private retireProvider(provider: Provider): void {
    const active = this.activeCompletions.get(provider)
    if (active?.size) {
      // Runtime refresh retires the binding without interrupting its responses.
      void Promise.allSettled([...active]).then(() => provider.dispose?.())
    } else {
      provider.dispose?.()
    }
  }

  private async bootLocalServerProviders(): Promise<void> {
    const providers = new Set([
      this.workflowLLMProvider,
      this.agentLLMProvider
    ])

    for (const provider of providers) {
      await provider?.boot?.()
    }
  }

  private getProviderNameForDuty(dutyType: LLMDuties | null): LLMProviders {
    const providerName = this.getTargetForDuty(dutyType).provider

    if (!providerName) {
      throw new InferenceDiagnosticError(LLM_PROVIDER_NOT_READY_MESSAGE, 'provider_unavailable')
    }

    return providerName
  }

  private getTargetForDuty(dutyType: LLMDuties | null): ResolvedLLMTarget {
    const modelState = CONFIG_STATE.getModelState()

    return dutyType === LLMDuties.ReAct
      ? modelState.getAgentTarget()
      : modelState.getWorkflowTarget()
  }

  private getProviderForDuty(dutyType: LLMDuties | null): Provider | undefined {
    return dutyType === LLMDuties.ReAct
      ? this.agentLLMProvider
      : this.workflowLLMProvider
  }

  private getProviderTargetLabelForDuty(dutyType: LLMDuties | null): string | null {
    return dutyType === LLMDuties.ReAct
      ? this.agentLLMProviderTargetLabel
      : this.workflowLLMProviderTargetLabel
  }

  private getSessionProviderCacheKey(
    dutyType: LLMDuties | null,
    target: ResolvedLLMTarget
  ): string {
    return `${target.label}:${dutyType || 'workflow'}`
  }

  private async resolveProviderForDuty(
    dutyType: LLMDuties | null
  ): Promise<Provider | undefined> {
    return runTurnPhase(TurnPhase.Provider, () => this.resolveDutyProvider(dutyType))
  }

  private async resolveDutyProvider(
    dutyType: LLMDuties | null
  ): Promise<Provider | undefined> {
    const target = this.getTargetForDuty(dutyType)

    if (this.getProviderTargetLabelForDuty(dutyType) === target.label) {
      return this.getProviderForDuty(dutyType)
    }

    if (!target.isEnabled || !target.isResolved) {
      return undefined
    }

    const cacheKey = this.getSessionProviderCacheKey(dutyType, target)
    const cachedProvider = this.sessionLLMProviders.get(cacheKey)

    if (cachedProvider) {
      return cachedProvider
    }

    try {
      const provider = await this.createProvider(target)

      await provider.boot?.()
      this.sessionLLMProviders.set(cacheKey, provider)

      return provider
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw error
      }

      const code = classifyInferenceFailure(error, undefined, getConnectionErrorCode(error))
      const message = error instanceof Error ? error.message : String(error)

      throw new InferenceDiagnosticError(message, code ?? 'provider_startup', {
        cause: error,
        ...(target.provider ? { inference: getPublicModel(target.provider, target.model) } : {})
      })
    }
  }

  private getUnavailableProviderMessage(target: ResolvedLLMTarget): string {
    if (!target.isEnabled) {
      return NO_LLM_ENABLED_MESSAGE
    }

    if (!target.isResolved) {
      return (
        target.resolutionError ||
        'The configured LLM target is not resolved yet.'
      )
    }

    return LLM_PROVIDER_NOT_READY_MESSAGE
  }

  private shouldShareLocalProviderInstance(
    workflowTarget: ResolvedLLMTarget,
    agentTarget: ResolvedLLMTarget
  ): boolean {
    const workflowIsLocal = workflowTarget.provider
      ? LOCAL_SERVER_PROVIDERS.has(workflowTarget.provider)
      : false
    const agentIsLocal = agentTarget.provider
      ? LOCAL_SERVER_PROVIDERS.has(agentTarget.provider)
      : false

    if (!workflowIsLocal || !agentIsLocal) {
      return false
    }

    if (workflowTarget.provider !== agentTarget.provider) {
      throw new Error(
        `Workflow and agent local providers must match. Received workflow="${workflowTarget.provider}" and agent="${agentTarget.provider}".`
      )
    }

    if (workflowTarget.model !== agentTarget.model) {
      throw new Error(
        `Workflow and agent local models must match for provider "${workflowTarget.provider}". Received workflow="${workflowTarget.model}" and agent="${agentTarget.model}".`
      )
    }

    return true
  }

  /**
   * Apply the existing completion display cleanup.
   */
  public cleanUpResult(str: string): string {
    return cleanUpResult(str)
  }

  /**
   * Restores portable evidence before budgeting a changed agent connection.
   */
  public async prepareAgentTranscript(
    transcript: AgentToolTranscriptMessage[]
  ): Promise<AgentToolTranscriptMessage[]> {
    const provider = await this.resolveProviderForDuty(LLMDuties.ReAct)

    return restoreCompactionSources(
      transcript,
      provider?.compactionBinding ?? null
    )
  }

  /**
   * Run the completion inference
   */
  public async prompt(
    promptOrChatHistory: PromptOrChatHistory,
    completionParams: CompletionParams
  ): Promise<CompletionResult | null> {
    completionParams.cancellationSignal?.throwIfAborted()
    completionParams.dutyType = completionParams.dutyType ?? null
    const { providerName, provider } = await runTurnPhase(TurnPhase.Provider, async () => ({
      providerName: this.getProviderNameForDuty(completionParams.dutyType),
      provider: await this.resolveDutyProvider(completionParams.dutyType)
    }))
    completionParams.cancellationSignal?.throwIfAborted()
    const trackProviderErrors = completionParams.trackProviderErrors !== false
    if (trackProviderErrors) {
      this.lastProviderErrorMessage = null
    }

    this.promptSequence += 1
    const measureExecutionTimeLabel =
      `Inference time for "${completionParams.dutyType}" duty #${this.promptSequence}`

    LogHelper.title('LLM Provider')
    LogHelper.info(`Using "${providerName}" provider for completion...`)
    LogHelper.time(measureExecutionTimeLabel)

    if (!provider) {
      const target = this.getTargetForDuty(completionParams.dutyType)
      const unavailableProviderMessage =
        this.getUnavailableProviderMessage(target)

      LogHelper.error(unavailableProviderMessage)

      if (trackProviderErrors) {
        this.lastProviderErrorMessage = unavailableProviderMessage
      }

      return null
    }

    if (Array.isArray(promptOrChatHistory)) {
      promptOrChatHistory = restoreCompactionSources(
        promptOrChatHistory,
        provider.compactionBinding ?? null
      )
    }

    prepareCompletionRequest(
      completionParams,
      providerName,
      this.getTargetForDuty(completionParams.dutyType)
    )

    const completion = trackInferenceUsage(
      {
        provider: providerName,
        model: provider.modelName ||
          this.getTargetForDuty(completionParams.dutyType).model,
        purpose: completionParams.usagePurpose || getActiveInferencePurpose() ||
          completionParams.dutyType || LLMDuties.Inference
      },
      async () => {
        let release = provider.acquireInference
          ? await provider.acquireInference(completionParams)
          : undefined

        try {
          return await runCompletionAttempt(
            provider,
            providerName,
            promptOrChatHistory,
            completionParams,
            measureExecutionTimeLabel,
            (params) => {
              // Retries re-enter scheduling so a background retry cannot hold the
              // slot while waiting behind a newly arrived foreground turn.
              release?.()
              release = undefined
              return this.prompt(promptOrChatHistory, params)
            },
            (message, preserveExisting) => {
              if (!preserveExisting || !this.lastProviderErrorMessage) {
                this.lastProviderErrorMessage = message
              }
            }
          )
        } finally {
          release?.()
        }
      }
    )

    const active = this.activeCompletions.get(provider) ?? new Set<Promise<CompletionResult | null>>()
    this.activeCompletions.set(provider, active)
    active.add(completion)

    try {
      return await completion
    } finally {
      active.delete(completion)
      if (active.size === 0) {
        this.activeCompletions.delete(provider)
      }
    }
  }
}
