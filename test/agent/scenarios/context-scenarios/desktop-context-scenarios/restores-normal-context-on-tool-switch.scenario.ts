import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'

import type { RealAgentScenario } from '../../../e2e/run-agent-provider-scenario'
import type { ModelCall } from '../../model-fault-fixture'
import { inScenarioWorkspace } from '../../scenario-fixture'
import { withDesktopDevice } from './desktop-fixture'
import type { SatelliteToolInvocation, SatelliteToolResultPayload } from '@/core/satellite/types'

const CLOSED_REPORT = 'Closed desktop migration report'
const FILE_VALUE = 'handoff-note-314159'
const WINDOW = { pid: 42, window_id: 7 }
const OBSERVE = 'computer_use__cua__observe'
const READ_WINDOW = 'computer_use__cua__get_window_state'
const READ_FILE = 'file_system__file__read'
const SCREENSHOT = 'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAALUlEQVR4nGPUCKlloCVgoqnpoxaMWjBqwagFoxaMWjBqwagFoxaMWjBqARUBAFm8ATlDAGrPAAAAAElFTkSuQmCC'

function observeStudio(input: SatelliteToolInvocation['input'], file: string): SatelliteToolResultPayload['result'] {
  const includeScreenshot = input.parsedInput?.['include_screenshot'] !== false

  return {
    status: 'success',
    message: 'Observed the studio window.',
    data: {
      toolkit_id: 'computer_use',
      tool_id: 'cua',
      function_name: input.functionName!,
      input: input.toolInput ?? '{}',
      parsed_input: input.parsedInput ?? {},
      output: {
        result: {
          action: 'get_window_state',
          success: true,
          capture_target: { kind: 'window', ...WINDOW },
          result: {
            ...WINDOW,
            title: 'Studio',
            ...(includeScreenshot
              ? {
                  screenshot_frame_valid: true, snapshot_id: 'handoff',
                  tree_markdown: `- [0] window "Studio"\n  - [1] label "Reference file: ${file}"`,
                  returned_element_count: 2
                }
              : {
                  tree_markdown: '- [0] window "Studio"\n  - [1] button "Start recording"',
                  returned_element_count: 2
                })
          }
        }
      },
      ...(includeScreenshot
        ? { model_files: [{ dataBase64: SCREENSHOT, mediaType: 'image/png' }] }
        : {})
    }
  }
}

const scenario: RealAgentScenario = {
  async run(context) {
    return inScenarioWorkspace(context.profilePath, async (workspace) => {
      const { CONVERSATION_LOGGER } = await import('@/core')
      const { runWithConversationSession } = await import('@/core/session-manager/session-context')
      const { CONVERSATION_SESSION_MANAGER } = await import('@/core/session-manager')
      const { ReActLLMDuty } = await import('@/core/llm-manager/llm-duties/react-llm-duty')
      const { CONFIG_STATE } = await import('@/core/config-states/config-state')
      const { getLLMModelCatalogEntry } = await import('@/core/llm-manager/llm-model-catalog')
      const { LogHelper } = await import('@/helpers/log-helper')
      const session = CONVERSATION_SESSION_MANAGER.createSession().id
      const file = path.join(workspace, 'handoff.txt')
      await writeFile(file, FILE_VALUE)
      await runWithConversationSession({ sessionId: session }, async () => {
        for (const [who, message] of [
          ['owner', 'Record that the desktop migration is closed.'],
          ['leon', CLOSED_REPORT],
          ['owner', 'The migration is complete. Move on to the studio.'],
          ['leon', 'I’m ready to inspect the studio.']
        ] as const) {
          await CONVERSATION_LOGGER.push({ who, message, isAddedToHistory: true })
        }
      })

      const calls: Array<{ desktop: boolean, oldReport: boolean, tools: string[], policy?: string }> = []
      let policy: string | undefined
      const prototype = ReActLLMDuty.prototype as unknown as { callAgentModel: ModelCall }
      const original = prototype.callAgentModel
      const debug = LogHelper.debug
      prototype.callAgentModel = async function (...args: Parameters<ModelCall>): ReturnType<ModelCall> {
        const [messages, , , options] = args
        policy = undefined
        const response = await original.apply(this, args)
        if (!options.isCompletionReview) {
          calls.push({
            desktop: (options as typeof options & { interactionFocus?: string }).interactionFocus === 'desktop',
            oldReport: messages.some((message) => message.content === CLOSED_REPORT),
            tools: response?.toolCalls?.map((call) => call.function.name) ?? [],
            ...(policy ? { policy } : {})
          })
        }
        return response
      }
      LogHelper.debug = (message: string): void => {
        if (message.startsWith('Prompt dispatch')) {
          policy = message.match(/effort=[^ ]+ \| effort_source=[^ ]+/)?.[0]
        }
        debug.call(LogHelper, message)
      }

      try {
        // Reveal the source in the observation. Naming both toolkits up front
      // can select a mixed turn before the first window is observed.
      const turn = await withDesktopDevice(['observe', 'get_window_state'], (input) => observeStudio(input, file), () => context.runTurn(
          'First use computer_use.cua.observe to inspect Studio with include_screenshot=true. Resolve the reference shown there using its appropriate tool. Only after retrieving the reference value, recheck Studio with computer_use.cua.get_window_state and include_screenshot=false. Report the exact reference contents, window title and button label.',
          session
        ))
        assert.equal(turn.finalIntent, 'answer')
        assert.match(turn.output, new RegExp(FILE_VALUE))
        assert.match(turn.output, /Studio/)
        assert.match(turn.output, /Start recording/i)
        const toolNames = turn.executionHistory.map((execution) => execution.function)
        assert.deepEqual(toolNames.filter((name) =>
          ['computer_use.cua.observe', 'computer_use.cua.get_window_state', 'file_system.file.read'].includes(name)
        ), ['computer_use.cua.observe', 'file_system.file.read', 'computer_use.cua.get_window_state'])

        const first = calls.findIndex((call) => call.tools.includes(OBSERVE))
        const normalRead = calls.findIndex((call) => !call.desktop && call.tools.includes(READ_FILE))
        const back = calls.findIndex((call) => call.tools.includes(READ_WINDOW))
        assert.ok(first >= 0 && first < normalRead && normalRead < back)
        assert.ok(calls.slice(first + 1, normalRead).some((call) => call.desktop && !call.oldReport))
        assert.equal(calls[normalRead]?.oldReport, true)
        // A new window does not settle the file-reading part of this task.
        assert.equal(calls[back + 1]?.desktop, false)
        assert.equal(calls[back + 1]?.oldReport, true)
        assert.equal(calls[first]?.desktop, false)
        assert.ok(calls[first]?.policy)
        assert.equal(calls[normalRead]?.policy, calls[first]?.policy)
        const target = CONFIG_STATE.getModelState().getAgentTarget()
        const levels = getLLMModelCatalogEntry(target.provider, target.model)?.reasoning ?? []
        const minimum = levels.find((level) => level !== 'auto' && level !== 'none')
        const configured = CONFIG_STATE.getModelSettingsState().getSettings(target).reasoning
        if (configured === 'none') {
          assert.ok(calls.filter((call) => call.desktop).every((call) => call.policy === calls[first]?.policy))
        } else if (minimum) {
          const effort = minimum === 'on' ? 'unspecified' : minimum
          assert.ok(calls.some((call) =>
            call.desktop && call.policy === `effort=${effort} | effort_source=desktop`
          ))
        }

        return { calls }
      } finally {
        prototype.callAgentModel = original
        LogHelper.debug = debug
      }
    })
  }
}

export default scenario
