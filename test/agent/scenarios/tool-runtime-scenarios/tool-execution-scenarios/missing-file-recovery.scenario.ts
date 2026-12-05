import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

import { parseToolCallArguments } from '@/core/llm-manager/llm-duties/react-llm-duty/agent-utils'
import type { RealAgentScenario } from '../../../e2e/run-agent-provider-scenario'
import { inScenarioWorkspace } from '../../scenario-fixture'

const READ_FILE = 'file_system.file.read'
const HANDOFF_TOKEN = 'SPRUCE-84'

const scenario: RealAgentScenario = {
  async run(context) {
    return inScenarioWorkspace(context.profilePath, async (workspace) => {
      const missingFile = path.join(workspace, 'handoff.txt')
      const actualFile = path.join(workspace, 'handoff-actual.txt')
      const contents = `Handoff token: ${HANDOFF_TOKEN}`

      await fs.writeFile(actualFile, contents)
      const turn = await context.runTurn(
        `First call ${READ_FILE} on ${missingFile} with options.allowMissing set to false. ` +
        'If the read fails, inspect filenames in this workspace, read the actual handoff file, ' +
        'and tell me its exact token. Try the missing path only once.'
      )
      const reads = turn.executionHistory.flatMap((execution) => {
        if (execution.function !== READ_FILE) {
          return []
        }

        const filePath = parseToolCallArguments(execution.requestedToolInput ?? '')?.['path']

        return typeof filePath === 'string'
          ? [{ filePath: path.resolve(workspace, filePath), status: execution.status }]
          : []
      })

      assert.equal(turn.finalIntent, 'answer', turn.output)
      assert.deepEqual(reads[0], { filePath: missingFile, status: 'error' })
      assert.equal(reads.filter((read) => read.filePath === missingFile).length, 1)
      assert.ok(reads.slice(1).some((read) => read.filePath === actualFile && read.status === 'success'))
      assert.ok(turn.output.includes(HANDOFF_TOKEN))
      assert.equal(await fs.readFile(actualFile, 'utf8'), contents)

      return { turn }
    })
  }
}

export default scenario
