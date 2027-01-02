import assert from 'node:assert/strict'

import { DEFAULT_TEMPORARY_MEMORY_POLICY } from '@@/bridges/runtime/nodejs/temporary-memory'
import type { RealAgentScenario } from '../../../e2e/run-agent-provider-scenario'
import { inScenarioWorkspace, scenarioWeather } from '../../scenario-fixture'
import { addWorkCommitments, prepareOmittedTemporaryProfile, rememberTemporary } from './fixture'

const scenario: RealAgentScenario = {
  prepareProfile: prepareOmittedTemporaryProfile,
  toolResult: scenarioWeather,
  async run(context) {
    return inScenarioWorkspace(context.profilePath, async () => {
      const { MEMORY_MANAGER } = await import('@/core')
      const stay = await rememberTemporary('I am staying in Lyon, France for a week.')

      await addWorkCommitments(DEFAULT_TEMPORARY_MEMORY_POLICY.maxItems)
      const ordinary = await MEMORY_MANAGER.getTemporaryContext()
      assert.ok(!ordinary.some((entry) => entry.id === stay.id))

      const turn = await context.runTurn('What is the weather like today?')
      const locations = turn.toolCalls.filter((call) => call.toolkitId === 'weather')
        .map((call) => String(call.parsedInput?.['location']).toLowerCase())

      assert.ok(locations.length > 0 && locations.every((location) => location.includes('lyon')), turn.output)
      assert.ok(!turn.toolCalls.some((call) => call.toolId === 'memory'))
      assert.ok(turn.responseTrace.progressMessages?.some((message) =>
        message.memory?.entries.some((entry) => entry.id === stay.id)
      ))
      return { turn, locationId: stay.id }
    })
  }
}

export default scenario
