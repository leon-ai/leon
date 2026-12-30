import assert from 'node:assert/strict'
import type { RealAgentScenario } from '../../../e2e/run-agent-provider-scenario'
import { inScenarioWorkspace } from '../../scenario-fixture'

const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday']
const COUNTS = [29, 35, 43, 38, 31]

const scenario: RealAgentScenario = {
  async run(context) {
    return inScenarioWorkspace(context.profilePath, async () => {
      const { CONVERSATION_REPOSITORY } = await import('@/core/session-manager/conversation-repository')
      const series = DAYS.map((day, index) => `${day} ${COUNTS[index]}`).join(', ')
      const turn = await context.runTurn(`Show attendance as an inline bar chart in weekday order with full day names. ${series}. Which day was busiest, and how many attended?`)
      assert.match(turn.output, /Wednesday/i)
      assert.match(turn.output, /\b43\b/)
      assert.ok(turn.responseTrace.id)
      const message = CONVERSATION_REPOSITORY.readMessage(turn.sessionId, turn.responseTrace.id)
      const nodes = message?.answerParts?.flatMap((part) =>
        part.kind === 'ui' && part.surface.status === 'ready' ? Object.values(part.surface.spec.elements) : [])
      const chart = nodes?.find((node) => node.type === 'Chart')
      assert.ok(chart && chart.type === 'Chart')
      assert.equal(chart.props.kind, 'bar')
      assert.deepEqual(chart.props.categories, DAYS)
      assert.deepEqual(chart.props.series.map((item) => item.values), [COUNTS])
      return { turn }
    })
  }
}

export default scenario
