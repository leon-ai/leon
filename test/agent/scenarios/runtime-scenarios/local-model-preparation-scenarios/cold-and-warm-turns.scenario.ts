import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

import type { RealAgentScenario } from '../../../e2e/run-agent-provider-scenario'
import type { HTTPPluginAgentEvent } from '@/core/http-server/http-plugins/types'
import type { InferenceActivity } from '@/core/turn-lifecycle/observability/timing-contract'

const scenario: RealAgentScenario = {
  startWithColdProvider: true,
  async run() {
    const { CONFIG_STATE } = await import('@/core/config-states/config-state')
    const { LLMProviders } = await import('@/core/llm-manager/types')
    if (CONFIG_STATE.getModelState().getAgentTarget().provider !== LLMProviders.LlamaCPP) {
      return { applicable: false, reason: 'Requires a managed local llama.cpp model.' }
    }

    const { runAgent } = await import('@/core/http-server/http-plugins/leon-services/agent-service')
    const { subscribeAgentEvents } = await import('@/core/http-server/http-plugins/leon-services/agent-event-channel')
    const { CONVERSATION_SESSION_MANAGER } = await import('@/core/session-manager')
    const { CONVERSATION_REPOSITORY } = await import('@/core/session-manager/conversation-repository')
    const { POST_TURN_MAINTENANCE_QUEUE } = await import('@/core')
    const { TurnPhase } = await import('@/core/turn-lifecycle/observability/timing-contract')
    const sessionId = CONVERSATION_SESSION_MANAGER.createSession().id
    const cursor = CONVERSATION_REPOSITORY.getReplayBounds().latest
    const events: HTTPPluginAgentEvent[] = []
    const unsubscribe = await subscribeAgentEvents(
      { session_id: sessionId, after_sequence: cursor }, (event) => events.push(event)
    )

    try {
      const coldTurnId = randomUUID()
      const cold = await runAgent({ session_id: sessionId, request_id: coldTurnId,
        query: 'Reply with one sentence confirming you are ready.' })
      assert.equal(cold.final_intent, 'answer')
      assert.ok(cold.answer.trim())

      const coldProgress = events.filter((event) => event.turn_id === coldTurnId && event.type === 'inference_activity')
        .map((event) => ({ sequence: event.sequence, activity: event.data['activity'] as InferenceActivity }))
        .filter(({ activity }) => activity.goal === TurnPhase.ModelLoad)
      const first = coldProgress[0]
      const last = coldProgress.at(-1)
      assert.equal(first?.activity.outcome, 'started')
      assert.ok(last)
      assert.equal(last.activity.outcome, 'completed')
      assert.equal(last.activity.percentage, 100)
      assert.equal(new Set(coldProgress.map(({ activity }) => activity.id)).size, 1)
      assert.ok(last.sequence < events.find((event) => event.turn_id === coldTurnId && event.type === 'final_answer')!.sequence)
      assert.ok(cold.response_trace.timings?.some((timing) => timing.id === last.activity.id && timing.percentage === 100))

      const warmTurnId = randomUUID()
      const warm = await runAgent({ session_id: sessionId, request_id: warmTurnId,
        query: 'Reply with one sentence confirming you received my follow-up.' })
      assert.equal(warm.final_intent, 'answer')
      assert.ok(warm.answer.trim())
      assert.ok(!events.some((event) => event.turn_id === warmTurnId && event.type === 'inference_activity' &&
        (event.data['activity'] as InferenceActivity).goal === TurnPhase.ModelLoad))

      return { sessionId, coldTurnId, warmTurnId,
        loadPercentages: coldProgress.flatMap(({ activity }) => activity.percentage ?? []),
        promptProgress: events.filter((event) => event.type === 'inference_activity')
          .map((event) => event.data['activity'] as InferenceActivity)
          .filter((activity) => activity.goal === TurnPhase.PromptProcessing) }
    } finally {
      unsubscribe()
      await POST_TURN_MAINTENANCE_QUEUE.whenIdle()
    }
  }
}

export default scenario
