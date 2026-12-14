import assert from 'node:assert/strict'

import { AgentPromptPhase } from '@/core/llm-manager/inference-contract'
import type { CompletionResult } from '@/core/llm-manager/llm-provider/llm-provider-types'
import type { RealAgentScenario } from '../../../e2e/run-agent-provider-scenario'
import { withDesktopDevice } from './desktop-fixture'

const WINDOW = { kind: 'window', pid: 42, window_id: 7 }
const KEYS = ['down', 'up', 'down', 'up']
const RESULT = 'Key check complete'

// The test panel records the requested key sequence. Its driver can confirm
// delivery only, so the next desktop decision needs to interpret the result.
const scenario: RealAgentScenario = {
  async run(context) {
    const { LLM_PROVIDER } = await import('@/core')
    const prompt = LLM_PROVIDER.prompt
    const policies: Array<{ phase: AgentPromptPhase, effort: string | undefined, completed: boolean }> = []
    let completed = false

    LLM_PROVIDER.prompt = async (input, params): Promise<CompletionResult | null> => {
      if (params.promptCachePhase) {
        policies.push({ phase: params.promptCachePhase, effort: params.reasoningEffort, completed })
      }
      return prompt(input, params)
    }

    try {
      const turn = await withDesktopDevice(['observe', 'act'], (input) => {
        const steps = input.parsedInput?.['steps'] as Array<{ action: string, parameters: { key: string } }> | undefined
        if (input.functionName === 'act' && steps) {
          assert.deepEqual(steps.map((step) => step.parameters.key), KEYS)
          completed = true
        }

        const state = {
          ...WINDOW,
          capture_target: WINDOW,
          tree_markdown: `- [0] window "Keyboard Tester"\n  - [1] label "${completed ? RESULT : 'Ready'}"`,
          returned_element_count: 2
        }

        return {
          status: 'success', message: 'Keyboard Tester',
          data: {
            tool_id: input.toolId, toolkit_id: input.toolkitId, function_name: input.functionName || null,
            input: input.toolInput || null, parsed_input: input.parsedInput || null,
            output: { result: {
              success: true, action: input.functionName,
              ...(steps ? {
                steps: steps.map(({ action }) => ({ action, success: true, result: { effect: 'unverifiable' } })),
                post_action_state: state
              } : { result: state })
            } }
          }
        }
      }, () => context.runTurn(
        'Use computer_use.cua.observe to read Keyboard Tester without a screenshot. When it is ready, use one cua.act call with four press_key steps in order (down, up, down, up) on that window. Report the resulting status label.'
      ))
      assert.ok(completed, turn.output)
      assert.ok(turn.output.includes(RESULT), turn.output)
      assert.ok(policies.some((call) => !call.completed && call.phase === AgentPromptPhase.Desktop))
      const recovery = policies.find((call) => call.completed)
      assert.equal(recovery?.phase, AgentPromptPhase.Desktop)
      assert.equal(recovery?.effort, policies[0]?.effort)

      return { policies, output: turn.output }
    } finally {
      LLM_PROVIDER.prompt = prompt
    }
  }
}

export default scenario
