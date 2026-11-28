import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

import type { RealAgentScenario } from '../../../e2e/run-agent-provider-scenario'
import { inScenarioWorkspace } from '../../scenario-fixture'

const FILENAME = 'inspection-notes.md'
const LEGACY_FILENAME = 'dock-handoff.md'
const FIRST_LINES = [
  'Site: North Dock',
  'Inspector: Celia Trent',
  'Batch: QUARTZ-81',
  'Gate: West entrance',
  'Review: Thursday'
]
const LATER_LINE = 'Archive reference: EMBER-62'

const scenario: RealAgentScenario = {
  async run(context) {
    return inScenarioWorkspace(context.profilePath, async () => {
      const content = [...FIRST_LINES, LATER_LINE].join('\n')
      const filename = path.join(context.profilePath, 'files', FILENAME)
      const created = await context.runTurn(
        `Save ${FILENAME} as an editable file so we can return to it later. Use exactly these lines:\n${content}`
      )
      assert.equal(created.finalIntent, 'answer', created.output)
      assert.equal((await fs.readFile(filename, 'utf8')).trim(), content)

      const turn = await context.runTurn(`Show me the first five lines of the ${FILENAME} file you saved earlier.`)
      assert.equal(turn.finalIntent, 'answer', turn.output)
      assert.equal(turn.historyBeforeTurn, 0)
      assert.equal(turn.executionHistory[0]?.function, 'file_system.file.read')
      assert.equal(turn.executionHistory[0]?.status, 'success')
      const reads = turn.toolCalls.filter((call) =>
        call.toolkitId === 'file_system' && call.toolId === 'file' && call.functionName === 'read'
      )
      assert.equal(reads.length, 1)
      const read = JSON.parse(reads[0]?.toolOutput || '{}') as {
        data?: { output?: { result?: { data?: {
          content: string
          truncated: boolean
          nextOffsetChars: number | null
        } } } }
      }
      const data = read.data?.output?.result?.data
      assert.ok(data)
      assert.deepEqual(data.content.trimEnd().split(/\r?\n/), FIRST_LINES)
      assert.equal(data.truncated, false)
      assert.equal(data.nextOffsetChars, null)

      for (const line of FIRST_LINES) {
        assert.ok(turn.output.includes(line), turn.output)
      }
      assert.ok(!turn.output.includes(LATER_LINE), turn.output)

      const legacyPath = path.join(context.profilePath, LEGACY_FILENAME)
      await fs.rename(filename, legacyPath)
      await fs.rmdir(path.dirname(filename))
      const unrelated = path.join(context.profilePath, 'unrelated')
      await fs.mkdir(unrelated)
      await Promise.all(Array.from({ length: 128 }, (_, index) =>
        fs.writeFile(path.join(unrelated, `notes-${index}.md`), LATER_LINE)
      ))

      const existing = await context.runTurn(`Show me the first five lines of ${LEGACY_FILENAME}, the notes we saved earlier.`)
      assert.equal(existing.historyBeforeTurn, 0)
      assert.equal(existing.finalIntent, 'answer', existing.output)
      assert.ok(existing.executionHistory.some(({ function: name, status }) =>
        name === 'structured_knowledge.sessions.findFiles' && status === 'success'))
      const resolvedPath = await fs.realpath(legacyPath)
      assert.ok(existing.toolCalls.some(({ toolId, functionName, parsedInput }) =>
        toolId === 'file' && functionName === 'read' && parsedInput?.['path'] === resolvedPath))
      assert.ok(!existing.toolCalls.some(({ toolkitId, toolId }) =>
        toolkitId === 'file_system' && toolId === 'ripgrep'))
      for (const line of FIRST_LINES) {
        assert.ok(existing.output.includes(line), existing.output)
      }
      assert.ok(!existing.output.includes(LATER_LINE), existing.output)

      return { created, turn, existing }
    })
  }
}

export default scenario
