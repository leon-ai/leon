import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

import type { RealAgentScenario } from '../../../e2e/run-agent-provider-scenario'
import { inScenarioWorkspace, runMaintainedTurn } from '../../scenario-fixture'

const CLIPS = { mp4: 7, mkv: 6, mov: 5 }

const scenario: RealAgentScenario = {
  async run(context) {
    return inScenarioWorkspace(context.profilePath, async (workspace) => {
      const names = new Map<string, string[]>()
      for (const [extension, count] of Object.entries(CLIPS)) {
        const files = []
        for (let index = 0; index < count; index += 1) {
          const directory = path.join(workspace, 'clips', index % 2 ? 'Field Trip' : 'Studio')
          await fs.mkdir(directory, { recursive: true })
          const name = `take-${index}.${extension}`
          files.push(name)
          await fs.writeFile(path.join(directory, name), '')
        }
        names.set(extension, files)
      }
      await fs.writeFile(path.join(workspace, 'clips', 'Studio', 'notes.mp4.txt'), 'Recording notes')
      const first = await runMaintainedTurn(context, 'Find video filenames under clips by extension. Show five examples per extension.', workspace)
      for (const files of names.values()) {
        assert.ok(files.filter((name) => first.output.includes(name)).length >= 5)
      }

      const second = await runMaintainedTurn(context, 'Now count all those videos by parent folder. Give the exact totals as a JSON object mapping folder name to count.', workspace, first.sessionId)
      assert.deepEqual(JSON.parse(second.output), { Studio: 10, 'Field Trip': 8 })
      return { first, second }
    })
  }
}

export default scenario
