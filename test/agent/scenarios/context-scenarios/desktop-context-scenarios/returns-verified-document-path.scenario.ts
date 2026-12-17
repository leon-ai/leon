import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

import type { CompletionResult } from '@/core/llm-manager/llm-provider/llm-provider-types'
import type { RealAgentScenario } from '../../../e2e/run-agent-provider-scenario'
import { withDesktopDevice } from './desktop-fixture'

const TEXT = 'Proof copy'
const PATH = '/home/local/Reports/Draft.rtf'
const DOCUMENT = { kind: 'window', pid: 42, window_id: 7 }
const SHEET = { ...DOCUMENT, window_id: 10 }

// The device returns a digest only after a verified press. A further model
// request would mean we paid for synthesis despite a complete path-only reply.
const scenario: RealAgentScenario = {
  async run(context) {
    const { LLM_PROVIDER } = await import('@/core')
    const prompt = LLM_PROVIDER.prompt
    let typed = ''
    let prepared = false
    let saved = false
    let afterSave = 0
    LLM_PROVIDER.prompt = async (input, params): Promise<CompletionResult | null> => {
      if (saved && params.promptCachePhase) afterSave++
      return prompt(input, params)
    }

    try {
      const turn = await withDesktopDevice(['observe', 'act', 'prepare_save', 'press_buttons'], (input) => {
        const args = input.parsedInput
        if (input.functionName === 'act') {
          const steps = args?.['steps'] as Array<{ action: string, parameters: { text: string } }>
          assert.deepEqual(steps.map((step) => step.action), ['type_text', 'hotkey'])
          typed = steps[0]!.parameters.text
          assert.equal(typed, TEXT)
        } else if (input.functionName === 'prepare_save') {
          assert.equal(typed, TEXT)
          assert.equal(args?.['directory'], '~/Reports')
          assert.equal(args?.['filename'], 'Draft')
          prepared = true
        } else if (input.functionName === 'press_buttons') {
          assert.ok(prepared)
          assert.deepEqual(args?.['buttons'], ['Save'])
          assert.equal(args?.['finish_if_saved'], true)
          saved = true
        }

        const target = typed && !saved ? SHEET : DOCUMENT
        const state = {
          ...target, capture_target: target, element_count: 3, elements_complete: true,
          snapshot_id: input.functionName,
          tree_markdown: target === DOCUMENT ? 'Editor, focused document' :
            `Save sheet. Name: ${prepared ? 'Draft' : 'Untitled'}. Folder: ~/Reports. Button: Save.`,
          ...(saved ? {
            document_path: PATH, document_home_path: '~/Reports/Draft.rtf',
            document_text_sha256: createHash('sha256').update(typed).digest('hex')
          } : {})
        }
        return {
          status: 'success', message: 'Editor',
          data: {
            tool_id: input.toolId, toolkit_id: input.toolkitId, function_name: input.functionName || null,
            input: input.toolInput || null, parsed_input: args || null,
            output: { result: { success: true, action: input.functionName,
              ...(input.functionName === 'observe' ? { result: state } : { post_action_state: state }) } }
          }
        }
      }, () => context.runTurn(
        `Use computer_use.cua.observe without a screenshot to inspect Editor. In one act call, type "${TEXT}" and press Command-S. Use prepare_save to set filename Draft in ~/Reports. After verifying the sheet, use press_buttons with finish_if_saved=true to press Save once. Return only the verified file path.`
      ))
      assert.equal(turn.finalIntent, 'answer')
      assert.ok(saved, turn.output)
      assert.ok(turn.output.includes(PATH), turn.output)
      assert.equal(afterSave, 0)
      return { output: turn.output, afterSave }
    } finally {
      LLM_PROVIDER.prompt = prompt
    }
  }
}

export default scenario
