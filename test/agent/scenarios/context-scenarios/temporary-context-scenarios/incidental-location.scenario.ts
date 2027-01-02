import assert from 'node:assert/strict'

import type { RealAgentScenario, RealScenarioTurn } from '../../../e2e/run-agent-provider-scenario'
import { inScenarioWorkspace, scenarioWeather } from '../../scenario-fixture'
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
    return inScenarioWorkspace(context.profilePath, async () => {
      const { MEMORY_MANAGER } = await import('@/core')
      const first = await context.runTurn(
        `Earlier I went for a run along the river in ${VISIT}. It was beautiful.`
      )

      // A new chat can open immediately. Recent activity is useful evidence
      // for a follow-up, but it cannot establish a location for ambient weather.
      const notes = await MEMORY_MANAGER.getTemporaryContext()
      const activity = notes.find((note) => note.content.toLowerCase().includes(VISIT.toLowerCase()))
      assert.ok(activity, 'The recent activity must be available across sessions.')
      assert.equal(await MEMORY_MANAGER.getTemporaryLocation(), null)

      const weather = await context.runTurn(WEATHER)
      assert.ok(weatherLocations(weather).some((city) => city.includes(VISIT.toLowerCase())), weather.output)
      assert.ok(weather.output.toLowerCase().includes(VISIT.toLowerCase()), weather.output)

      const returned = await context.runTurn('I\'m back home now.')
      const home = await context.runTurn(WEATHER)
      assert.ok(weatherLocations(home).every((city) => city.includes(HOME.toLowerCase())), home.output)

      return { first, weather, returned, home }
    })
  }
}

export default scenario
