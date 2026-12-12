import { LogHelper } from '@/helpers/log-helper'
import type { ProviderPolicy } from '../provider-policy'

const LEADING_EMPTY_THINKING_BLOCK_PATTERN = /^(?:\s*<think>\s*<\/think>)+\s*/i

export const llamaCPPPolicy: ProviderPolicy = {
  prepareTools(params) {
    if (typeof params.toolChoice !== 'string') {
      params.toolChoice = 'required'
      LogHelper.title('LLM Provider')
      LogHelper.debug('llama.cpp compatibility: converted named tool_choice to "required".')
    }

    if (params.toolChoice !== 'auto' && !params.disableThinking) {
      params.disableThinking = true
      LogHelper.title('LLM Provider')
      LogHelper.debug('llama.cpp compatibility: disabled thinking because tool_choice is forced.')
    }
  },
  cleanOutput(text, params) {
    // Some templates leave empty reasoning blocks with thinking disabled.
    return params.disableThinking ? text.replace(LEADING_EMPTY_THINKING_BLOCK_PATTERN, '') : text
  }
}
