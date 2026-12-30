import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import type { RealAgentScenario } from '../../../e2e/run-agent-provider-scenario'
import { inScenarioWorkspace } from '../../scenario-fixture'

const DATA = fileURLToPath(new URL('../../../../fixtures/duckdb/', import.meta.url))

const scenario: RealAgentScenario = {
  async run(context) {
    return inScenarioWorkspace(context.profilePath, async (workspace) => {
      for (const name of ['orders.csv', 'products.json']) {
        await fs.copyFile(path.join(DATA, name), path.join(workspace, name))
      }
      const expected = JSON.parse(await fs.readFile(path.join(DATA, 'expected.json'), 'utf8'))
      const turn = await context.runTurn('Join orders.csv with products.json by product_id. For each category and region, calculate revenue in cents as quantity times unit_price_cents for completed orders only. Save every group to revenue.json as an array of objects with category, region and revenue_cents. Tell me how many groups you saved.')
      const rows = JSON.parse(await fs.readFile(path.join(workspace, 'revenue.json'), 'utf8'))
      const canonical = (entries: { category: string, region: string, revenue_cents: number }[]): string[] =>
        entries.map(({ category, region, revenue_cents }) => JSON.stringify([category, region, revenue_cents])).sort()

      assert.deepEqual(canonical(rows), canonical(expected.expectedRows))
      assert.ok(turn.output.includes(String(rows.length)))
      return { turn }
    })
  }
}

export default scenario
