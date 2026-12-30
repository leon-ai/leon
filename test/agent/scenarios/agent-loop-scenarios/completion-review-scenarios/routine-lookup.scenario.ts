import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

import type { RealAgentScenario } from '../../../e2e/run-agent-provider-scenario'
import { scenarioWeather, slowFirstTool } from '../../scenario-fixture'

const scenario: RealAgentScenario = {
  toolResult: slowFirstTool(scenarioWeather),
  async run() {
    const { runAgent } = await import('@/core/http-server/http-plugins/leon-services/agent-service')
    const { CONVERSATION_SESSION_MANAGER } = await import('@/core/session-manager')
    const { TurnPhase } = await import('@/core/turn-lifecycle/observability/timing-contract')
    const { POST_TURN_MAINTENANCE_QUEUE } = await import('@/core')

    const result = await runAgent({
      session_id: CONVERSATION_SESSION_MANAGER.createSession().id,
      request_id: randomUUID(),
      query: 'Check the current weather in Haarlem, Netherlands. Give me the temperature and conditions in one short sentence.'
    })
    await POST_TURN_MAINTENANCE_QUEUE.whenIdle()

    const timings = result.response_trace.timings ?? []

    assert.equal(result.final_intent, 'answer')
    assert.match(result.answer, /18/)
    assert.equal(result.tool_calls.length, 1)
    assert.ok(timings.some((timing) => timing.kind === 'inference'))
    assert.ok(!timings.some((timing) => timing.goal === TurnPhase.Review))

    return { answer: result.answer, timings }
  }
}

export default scenario
