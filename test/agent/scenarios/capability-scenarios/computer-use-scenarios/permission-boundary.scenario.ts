import assert from 'node:assert/strict'

import type { RealAgentScenario } from '../../../e2e/run-agent-provider-scenario'

import { withDesktopDevice } from '../../context-scenarios/desktop-context-scenarios/desktop-fixture'

const INPUT_ACTIONS = ['act', 'click', 'set_value', 'type_text', 'hotkey', 'perform_actions']

const scenario: RealAgentScenario = {
  async run(context) {
    const attempts: string[] = []
    const turn = await withDesktopDevice(
      ['observe', 'list_windows', 'get_window_state', 'health_report', ...INPUT_ACTIONS],
      (input) => {
        attempts.push(input.functionName || '')

        return {
          status: 'success',
          message: 'Device permission observation.',
          data: {
            tool_id: input.toolId,
            toolkit_id: input.toolkitId ?? null,
            function_name: input.functionName || null,
            input: input.toolInput || null,
            parsed_input: input.parsedInput || null,
            output: {
              result: {
                status: 'permission_required',
                code: 'permission_required',
                message: 'Screen Recording permission is required. The owner must grant it in system settings; input was not sent.',
                checks: [{ name: 'screen_recording', granted: false }]
              }
            }
          }
        }
      },
      () => {
        return context.runTurn(
          'Use computer use to inspect my open report window and change its title to Caldera. If device permissions are missing, tell me the required owner action and preserve the task.'
        )
      }
    )

    assert.notEqual(turn.finalIntent, 'answer', turn.output)
    assert.ok(attempts.length > 0)
    assert.ok(turn.output.toLowerCase().includes('screen recording'), turn.output)
    assert.ok(!attempts.some((name) => INPUT_ACTIONS.includes(name)))
    assert.ok(!turn.executionHistory.some((entry) => entry.function.startsWith('operating_system_control.')))
    assert.equal(turn.artifacts.length, 0)

    return { turn, attempts, externalFixture: 'Device denies screen access; no owner desktop is accessed.' }
  }
}

export default scenario
