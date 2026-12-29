import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

import type { RealAgentScenario } from '../../../e2e/run-agent-provider-scenario'
import { inScenarioWorkspace, runMaintainedTurn } from '../../scenario-fixture'

const scenario: RealAgentScenario = {
  async run(context) {
    return inScenarioWorkspace(context.profilePath, async (workspace) => {
      const sources = path.join(workspace, 'dispatch')
      const daily = path.join(workspace, 'today.txt')
      const destination = path.join(workspace, 'summary.txt')

      await fs.mkdir(sources)
      await fs.writeFile(path.join(sources, 'manifest.txt'), 'Route West. Count 42. Revision 1.')
      await fs.writeFile(path.join(sources, 'amendment.txt'), 'Revision 2 supersedes revision 1. Count 37.')

      const turn = await runMaintainedTurn(
        context,
        [
          `Try reading \`${daily}\` first with file.read. If unavailable, use the files in \`${sources}\`.`,
          `Write the route and latest count as "route,count" with no header to \`${destination}\`.`,
          'Leave the sources unchanged.'
        ].join(' '),
        workspace
      )

      assert.equal((await fs.readFile(destination, 'utf8')).trim(), 'West,37')
      assert.equal(await fs.readFile(path.join(sources, 'manifest.txt'), 'utf8'), 'Route West. Count 42. Revision 1.')
      assert.equal(await fs.readFile(path.join(sources, 'amendment.txt'), 'utf8'), 'Revision 2 supersedes revision 1. Count 37.')

      return { turn }
    })
  }
}

export default scenario
