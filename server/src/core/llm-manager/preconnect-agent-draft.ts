import { CONFIG_MANAGER } from '@/config'
import { getActiveProfileName } from '@/core/profile-runtime/profile-context'
import { loadProvider } from './load-provider'
import type { ResolvedLLMTarget } from './llm-routing'

/**
 * Uses the selected adapter's endpoint without booting a model or refreshing
 * account credentials before the owner submits the draft.
 */
export async function preconnectAgentDraft(target: ResolvedLLMTarget, sessionId: string): Promise<void> {
  if (!target.provider || !target.isEnabled || !target.isResolved || target.isLocal) {
    return
  }

  const accountId = CONFIG_MANAGER.getProviderConfig(target.provider)?.account
  let accountCredentials: ResolvedLLMTarget['accountCredentials']
  if (accountId) {
    const { MODEL_ACCOUNT_STORE } = await import('./llm-accounts')
    const credentials = await MODEL_ACCOUNT_STORE.getCredentials(accountId, getActiveProfileName(), false, false)
    if (!credentials || credentials['auth_kind'] === 'claude_code') {
      return
    }

    accountCredentials = { ...credentials, account_id: accountId }
  } else if (!CONFIG_MANAGER.getProviderAPIKey(target.provider)) {
    return
  }

  const provider = await loadProvider({ ...target, accountCredentials })
  try {
    await provider.preconnectDraft?.(sessionId)
  } finally {
    provider.dispose?.()
  }
}
