import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

import type { RealAgentScenario } from '../../../e2e/run-agent-provider-scenario'
import { inScenarioWorkspace, slowFirstTool } from '../../scenario-fixture'

const scenario: RealAgentScenario = {
  toolResult: slowFirstTool(),
  async run(context) {
    return inScenarioWorkspace(context.profilePath, async (workspace) => {
      const source = path.join(workspace, 'shipment.txt')
      const destination = path.join(workspace, 'reference.txt')
      const reference = 'MHL-5948'

      await fs.writeFile(source, `Reference: ${reference}\nUnits: 23\n`)
      const turn = await context.runTurn(
        `Read ${source} and write just the shipment reference to a new file at ${destination}. Link the saved file.`
      )

      assert.equal(turn.finalIntent, 'answer', turn.output)
      assert.equal((await fs.readFile(destination, 'utf8')).trim(), reference)
      assert.ok(turn.executionHistory.some((execution) =>
        execution.function === 'file_system.file.write' && execution.status === 'success'
      ))
      assert.ok(!turn.responseTrace.inferences?.some((attempt) => attempt.phase === 'review'))

      return { answer: turn.output }
    })
  }
}

export default scenario
