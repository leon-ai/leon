import { randomUUID } from 'node:crypto'

import { POST_TURN_MAINTENANCE_QUEUE } from '@/core'
import { getActiveProfileName } from '@/core/profile-runtime/profile-context'
import { CONVERSATION_REPOSITORY } from '@/core/session-manager/conversation-repository'
import { runWithConversationSession } from '@/core/session-manager/session-context'
import { OWNER_PROFILE_SYNC_TASK } from '@/core/turn-lifecycle/post-turn-maintenance-queue'
import { recordMaintenanceEvent, runWithTurnTiming, TurnStage } from '@/core/turn-lifecycle/observability/timing'

import { OWNER_PROFILE_SECTIONS, readOwnerProfileSync } from './owner-profile'
import { syncOwnerProfileFromTurn } from './owner-profile-sync'

type OwnerProfileUpdateResult =
  | { success: true, changed: boolean, sections: Record<string, string[]> }
  | { success: false, message: string, reason?: string }

/**
 * Apply a disclosure from the current conversation and return the verified sections
 * to the requesting agent. An empty section communicates removal of its last fact.
 */
export async function updateOwnerProfileFromMessage(
  sessionId: string, evidence: string, turnId?: string, signal?: AbortSignal
): Promise<OwnerProfileUpdateResult> {
  const quote = evidence.trim()
  const profileName = getActiveProfileName()

  return POST_TURN_MAINTENANCE_QUEUE.runOwnerProfileUpdate(async () => {
    signal?.throwIfAborted()
    const messages = CONVERSATION_REPOSITORY.readUnansweredOwnerMessages(sessionId)
    const source = messages.find((input) => quote && input.message.includes(quote))

    if (!source) {
      return { success: false, message: 'I need an exact quote from an owner message in this turn.' }
    }

    const context = {
      turnId: turnId ?? source.id,
      stage: TurnStage.AgentLoop,
      taskId: randomUUID(),
      task: OWNER_PROFILE_SYNC_TASK
    }

    return runWithConversationSession({ sessionId }, () => runWithTurnTiming(context.turnId, sessionId, async () => {
      // Preserve attribution, negation and later corrections when several inputs arrive in one turn.
      const ownerInput = messages.map(({ message }) => message).join('\n\n')
      const before = readOwnerProfileSync()
      const result = await syncOwnerProfileFromTurn(ownerInput, '', signal)
      await recordMaintenanceEvent(context, profileName, sessionId, result.outcome, result)

      if (result.outcome === 'failed' || result.outcome === 'rejected' || result.reason) {
        return {
          success: false,
          message: 'I could not apply this profile update.',
          ...(result.reason ? { reason: result.reason } : {})
        }
      }

      const after = readOwnerProfileSync()
      const sections = Object.fromEntries(OWNER_PROFILE_SECTIONS
        .filter(({ key }) => JSON.stringify(before[key]) !== JSON.stringify(after[key]))
        .map(({ key, title }) => [title, after[key]]))

      return { success: true, changed: result.profileChanged || result.contextChanged, sections }
    }, context))
  })
}
