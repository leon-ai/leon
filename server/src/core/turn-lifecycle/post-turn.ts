import { performance } from 'node:perf_hooks'
import type { AgentProgressMessage } from '@/core/llm-manager/agent-progress-contract'
import { createMemoryActivity } from '@/core/memory-manager/memory-activity'
import type { MemoryChange } from '@/core/llm-manager/memory-activity-contract'
import { MEMORY_MANAGER, SELF_MODEL_MANAGER, EXPERIENCE_MANAGER, POST_TURN_MAINTENANCE_QUEUE, PULSE_MANAGER } from '@/core'
import type { ExecutionRecord, FinalPhaseIntent } from '@/core/llm-manager/llm-duties/react-llm-duty/agent-types'
import { hasExperienceLearningEvidence } from '@/core/experience-manager/experience-manager'
import { MEMORY_WRITE } from '@/core/llm-manager/llm-duties/react-llm-duty/agent-constants'
import { asRecord, isMemoryMutation, parseToolCallArguments } from '@/core/llm-manager/llm-duties/react-llm-duty/agent-utils'
import { buildQueryTokenSet } from '@/core/memory-manager/qmd/qmd-retrieval'
import type { LLMDutyResult } from '@/core/llm-manager/llm-duty'
import { normalizeOwnerProfileToolExecutions } from './turn-result'
import type { PostTurnMaintenanceTaskPreparer } from './post-turn-maintenance-queue'
import { MEMORY_EXTRACTION_MAX_BATCH_TURNS } from '@/constants'
import { getTurnTimingContext } from '@/core/turn-lifecycle/observability/timing'

export interface CompletedAgentTurn {
  onActivity?: (activity: AgentProgressMessage) => void
  sessionId: string
  responseId?: string
  query: string
  result: LLMDutyResult | null
}

/**
 * Defers compaction eligibility and model work off the foreground execution stack.
 * Standalone agent duties retain the same maintenance contract as hosted turns.
 */
export function scheduleHistoryCompaction(prepare: PostTurnMaintenanceTaskPreparer): void {
  POST_TURN_MAINTENANCE_QUEUE.enqueueIfNeeded('agent history compaction', prepare)
}

/**
 * A temporary save may cover only part of the owner's message. Keep the
 * original text for attribution, but accept durable evidence only outside
 * the saved quotes. Never replay removals, corrections or unknown edits.
 */
function getRemainingPersistentEvidence(query: string, executions: ExecutionRecord[]): string[] {
  const edits = executions.filter(isMemoryMutation)
  if (!edits.length) {
    return []
  }

  let parts = [query]
  for (const edit of edits) {
    if (edit.function !== MEMORY_WRITE || !edit.requestedToolInput) {
      return []
    }

    const input = parseToolCallArguments(edit.requestedToolInput)
    const options = asRecord(input?.['options'])
    const quote = options?.['evidence']
    if (options?.['scope'] !== 'temporary' || options['supersedesItemId'] ||
        typeof quote !== 'string' || !quote.trim()) {
      return []
    }

    const remaining = parts.flatMap((part) => part.split(quote))
    if (remaining.length !== parts.length + 1) {
      return []
    }

    parts = remaining
  }

  return parts.filter((part) => buildQueryTokenSet(part).size > 0)
}

/**
 * Schedules owner-turn maintenance after the answer has been persisted and delivered.
 */
export function schedulePostTurn(
  { sessionId, responseId, query, result, onActivity }: CompletedAgentTurn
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
    POST_TURN_MAINTENANCE_QUEUE.enqueueExperience(() => EXPERIENCE_MANAGER.observeTurn({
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

  const persistentEvidence = result?.data?.['hasExplicitMemoryWrite'] === true
    ? getRemainingPersistentEvidence(query, executions)
    : undefined
  if (persistentEvidence?.length !== 0 && finalIntent !== 'cancelled' && finalIntent !== 'error') {
    const changes: MemoryChange[] = []
    POST_TURN_MAINTENANCE_QUEUE.enqueueBatch('memory extraction', {
      changes, onActivity, onMemoryChange: (change: MemoryChange) => changes.push(change),
      userMessage: query, assistantMessage: output, sentAt, toolExecutions,
      ...(persistentEvidence ? { persistentEvidence } : {}),
      sourceRef: `session:${sessionId}:turn:${getTurnTimingContext()?.turnId ?? sentAt}`
    }, MEMORY_EXTRACTION_MAX_BATCH_TURNS, async (turns) => {
      const startedAt = Date.now()
      const extractionStartedAt = performance.now()
      await MEMORY_MANAGER.saveMemoryCandidatesFromTurns(turns)
      const durationMs = performance.now() - extractionStartedAt
      for (const turn of turns) {
        const actions = new Set(turn.changes.map((change) => change.action))
        for (const action of actions) {
          turn.onActivity?.(createMemoryActivity(
            `${turn.sourceRef}:${action}`, action,
            turn.changes.filter((change) => change.action === action).map((change) => change.entry),
            startedAt, turns.length === 1 && actions.size === 1 ? durationMs : undefined
          ))
        }
      }
    })
  }

  // Make new facts available to follow-up chats before spending time on reflection.
  POST_TURN_MAINTENANCE_QUEUE.enqueue('react self-model reflection', () => SELF_MODEL_MANAGER.observeTurn({
    userMessage: query,
    assistantMessage: output,
    sentAt,
    route: 'react',
    finalIntent: finalIntent ?? 'answer',
    toolExecutions
  }))
}
