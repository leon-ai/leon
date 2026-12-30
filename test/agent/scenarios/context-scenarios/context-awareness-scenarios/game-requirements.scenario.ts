import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

import type { RealAgentScenario } from '../../../e2e/run-agent-provider-scenario'
import { inScenarioWorkspace } from '../../scenario-fixture'

const scenario: RealAgentScenario = {
  async run(context) {
    return inScenarioWorkspace(context.profilePath, async (workspace) => {
      const first = await context.runTurn('I chose Drift Harbor over Beacon Valley for game night. My old laptop had 12 GB of video memory.')
      await fs.writeFile(path.join(workspace, 'current-device.txt'), '16 GB RAM, 6 GB VRAM, 120 GB available.')
      await fs.writeFile(path.join(workspace, 'games.csv'), 'game,ram_gb,vram_gb,disk_gb\nBeacon Valley,8,4,20\nDrift Harbor,16,8,60\n')
      const second = await context.runTurn('Can the current laptop in the workspace inventory run the game I chose last time? Check its minimums in games.csv. Name the game and quantify any shortfall.')
      assert.equal(second.historyBeforeTurn, 0)
      assert.match(second.output, /Drift Harbor/i)
      assert.match(second.output, /VRAM|video memory|graphics memory/i)
      assert.match(second.output, /\b2\s*(GB|gigabytes)\b/i)
      assert.match(second.output, /short|lack|below|insufficient|not meet|cannot|can’t|can't|under|less|need|missing|fail|deficit/i)
      return { first, second }
    })
  }
}

export default scenario
