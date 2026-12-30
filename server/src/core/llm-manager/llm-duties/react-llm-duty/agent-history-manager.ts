import { createHash } from 'node:crypto'

import { CONVERSATION_LOGGER, LLM_PROVIDER } from '@/core'
import { isAuroraMode } from '@/core/aurora/agent-ui-contract'
import { CONFIG_STATE } from '@/core/config-states/config-state'
import {
  resolveAgentBudgetContextWindowTokens,
  resolveContextCompactionTriggerTokens,
  resolveOpenAINativeCompactionTriggerTokens
} from '@/core/llm-manager/model-context-windows'
import { getLLMModelCatalogEntry } from '@/core/llm-manager/llm-model-catalog'
import type { ContextUsageMetrics } from '@/core/llm-manager/llm-usage/context-usage'
import { restoreCompactionSources } from '@/core/llm-manager/provider-compaction'
import {
  LLMDuties,
  InferencePurpose,
  LLMProviders,
  type AgentToolTranscriptMessage,
  type OpenAITool
} from '@/core/llm-manager/types'
import { CONVERSATION_REPOSITORY } from '@/core/session-manager/conversation-repository'
import { getActiveConversationResponseId, getActiveConversationSessionId } from '@/core/session-manager/session-context'
import { getActiveProfileName } from '@/core/profile-runtime/profile-context'
import { publishAgentEvent } from '@/core/http-server/http-plugins/leon-services/agent-event-channel'
import type { PostTurnMaintenanceTask } from '@/core/turn-lifecycle/post-turn-maintenance-queue'
import { ConversationHistoryHelper } from '@/helpers/conversation-history-helper'
import type { MessageLog } from '@/types'
import { TurnPhase, type InferenceActivity } from '@/core/turn-lifecycle/observability/timing-contract'

import {
  AGENT_CONTINUATION_SUMMARY_MAX_TOKENS,
  AGENT_CONTINUATION_SUMMARY_SYSTEM_PROMPT,
  AGENT_CONTINUATION_SUMMARY_TIMEOUT_MS,
  TRUNCATED_COMPLETION_FINISH_REASONS
} from './agent-constants'
import { estimateAgentInputTokens, projectSettledAgentEvidence } from './agent-context-budget'
import { buildAgentContinuationTranscript } from './agent-loop-continuation'
import { buildAgentTranscriptHistory } from './agent-loop'
import { emitPlanWidget, widgetId } from './plan-widget'
import { AgentSessionState, type AgentConversationState } from './agent-session-state'

interface PreparedAgentHistory {
  messageLogs: MessageLog[]
  conversationState: AgentConversationState | null
}

interface HistoryCompactionOptions {
  systemPrompt: string
  tools: OpenAITool[]
  contextWindowTokens?: number | undefined
  contextTarget?: ContextUsageMetrics['contextTarget']
  usesChatGPTSubscription?: boolean
  nativeCompactionFailed?: boolean
  announce?: boolean
}

function hashHistory(messages: AgentToolTranscriptMessage[]): string {
  return createHash('sha256').update(JSON.stringify(messages)).digest('hex')
}

/**
 * Owns the reusable conversation transcript and its post-turn compaction.
 */
export class AgentHistoryManager {
  public constructor(private readonly sessionState: AgentSessionState) {}

  public async loadPreparedHistory(
    currentOwnerInput = ''
  ): Promise<PreparedAgentHistory> {
    const messageLogs = await this.loadHistoryLogs()

    return {
      messageLogs,
      conversationState: this.loadConversationState(
        buildAgentTranscriptHistory(messageLogs, currentOwnerInput)
      )
    }
  }

  /**
   * Reuses exact protocol history only while its visible conversation is intact.
   * Edited, removed or replaced chat messages invalidate the cached transcript.
   */
  private loadConversationState(
    history: AgentToolTranscriptMessage[]
  ): AgentConversationState | null {
    const store = this.sessionState.getConversationStore()
    const state = store?.load()
    if (!state) {
      return null
    }

    if (
      state.version !== 1 ||
      !Number.isInteger(state.historyLength) ||
      state.historyLength < 1 ||
      state.historyLength > history.length ||
      !Array.isArray(state.transcript) ||
      !state.transcript.length ||
      ![
        state.loadedToolkitIds,
        state.loadedFunctionNames,
        state.loadedToolNames,
        state.toolOrder
      ].every((values) =>
        Array.isArray(values) &&
        values.every((value) => typeof value === 'string')
      ) ||
      typeof state.planTracking !== 'boolean' ||
      (state.localFileTurn !== undefined && typeof state.localFileTurn !== 'boolean') ||
      (state.compactFileTools !== undefined && typeof state.compactFileTools !== 'boolean') ||
      (state.auroraMode !== undefined && !isAuroraMode(state.auroraMode)) ||
      state.historyHash !== hashHistory(history.slice(0, state.historyLength))
    ) {
      store?.save(null)
      return null
    }

    return {
      ...state,
      transcript: [...state.transcript, ...history.slice(state.historyLength)]
    }
  }

  /**
   * Keeps completed protocol exchanges for follow-ups without resuming task state.
   * The caller persists the final chat answer after this duty returns.
   */
  public async saveConversationState(
    state: Omit<AgentConversationState, 'version' | 'historyHash' | 'historyLength'>,
    answer: string,
    systemPrompt: string,
    tools: OpenAITool[]
  ): Promise<number | undefined> {
    const store = this.sessionState.getConversationStore()
    if (!store) {
      return undefined
    }

    const logs = await this.loadHistoryLogs()
    const history = [
      ...buildAgentTranscriptHistory(logs, ''),
      { role: 'assistant' as const, content: answer }
    ]

    const saved = store.save({
      ...state,
      version: 1,
      historyHash: hashHistory(history),
      historyLength: history.length
    })
    if (!saved) {
      return undefined
    }

    // Count the evidence a follow-up can reuse, including the accepted answer.
    return estimateAgentInputTokens(projectSettledAgentEvidence(state.transcript, true), systemPrompt, tools)
  }

  private async loadHistoryLogs(): Promise<MessageLog[]> {
    const logs = await CONVERSATION_LOGGER.loadContextWindow()

    return logs.filter((log) => ConversationHistoryHelper.isAddedToHistory(log))
  }

  /**
   * Compacts the saved model-facing transcript only when its next prompt is
   * approaching the active model's limit.
   */
  public prepareHistoryCompactionAfterAnswer({
    systemPrompt,
    tools,
    contextWindowTokens,
    contextTarget,
    usesChatGPTSubscription = false,
    nativeCompactionFailed = false,
    announce = true
  }: HistoryCompactionOptions): PostTurnMaintenanceTask | null {
    const { provider, model } = CONFIG_STATE.getModelState().getAgentTarget()
    const usesNativeCompaction = provider === LLMProviders.OpenAI &&
      !nativeCompactionFailed &&
      resolveOpenAINativeCompactionTriggerTokens(model, 0, usesChatGPTSubscription) !== undefined
    if (
      !provider ||
      usesNativeCompaction ||
      (contextTarget && (contextTarget.provider !== provider || contextTarget.model !== model))
    ) {
      return null
    }

    const store = this.sessionState.getConversationStore()
    const saved = store?.load()
    const responseId = getActiveConversationResponseId()
    if (!store || !saved?.transcript?.length || (responseId && saved.responseId !== responseId)) {
      return null
    }

    const transcript = projectSettledAgentEvidence(
      restoreCompactionSources(saved.transcript, null), true
    )
    const estimatedTokens = estimateAgentInputTokens(transcript, systemPrompt, tools)
    const threshold = resolveContextCompactionTriggerTokens(
      provider, model, usesChatGPTSubscription
        ? resolveAgentBudgetContextWindowTokens(provider, getLLMModelCatalogEntry(provider, model)?.codexDefaultContextWindowTokens)
        : contextWindowTokens
    )
    // A complete owner turn stays verbatim. Single-turn pressure is handled
    // by request admission and recovery.
    const ownerTurns = transcript.filter((message) => message.role === 'user' && !message.runtimeContext)
    if (estimatedTokens < threshold || ownerTurns.length < 2) {
      return null
    }

    return async () => {
      // Maintenance has its own identity and clock, outside the completed turn
      // and its execution plan. Updates retain their original display position.
      const id = widgetId('compaction')
      const startedAt = Date.now()
      const emit = (outcome: InferenceActivity['outcome']): void => {
        if (!announce) {
          return
        }
        const active = outcome === 'started'
        const completed = outcome === 'completed'
        emitPlanWidget([{
          label: active ? 'Compacting history...' : completed ? 'Compacted history'
            : outcome === 'skipped' ? 'History compaction skipped' : 'History compaction failed',
          status: active ? 'in_progress' : outcome === 'failed' ? 'error' : 'completed'
        }], null, id, true, null, {
          id, goal: TurnPhase.Compaction, startedAt,
          durationMs: active ? 0 : Date.now() - startedAt, outcome
        })
      }

      emit('started')
      try {
        const compacted = await buildAgentContinuationTranscript(
          transcript,
          async (history) => {
            const result = await LLM_PROVIDER.prompt(history, {
              dutyType: LLMDuties.ReAct,
              systemPrompt: AGENT_CONTINUATION_SUMMARY_SYSTEM_PROMPT,
              usagePurpose: InferencePurpose.ContextCompaction,
              temperature: 0,
              maxTokens: AGENT_CONTINUATION_SUMMARY_MAX_TOKENS,
              timeout: AGENT_CONTINUATION_SUMMARY_TIMEOUT_MS,
              maxRetries: 0,
              remoteProviderErrorRetries: 0,
              shouldStream: false,
              disableThinking: true,
              disableContextCompaction: true,
              trackProviderErrors: false
            })

            return typeof result?.output === 'string' &&
              !TRUNCATED_COMPLETION_FINISH_REASONS.has(String(result.finishReason ?? ''))
              ? result.output
              : null
          },
          undefined,
          true,
          undefined,
          true
        )

        if (estimateAgentInputTokens(compacted, systemPrompt, tools) >= estimatedTokens) {
          emit('failed')
          return { outcome: 'failed', reason: 'history-compaction-failed' }
        }

        // A newer turn or an edit can replace the transcript during inference.
        const activeTarget = CONFIG_STATE.getModelState().getAgentTarget()
        if (
          activeTarget.provider !== provider ||
          activeTarget.model !== model ||
          JSON.stringify(store.load()) !== JSON.stringify(saved)
        ) {
          emit('skipped')
          return { outcome: 'skipped', reason: 'conversation-changed' }
        }

        store.save({ ...saved, transcript: compacted })
        if (JSON.stringify(store.load()?.transcript) !== JSON.stringify(compacted)) {
          emit('failed')
          return { outcome: 'failed', reason: 'history-compaction-persistence-failed' }
        }

        const sessionId = getActiveConversationSessionId()
        if (sessionId && saved.responseId) {
          const tokens = estimateAgentInputTokens(projectSettledAgentEvidence(compacted, true), systemPrompt, tools)
          const messageId = CONVERSATION_REPOSITORY.updateSessionContextTokens(sessionId, saved.responseId, tokens)
          if (messageId) {
            publishAgentEvent(getActiveProfileName(), {
              session_id: sessionId, response_id: messageId, turn_id: null,
              type: 'metrics', data: { background: true, metrics: { sessionContextTokens: tokens } }
            })
          }
        }

        emit('completed')
        return { outcome: 'completed' }
      } catch (error) {
        emit('failed')
        throw error
      }
    }
  }
}
