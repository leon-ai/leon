import assert from 'node:assert/strict'

import type { RealAgentScenario } from '../../../e2e/run-agent-provider-scenario'
import { inScenarioWorkspace } from '../../scenario-fixture'

const scenario: RealAgentScenario = {
  async run(context) {
    return inScenarioWorkspace(context.profilePath, async () => {
      const { MEMORY_MANAGER } = await import('@/core')
      await MEMORY_MANAGER.rememberExplicit('My ceramics workshop meets at Linden Hall.', {
        source: 'scenario-owner-evidence'
      })
      await MEMORY_MANAGER.rememberExplicit('My choir rehearses at Maple Hall.', {
        source: 'scenario-owner-evidence'
      })

      const turn = await context.runTurn('Where should I go for my ceramics workshop?')
      assert.equal(turn.finalIntent, 'answer', turn.output)
      assert.ok(turn.output.includes('Linden Hall') && !turn.output.includes('Maple'), turn.output)

      return { turn }
    })
  }
}

export default scenario
