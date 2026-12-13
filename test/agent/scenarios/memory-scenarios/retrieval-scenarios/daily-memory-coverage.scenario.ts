import assert from 'node:assert/strict'

import type { RealAgentScenario } from '../../../e2e/run-agent-provider-scenario'
import { inScenarioWorkspace } from '../../scenario-fixture'
import { assertMemoryRecall } from '../fixture'

const LAPTOP_FEATURES = [
  'battery life', 'weight', 'screen brightness', 'keyboard', 'trackpad',
  'webcam', 'speakers', 'ports', 'charging', 'storage', 'memory',
  'graphics', 'cooling', 'repairability', 'warranty', 'price',
  'Linux support', 'docking'
]

interface MemoryHit {
  sourceRef: string
  kind: string
  content: string
}

const scenario: RealAgentScenario = {
  async run(context) {
    return inScenarioWorkspace(context.profilePath, async () => {
      const { MEMORY_MANAGER } = await import('@/core')
      const yesterday = new Date()

      yesterday.setUTCDate(yesterday.getUTCDate() - 1)
      const dayKey = yesterday.toISOString().slice(0, 10)

      // A long evening discussion fills the recent message window on its own.
      const turns = [
        [8, 'I booked flight JL417 to Tokyo.', 'Your Japan flight is booked.'],
        [14, 'The Caldera project deadline is Friday.', 'I noted the deadline.'],
        [19, 'I am leaning toward the Zenbook.', 'We can compare laptops.'],
        ...LAPTOP_FEATURES.map((feature) => [
          19, `How do the laptops compare on ${feature}?`, `I compared their ${feature}.`
        ] as const),
        [20, 'I decided on the ThinkPad T14 instead.', 'That is your final laptop choice.']
      ] as const

      for (const [index, [hour, userMessage, assistantMessage]] of turns.entries()) {
        await MEMORY_MANAGER.observeTurn({
          userMessage,
          assistantMessage,
          sentAt: yesterday.setUTCHours(hour, index, 0, 0),
          route: 'react'
        })
      }

      const turn = await context.runTurn(
        `Using only my daily memory summary for yesterday (${dayKey}), what did we decide? ` +
        'Check the full summary and give me just the flight number and destination, ' +
        'the project name and deadline, and my final laptop model.'
      )
      assertMemoryRecall(turn)

      // Discussion memory can contain the same decisions. Require the evidence
      // in the daily summary returned to this fresh session.
      const dailyEvidence = turn.toolCalls.flatMap((call) => {
        if (call.toolId !== 'memory' || call.functionName !== 'read') {
          return []
        }

        const result = JSON.parse(call.toolOutput || '{}') as {
          data?: { output?: { result?: { data?: { hits?: MemoryHit[] } } } }
        }
        const hits = result.data?.output?.result?.data?.hits ?? []

        return hits.filter((hit) =>
          hit.kind === 'summary' && hit.sourceRef === `daily-summary:${dayKey}`
        ).map((hit) => hit.content)
      }).join('\n')

      for (const detail of ['JL417', 'Tokyo', 'Caldera', 'Friday', 'ThinkPad', 'T14']) {
        assert.ok(dailyEvidence.includes(detail), `Missing ${detail} from daily evidence: ${dailyEvidence}`)
        assert.ok(turn.output.toLowerCase().includes(detail.toLowerCase()), turn.output)
      }

      return { dayKey, turn }
    })
  }
}

export default scenario
