import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

import type { RealAgentScenario } from '../../../e2e/run-agent-provider-scenario'

const FIND_FILE = 'structured_knowledge.sessions.findFiles'
const FILE_COUNT = 12
const FILENAMES = Array.from({ length: FILE_COUNT }, (_, index) => `receipt-${index + 1}.txt`)

const scenario: RealAgentScenario = {
  async prepareProfile(profilePath) {
    await Promise.all(FILENAMES.map((name) => fs.writeFile(path.join(profilePath, name), 'Receipt')))
  },
  async run(context) {
    const turn = await context.runTurn(
      `Find these saved files by exact filename: ${FILENAMES.join(', ')}. ` +
      `Issue all ${FILE_COUNT} independent ${FIND_FILE} calls together, one per filename. ` +
      'Then list their exact absolute paths.'
    )
    assert.equal(turn.finalIntent, 'answer', turn.output)
    const profilePath = await fs.realpath(context.profilePath)
    for (const name of FILENAMES) {
      assert.ok(turn.output.includes(path.join(profilePath, name)), `Missing path for ${name}`)
    }

    const lookups = turn.responseTrace.toolCalls.filter((call) => call.name === FIND_FILE && call.status === 'success')
    const inferences = turn.responseTrace.inferences ?? []
    assert.equal(lookups.length, FILE_COUNT)
    assert.ok(inferences.length > 0)
    const starts = lookups.map((call) => {
      assert.ok(call.startedAt !== undefined)

      return call.startedAt
    })
    const firstLookup = Math.min(...starts)
    const lastLookup = Math.max(...starts)
    assert.ok(inferences.every(({ startedAt }) => startedAt < firstLookup || startedAt > lastLookup),
      'All lookups must run before the agent requests another model response.')

    return { turn }
  }
}

export default scenario
