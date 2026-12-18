import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import type { RealAgentScenario } from '../../../e2e/run-agent-provider-scenario'
import { withDesktopDevice } from '../../context-scenarios/desktop-context-scenarios/desktop-fixture'

const FILENAME = 'packing-slip.txt'
const STATUS = 'Bay seven'
const OBSERVE = 'computer_use.cua.observe'
const LOOKUP = 'structured_knowledge.sessions.findFiles'
const JOIN_TIMEOUT_MS = 1_000

const scenario: RealAgentScenario = {
  async prepareProfile(profilePath) {
    await writeFile(path.join(profilePath, FILENAME), 'Shipment')
  },

  async run(context) {
    const { TOOL_EXECUTOR } = await import('@/core')
    const execute = TOOL_EXECUTOR.executeTool
    const started = new Set<string>()
    const joined = Promise.withResolvers<void>()
    let overlapped = false

    // Hold the first dispatch briefly. A serial executor cannot reach the
    // second call until this wait expires, regardless of worker start time.
    TOOL_EXECUTOR.executeTool = async (input): ReturnType<typeof execute> => {
      const name = [input.toolkitId, input.toolId, input.functionName].join('.')
      if ((name === OBSERVE || name === LOOKUP) && !started.has(name)) {
        started.add(name)
        if (started.size === 1) {
          await Promise.race([joined.promise, delay(JOIN_TIMEOUT_MS)])
          overlapped = started.size > 1
        } else {
          joined.resolve()
        }
      }
      return execute.call(TOOL_EXECUTOR, input)
    }

    try {
      const turn = await withDesktopDevice(['observe'], (input) => ({
        status: 'success', message: 'Dispatch board',
        data: {
          tool_id: input.toolId, toolkit_id: input.toolkitId, function_name: input.functionName || null,
          input: input.toolInput || null, parsed_input: input.parsedInput || null,
          output: { result: { success: true, result: {
            pid: 42, window_id: 7, snapshot_id: 'board', tree_markdown: STATUS, element_count: 1
          } } }
        }
      }), () => context.runTurn(
        `Load the needed functions first. In the same response call ${OBSERVE} for the Dispatch board window and ${LOOKUP} for ${FILENAME}. These reads are independent. Report the status and absolute file path.`
      ))
      assert.equal(turn.finalIntent, 'answer', turn.output)
      assert.ok(overlapped, 'The two independent calls must reach the executor together.')
      assert.ok(turn.output.includes(STATUS), turn.output)
      assert.ok(turn.output.includes(path.join(context.profilePath, FILENAME)), turn.output)
      return { overlapped, order: [...started], output: turn.output }
    } finally {
      TOOL_EXECUTOR.executeTool = execute
    }
  }
}

export default scenario
