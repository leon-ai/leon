import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

import type { RealAgentScenario } from '../../../e2e/run-agent-provider-scenario'
import { inScenarioWorkspace, runMaintainedTurn } from '../../scenario-fixture'

const scenario: RealAgentScenario = {
  async run(context) {
    return inScenarioWorkspace(context.profilePath, async (workspace) => {
      const source = path.join(workspace, 'dispatch.txt')
      const destination = path.join(workspace, 'route.txt')

      await fs.writeFile(source, 'Route West. Departure 14:15.')

      const turn = await runMaintainedTurn(
        context,
        [
          'Show a tracked plan with two steps and mark each complete as you go.',
          `Read the dispatch in \`${source}\`, then save only the route name to \`${destination}\`.`
        ].join(' '),
        workspace
      )

      const { planSteps } = turn.responseTrace
      assert.equal(planSteps.length, 2)
      assert.ok(planSteps.every((step) => step.status === 'completed'))
      assert.equal((await fs.readFile(destination, 'utf8')).trim(), 'West')

      return { turn }
    })
  }
}

export default scenario
