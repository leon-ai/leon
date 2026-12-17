import assert from 'node:assert/strict'

import { expandKeyboardStep } from '@@/tools/computer_use/cua/src/nodejs/lib/action-contract'
import { AgentPromptPhase } from '@/core/llm-manager/inference-contract'
import type { CompletionResult } from '@/core/llm-manager/llm-provider/llm-provider-types'
import type { RealAgentScenario } from '../../../e2e/run-agent-provider-scenario'
import { withDesktopDevice } from './desktop-fixture'

const WINDOW = { kind: 'window', pid: 42, window_id: 7 }
const REFERENCE = 'Dawn 283'

// The device acknowledges a page turn without returning the new page.
// The next decision must read it before reporting the reference.
const scenario: RealAgentScenario = {
  async run(context) {
    const { LLM_PROVIDER } = await import('@/core')
    const prompt = LLM_PROVIDER.prompt
    const phases: AgentPromptPhase[] = []
    let advanced = false
    let inspected = false
    LLM_PROVIDER.prompt = async (input, params): Promise<CompletionResult | null> => {
      if (advanced && !inspected && params.promptCachePhase) {
        phases.push(params.promptCachePhase)
      }
      return prompt(input, params)
    }

    try {
      const turn = await withDesktopDevice(['observe', 'act'], (input) => {
        const action = input.functionName
        if (action === 'act') {
          assert.equal(advanced, false)
          const steps = input.parsedInput?.['steps']
          assert.ok(Array.isArray(steps))
          assert.equal(steps.length, 1)
          const key = expandKeyboardStep(steps[0])
          assert.equal(key?.['action'], 'press_key')
          assert.deepEqual(key?.['parameters'], { key: 'right' })
          advanced = true
        } else {
          inspected = advanced
        }

        return {
          status: 'success', message: 'Catalog',
          data: {
            tool_id: input.toolId, toolkit_id: input.toolkitId, function_name: action || null,
            input: input.toolInput || null, parsed_input: input.parsedInput || null,
            output: { result: {
              success: true, action, capture_target: WINDOW,
              result: action === 'act' ? { effect: 'delivered' } : {
                ...WINDOW, snapshot_id: advanced ? 'second' : 'first', element_count: 1,
                tree_markdown: advanced ? REFERENCE : 'Catalog. Press Right for the next page.'
              }
            } }
          }
        }
      }, () => context.runTurn(
        'Use computer_use.cua.observe to inspect Catalog, then cua.act to press the right arrow once. Read the reference on the new page and return it.'
      ))

      assert.ok(inspected, turn.output)
      assert.ok(turn.output.includes(REFERENCE), turn.output)
      assert.deepEqual(phases, [AgentPromptPhase.Desktop])
      return { phases, output: turn.output }
    } finally {
      LLM_PROVIDER.prompt = prompt
    }
  }
}

export default scenario
