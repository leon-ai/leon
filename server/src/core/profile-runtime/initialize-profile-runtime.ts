import { PROFILE_RUNTIME_MANAGER } from '@/core/profile-runtime/profile-runtime-manager'
import { CONFIG_STATE } from '@/core/config-states/config-state'
import {
  getActiveConversationSessionId,
  runWithConversationSession
} from '@/core/session-manager/session-context'

/**
 * Reload profile model services after a model or account changes.
 */
export async function refreshActiveProfileLLMRuntime(options?: { reuseLocal?: boolean }): Promise<boolean> {
  // A command's temporary session model must not become the profile default.
  return runWithConversationSession({
    sessionId: getActiveConversationSessionId() || ''
  }, async () => {
    const { LLM_PROVIDER, LLM_MANAGER, PULSE_MANAGER } = await import('@/core')
    const isProviderReady = await LLM_PROVIDER.init(options)

    if (isProviderReady) {
      await LLM_MANAGER.init()
      PULSE_MANAGER.start()
    }

    return isProviderReady
  })
}

/**
 * Initialize only the services required to accept agent turns for a profile.
 */
export async function ensureActiveProfileRuntime(): Promise<void> {
  await PROFILE_RUNTIME_MANAGER.ensureInitialized(async () => {
    const { LLM_MANAGER, LLM_PROVIDER, PULSE_MANAGER } = await import('@/core')
    const hasEnabledTarget = CONFIG_STATE.getModelState().hasEnabledTarget()

    if (!hasEnabledTarget) {
      return
    }

    if (!LLM_PROVIDER.isLLMProviderReady) {
      const isProviderReady = await LLM_PROVIDER.init()

      if (!isProviderReady) {
        return
      }
    }

    if (!LLM_MANAGER.isLLMEnabled) {
      await LLM_MANAGER.init()
    }
    PULSE_MANAGER.start()
  })
}
