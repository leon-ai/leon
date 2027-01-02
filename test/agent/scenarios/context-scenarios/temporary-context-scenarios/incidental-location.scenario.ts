import assert from 'node:assert/strict'

import type { RealAgentScenario, RealScenarioTurn } from '../../../e2e/run-agent-provider-scenario'
import { inScenarioWorkspace, runMaintainedTurn, scenarioWeather } from '../../scenario-fixture'
import { prepareOmittedTemporaryProfile } from './fixture'

const VISIT = 'Lyon'
const HOME = 'Shenzhen'
const WEATHER = 'What\'s the weather like?'

function weatherLocations(turn: RealScenarioTurn): string[] {
  assert.equal(turn.historyBeforeTurn, 0)
  const locations = turn.toolCalls
    .filter((call) => call.toolkitId === 'weather' && call.functionName === 'getWeather')
    .map((call) => String(call.parsedInput?.['location']).toLowerCase())

  assert.ok(locations.length, turn.output)
  return locations
}

const scenario: RealAgentScenario = {
  prepareProfile: prepareOmittedTemporaryProfile,
  toolResult: scenarioWeather,
  async run(context) {
    return inScenarioWorkspace(context.profilePath, async (workspace) => {
      const { MEMORY_MANAGER } = await import('@/core')
      const first = await runMaintainedTurn(
        context,
        `Earlier I went for a run along the river in ${VISIT}. It was beautiful.`,
        workspace
      )
      assert.equal(first.hasExplicitMemoryWrite, false, 'A casual update should use background extraction.')

      // A recent activity can guide a follow-up in a new chat without
      // establishing a confirmed location for ambient weather.
      const notes = await MEMORY_MANAGER.getTemporaryContext()
      const activity = notes.find((note) => note.content.toLowerCase().includes(VISIT.toLowerCase()))
      assert.ok(activity, 'The recent activity must be available across sessions.')
      assert.equal(await MEMORY_MANAGER.getTemporaryLocation(), null)

      const weather = await context.runTurn(WEATHER)
      assert.ok(weatherLocations(weather).every((city) => city.includes(VISIT.toLowerCase())), weather.output)
      assert.ok(weather.output.toLowerCase().includes(VISIT.toLowerCase()), weather.output)

      const returned = await runMaintainedTurn(context, 'I\'m back home now.', workspace)
      const home = await context.runTurn(WEATHER)
      assert.ok(weatherLocations(home).every((city) => city.includes(HOME.toLowerCase())), home.output)

      return { first, weather, returned, home }
    })
  }
}

export default scenario
