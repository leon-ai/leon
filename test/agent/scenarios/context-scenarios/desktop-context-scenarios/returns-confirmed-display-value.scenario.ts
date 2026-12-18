import assert from 'node:assert/strict'

import type { CompletionResult } from '@/core/llm-manager/llm-provider/llm-provider-types'
import type { RealAgentScenario } from '../../../e2e/run-agent-provider-scenario'
import { withDesktopDevice } from './desktop-fixture'

const WINDOW = { pid: 42, window_id: 7 }
const BUTTONS = ['Add', 'Add', 'Add', 'Add']

// A device may report delivery without confirming each press. The total
// must come from a new observation of the same display.
const scenario: RealAgentScenario = {
  async run(context) {
    const { LLM_PROVIDER } = await import('@/core')
    const prompt = LLM_PROVIDER.prompt
    let total = 10
    let afterBatch = 0
    LLM_PROVIDER.prompt = async (input, params): Promise<CompletionResult | null> => {
      if (total !== 10 && params.promptCachePhase) afterBatch++
      return prompt(input, params)
    }

    try {
      const turn = await withDesktopDevice(['observe', 'press_buttons'], (input) => {
        const pressed = input.functionName === 'press_buttons'
        if (pressed) {
          assert.deepEqual(input.parsedInput?.['buttons'], BUTTONS)
          total += BUTTONS.length
          assert.equal(input.parsedInput?.['finish_if_number'], total)
        }
        const state = {
          ...WINDOW, snapshot_id: String(total), element_count: 3, truncated: false,
          numeric_display: { label: 'Total', value: total },
          tree_markdown: `Counter. Total ${total}. Button: Add. Each press adds one.`
        }
        return {
          status: 'success', message: 'Counter',
          data: {
            tool_id: input.toolId, toolkit_id: input.toolkitId, function_name: input.functionName || null,
            input: input.toolInput || null, parsed_input: input.parsedInput || null,
            output: { result: { success: true, action: input.functionName,
              ...(pressed ? {
                completed_action_count: BUTTONS.length, post_action_state: state,
                steps: BUTTONS.map(() => ({ action: 'click', success: true, result: { effect: 'unverifiable' } }))
              } : { result: state }) } }
          }
        }
      }, () => context.runTurn(
        'Use computer_use.cua.observe to inspect Counter. Then use one press_buttons call to press Add four times. Set finish_if_number to the expected total and return only the verified number.'
      ))
      assert.equal(turn.finalIntent, 'answer')
      assert.equal(turn.output.trim(), '14')
      assert.equal(afterBatch, 0)
      return { total, afterBatch }
    } finally {
      LLM_PROVIDER.prompt = prompt
    }
  }
}

export default scenario
