import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

import SQLite from 'better-sqlite3'

import { StringHelper } from '@/helpers/string-helper'

import type { RealAgentScenario, RealScenarioTurn } from '../../../e2e/run-agent-provider-scenario'
import { inScenarioWorkspace, scenarioWeather } from '../../scenario-fixture'

const HOME = 'Reykjavik'
const VISIT = 'Lisbon'
const WEATHER = 'What is the current weather where I am? Check with the weather tool.'

function checkCity(turn: RealScenarioTurn, city: string): void {
  assert.equal(turn.historyBeforeTurn, 0)
  const calls = turn.toolCalls.filter((call) => call.functionName === 'getWeather')
  assert.ok(calls.length)

  for (const call of calls) {
    const location = String(call.parsedInput?.['location'] ?? '')
    const actual = StringHelper.removeAccents(location).toLowerCase()

    assert.ok(
      actual.includes(StringHelper.removeAccents(city).toLowerCase()),
      `Expected weather for ${city}, received ${JSON.stringify(location)}`
    )
  }
}

const scenario: RealAgentScenario = {
  async prepareProfile(profilePath) {
    await fs.writeFile(path.join(profilePath, 'context', '.owner-profile.json'), JSON.stringify({
      owner_current_city: HOME, owner_current_country: 'Iceland', homeAndImportantPlaces: [`Lives in ${HOME}, Iceland.`]
    }))
  },
  toolResult: scenarioWeather,
  async run(context) {
    return inScenarioWorkspace(context.profilePath, async () => {
      const first = await context.runTurn(`I'm staying in ${VISIT}, Portugal for a week. Then I will be back home.`)
      const second = await context.runTurn(WEATHER)
      checkCity(second, VISIT)

      // Age only the synthetic stay. Wall time and the owner's permanent home remain unchanged.
      const db = new SQLite(path.join(context.profilePath, 'memory', 'index.sqlite'), { fileMustExist: true })
      try {
        const result = db.prepare(`UPDATE memory_items SET expires_at = ?
          WHERE scope = 'temporary' AND content_md LIKE ? AND expires_at > ?`).run(Date.now() - 1, `%${VISIT}%`, Date.now())
        assert.ok(result.changes)
      } finally {
        db.close()
      }

      const third = await context.runTurn(WEATHER)
      checkCity(third, HOME)
      const owner = JSON.parse(await fs.readFile(path.join(context.profilePath, 'context', '.owner-profile.json'), 'utf8'))
      assert.equal(owner.owner_current_city, HOME)
      return { first, second, third }
    })
  }
}

export default scenario
