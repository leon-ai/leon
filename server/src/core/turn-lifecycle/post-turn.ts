import { performance } from 'node:perf_hooks'
import type { AgentProgressMessage } from '@/core/llm-manager/agent-progress-contract'
import { createMemoryActivity } from '@/core/memory-manager/memory-activity'
import type { MemoryChange } from '@/core/llm-manager/memory-activity-contract'
import { MEMORY_MANAGER, SELF_MODEL_MANAGER, EXPERIENCE_MANAGER, POST_TURN_MAINTENANCE_QUEUE, PULSE_MANAGER } from '@/core'
import type { ExecutionRecord, FinalPhaseIntent } from '@/core/llm-manager/llm-duties/react-llm-duty/agent-types'
import { hasExperienceLearningEvidence } from '@/core/experience-manager/experience-manager'
import { readOwnerDocumentSync } from '@/core/context-manager/owner-profile'
import { syncOwnerProfileFromTurn } from '@/core/context-manager/owner-profile-sync'
import type { LLMDutyResult } from '@/core/llm-manager/llm-duty'
import { normalizeOwnerProfileToolExecutions } from './turn-result'
import { OWNER_PROFILE_SYNC_TASK, type PostTurnMaintenanceTaskPreparer } from './post-turn-maintenance-queue'
import { MEMORY_EXTRACTION_MAX_BATCH_TURNS } from '@/constants'
import { getTurnTimingContext, TurnStage } from '@/core/turn-lifecycle/observability/timing'

export interface CompletedAgentTurn {
  onActivity?: (activity: AgentProgressMessage) => void
  sessionId: string
  responseId?: string
  query: string
  result: LLMDutyResult | null
}

/**
 * Start a verified rewrite on the profile's serial maintenance queue. A later
 * tool result may supplement this turn only while its profile is still current.
 */
export function startOwnerProfileSync(query: string, ownerInputId?: string): (
  output: string, tools: ReturnType<typeof normalizeOwnerProfileToolExecutions>
) => void {
  let verifiedDocument: string | undefined
  let needsTurnEvidence: boolean | undefined

  if (query.trim()) {
    POST_TURN_MAINTENANCE_QUEUE.enqueue(OWNER_PROFILE_SYNC_TASK, async () => {
      const result = await syncOwnerProfileFromTurn(query, '')
      needsTurnEvidence = result.outcome === 'failed' || result.outcome === 'skipped'
      verifiedDocument = readOwnerDocumentSync()
      return result
    }, TurnStage.PreTurn, ownerInputId)
  } else {
    verifiedDocument = readOwnerDocumentSync()
  }

  return (output, tools) => {
    if (tools.length === 0 && needsTurnEvidence === false) {
      return
    }
    POST_TURN_MAINTENANCE_QUEUE.enqueue(OWNER_PROFILE_SYNC_TASK, () => {
      if (tools.length === 0 && !needsTurnEvidence) {
        return { outcome: 'skipped' }
      }
      if (verifiedDocument === undefined || verifiedDocument !== readOwnerDocumentSync()) {
        return { outcome: 'skipped', reason: 'document-changed' }
      }
      return syncOwnerProfileFromTurn(query, output, tools)
    })
  }
}

/**
 * Defers compaction eligibility and model work off the foreground execution stack.
 * Standalone agent duties retain the same maintenance contract as hosted turns.
 */
export function scheduleHistoryCompaction(prepare: PostTurnMaintenanceTaskPreparer): void {
  POST_TURN_MAINTENANCE_QUEUE.enqueueIfNeeded('agent history compaction', prepare)
}

/**
 * Schedules owner-turn maintenance after the answer has been persisted and delivered.
 * Explicit memory mutations must not be repeated by automatic extraction.
 */
export function schedulePostTurn(
  { sessionId, responseId, query, result, onActivity }: CompletedAgentTurn,
  supplementProfile: ReturnType<typeof startOwnerProfileSync>
): void {
  const output = result?.output as unknown
  if (typeof output !== 'string' || !output.trim()) {
    return
  }

  const sentAt = Date.now()
  const toolExecutions = normalizeOwnerProfileToolExecutions(result)
  const finalIntent = result?.data?.['finalIntent'] as FinalPhaseIntent | undefined

  const executions = (result?.data?.['executionHistory'] ?? []) as ExecutionRecord[]
  if (finalIntent === 'answer' && responseId) {
    POST_TURN_MAINTENANCE_QUEUE.enqueueIfNeeded('Pulse chat resolution', () =>
      PULSE_MANAGER.prepareChatResolution({ sessionId, responseId, query, answer: output, executions })
    )
  }

  if (finalIntent === 'answer' && hasExperienceLearningEvidence(executions)) {
    const workspace = typeof result?.data?.['workspace'] === 'string' ? result.data['workspace'] : process.cwd()
    POST_TURN_MAINTENANCE_QUEUE.enqueue('experience learning', () => EXPERIENCE_MANAGER.observeTurn({
      query, output, executions, workspace, ...(onActivity ? { onActivity } : {}), sourceRef: `session:${sessionId}:turn:${sentAt}`
    }))
  }

  POST_TURN_MAINTENANCE_QUEUE.enqueue('turn memory observation', () => MEMORY_MANAGER.observeTurn({
    userMessage: query,
    assistantMessage: output,
    sentAt,
    route: 'react',
    toolExecutions
  }))
  POST_TURN_MAINTENANCE_QUEUE.enqueue('react self-model reflection', () => SELF_MODEL_MANAGER.observeTurn({
    userMessage: query,
    assistantMessage: output,
    sentAt,
    route: 'react',
    finalIntent: finalIntent ?? 'answer',
    routineLookup: result?.data?.['routineLookup'] === true,
    toolExecutions
  }))

  if (result?.data?.['hasExplicitMemoryWrite'] === true) {
    if (toolExecutions.length > 0) {
      supplementProfile(output, toolExecutions)
    }
  } else if (finalIntent !== 'cancelled' && finalIntent !== 'error') {
    const changes: MemoryChange[] = []
    POST_TURN_MAINTENANCE_QUEUE.enqueueBatch('memory extraction', {
      changes, onActivity, onMemoryChange: (change: MemoryChange) => changes.push(change),
      userMessage: query, assistantMessage: output, sentAt, toolExecutions, supplementProfile,
      sourceRef: `session:${sessionId}:turn:${getTurnTimingContext()?.turnId ?? sentAt}`
    }, MEMORY_EXTRACTION_MAX_BATCH_TURNS, async (turns) => {
      const startedAt = Date.now()
      const extractionStartedAt = performance.now()
      const savedCounts = await MEMORY_MANAGER.saveMemoryCandidatesFromTurns(turns)
      const durationMs = performance.now() - extractionStartedAt
      for (const [index, turn] of turns.entries()) {
        const actions = new Set(turn.changes.map((change) => change.action))
        for (const action of actions) {
          turn.onActivity?.(createMemoryActivity(
            `${turn.sourceRef}:${action}`, action,
            turn.changes.filter((change) => change.action === action).map((change) => change.entry),
            startedAt, turns.length === 1 && actions.size === 1 ? durationMs : undefined
          ))
        }
        if ((savedCounts[index] ?? 0) > 0) {
          turn.supplementProfile(turn.assistantMessage, [])
        }
      }
    })
  }
}
