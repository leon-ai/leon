import { LLM_PROVIDER } from '@/core'
import { LLMDuties, type CompletionAttemptTiming, type InferencePurpose } from '@/core/llm-manager/types'

export interface InferenceOptions {
  prompt: string
  usagePurpose?: InferencePurpose
  systemPrompt?: string
  temperature?: number
  maxTokens?: number
  thoughtTokensBudget?: number
  jsonSchema?: Record<string, unknown>
  disableThinking?: boolean
  disableLocalThinking?: boolean
  reasoningMode?: 'off' | 'guarded' | 'on'
  trackProviderErrors?: boolean
  timeout?: number
  maxRetries?: number
  onAttempt?: (timing: CompletionAttemptTiming) => void
}

export interface InferenceResult {
  output: string
  finishReason?: string
  reasoning?: string
  usedInputTokens: number
  usedOutputTokens: number
  reasoningOutputTokens?: number
  effectiveMaxTokens?: number
  generationDurationMs?: number
  providerDecodeDurationMs?: number
  providerTokensPerSecond?: number
}

export async function runInference(
  options: InferenceOptions
): Promise<InferenceResult | null> {
  const completionParams = {
    dutyType: LLMDuties.Inference,
    ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    ...(options.maxRetries === undefined ? {} : { maxRetries: options.maxRetries }),
    ...(options.usagePurpose ? { usagePurpose: options.usagePurpose } : {}),
    systemPrompt: options.systemPrompt ?? '',
    ...(options.temperature !== undefined
      ? { temperature: options.temperature }
      : {}),
    ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
    ...(options.thoughtTokensBudget !== undefined
      ? { thoughtTokensBudget: options.thoughtTokensBudget }
      : {}),
    data: options.jsonSchema ?? null,
    ...(options.disableLocalThinking ? { disableLocalThinking: true } : {}),
    ...(options.disableThinking !== undefined
      ? { disableThinking: options.disableThinking }
      : {}),
    ...(options.reasoningMode !== undefined
      ? { reasoningMode: options.reasoningMode }
      : {}),
    ...(options.onAttempt ? { onAttempt: options.onAttempt } : {}),
    ...(options.trackProviderErrors !== undefined
      ? { trackProviderErrors: options.trackProviderErrors }
      : {})
  }
  const result = await LLM_PROVIDER.prompt(options.prompt, completionParams)

  if (!result) {
    return null
  }

  const inferenceResult: InferenceResult = {
    output: result.output,
    usedInputTokens: result.usedInputTokens,
    usedOutputTokens: result.usedOutputTokens,
    ...(result.accounting?.reasoningOutputTokens !== undefined
      ? { reasoningOutputTokens: result.accounting.reasoningOutputTokens } : {}),
    ...(result.effectiveMaxTokens !== undefined
      ? { effectiveMaxTokens: result.effectiveMaxTokens } : {})
  }

  if (result.finishReason !== undefined) {
    inferenceResult.finishReason = result.finishReason
  }
  if (result.reasoning !== undefined) {
    inferenceResult.reasoning = result.reasoning
  }
  if (result.generationDurationMs !== undefined) {
    inferenceResult.generationDurationMs = result.generationDurationMs
  }
  if (result.providerDecodeDurationMs !== undefined) {
    inferenceResult.providerDecodeDurationMs = result.providerDecodeDurationMs
  }
  if (result.providerTokensPerSecond !== undefined) {
    inferenceResult.providerTokensPerSecond = result.providerTokensPerSecond
  }

  return inferenceResult
}
