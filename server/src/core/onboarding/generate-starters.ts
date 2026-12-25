import { STARTER_TIMEOUT_MS } from '@@/bridges/runtime/contracts/onboarding'
import { LLM_PROVIDER } from '@/core'
import { InferencePurpose, LLMDuties } from '../llm-manager/inference-contract'
import { LogHelper } from '@/helpers/log-helper'
import { classifyRequestFailure } from '@/helpers/request-failure'
import type { SESSION_SCHEMA, STARTER_SCHEMA } from './starters'

/**
 * Bound optional suggestions independently of owner turns. Keep private input and output out of diagnostics.
 */
export async function generateStarters(
  input: object,
  systemPrompt: string,
  data: typeof STARTER_SCHEMA | typeof SESSION_SCHEMA,
  maxTokens: number,
  signal: AbortSignal
): Promise<unknown> {
  const timeout = AbortSignal.timeout(STARTER_TIMEOUT_MS)
  const cancellationSignal = AbortSignal.any([signal, timeout])

  try {
    const result = await LLM_PROVIDER.prompt(JSON.stringify(input), {
      dutyType: LLMDuties.Inference, usagePurpose: InferencePurpose.OwnerProfile,
      systemPrompt, data, maxTokens,
      disableThinking: true, shouldStream: false, maxRetries: 0, trackProviderErrors: false,
      timeout: STARTER_TIMEOUT_MS, cancellationSignal
    })
    cancellationSignal.throwIfAborted()

    return result?.output
  } catch (error) {
    const outcome = timeout.aborted ? 'timeout' : signal.aborted ? 'cancelled' : classifyRequestFailure(error)
    LogHelper.debug('Suggestions | outcome=' + outcome)
    return undefined
  }
}
