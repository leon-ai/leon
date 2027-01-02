import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'

import {
  buildBoundedToolObservation,
  prepareAgentModelContext,
  projectCommandSession,
  projectImplicitSourcePage,
  projectSettledAgentEvidence,
  resolveAgentContextRecoveryTriggerTokens,
  resolveAgentMaxOutputTokens,
  retainRecentToolImages,
  reuseToolContext
} from '@/core/llm-manager/llm-duties/react-llm-duty/agent-context-budget'
import {
  completeCommandEvidence,
  completeFileInventory
} from '@/core/llm-manager/llm-duties/react-llm-duty/agent-evidence'
import { DesktopInteractionLoop } from '@/core/llm-manager/llm-duties/react-llm-duty/desktop-interaction-loop'
import { AGENT_PLAN_TOOL_NAME, AGENT_SKILL_TOOL_NAME } from '@/core/llm-manager/llm-duties/react-llm-duty/agent-constants'
import { isNativeDesktopTurn, projectDesktopAgentContext, resumeDesktopContext } from '@/core/llm-manager/llm-duties/react-llm-duty/desktop-focus'
import { nativeWindow, verifiedActionAnswer, verifiedButtonAnswer } from '@/core/llm-manager/llm-duties/react-llm-duty/desktop-evidence'
import { projectDesktopTools } from '@/core/llm-manager/llm-duties/react-llm-duty/desktop-tools'
import { LOCAL_LLM_CONTEXT_WINDOW_TOKENS, resolveContextCompactionTriggerTokens } from '@/core/llm-manager/model-context-windows'
import type {
  AgentToolTranscriptMessage,
  OpenAITool,
  OpenAIToolCall
} from '@/core/llm-manager/types'
import { LLMProviders } from '@/core/llm-manager/types'
import { AGENT_IMAGE_BATCH_MAX_BYTES, TOOL_RESULT_INLINE_MAX_CHARS } from '@/constants'
import {
  completeAgentImageBatch,
  prepareAgentImageBatch,
  projectAgentImageBatch
} from '@/core/llm-manager/llm-duties/react-llm-duty/agent-image-batches'

function createToolCall(id: string): OpenAIToolCall {
  return {
    id,
    type: 'function',
    function: {
      name: 'test__shell__run',
      arguments: JSON.stringify({ command: `inspect-${id}` })
    }
  }
}

function createComputerUseToolCall(
  id: string,
  action = 'get_window_state'
): OpenAIToolCall {
  return {
    id,
    type: 'function',
    function: {
      name: `computer_use__cua__${action}`,
      arguments: JSON.stringify({ pid: 42, window_id: 7 })
    }
  }
}

function appendToolExchange(
  transcript: AgentToolTranscriptMessage[],
  id: string,
  content: string
): void {
  transcript.push(
    {
      role: 'assistant',
      content: '',
      toolCalls: [createToolCall(id)]
    },
    {
      role: 'tool',
      toolCallId: id,
      toolName: 'test__shell__run',
      content
    }
  )
}

describe('agent context budget', () => {
  it.each([
    { evidence: 'a screenshot', output: {}, screenshot: true, focused: true },
    { evidence: 'a Markdown tree', output: { result: {
      tree_markdown: '- [0] button "Save"', returned_element_count: 1
    } }, focused: true },
    { evidence: 'a screenshot and structured tree', output: { result: {
      elements: [{ role: 'button', label: 'Save' }]
    } }, screenshot: true, focused: true },
    { evidence: 'a post-action tree', action: 'act', output: { post_action_state: {
      elements: [{ role: 'label', label: 'Saved' }]
    } }, focused: true },
    { evidence: 'an empty tree', output: { result: {
      tree_markdown: 'No elements matched.', element_count: 1, returned_element_count: 0
    } }, focused: false },
    { evidence: 'an input receipt', action: 'click', output: { result: { effect: 'delivered' } }, focused: false },
    { evidence: 'a failed post-action observation', action: 'click', output: {
      result: { elements: [{ role: 'button', label: 'Save' }] },
      post_action_state: { success: false }
    }, focused: false }
  ])('selects desktop focus from the latest result with $evidence', ({
    output, screenshot, focused, action
  }) => {
    const image = { dataBase64: 'ZnJhbWU=', mediaType: 'image/png' }
    const latestCall = createComputerUseToolCall('latest', action)
    const transcript: AgentToolTranscriptMessage[] = [
      { role: 'user', content: 'Check the current document state.' },
      { role: 'assistant', content: '', toolCalls: [createComputerUseToolCall('initial')] },
      { role: 'tool', toolCallId: 'initial', toolName: 'computer_use__cua__get_window_state',
        content: '{"status":"success"}', files: [image] },
      { role: 'assistant', content: '', toolCalls: [latestCall] },
      { role: 'tool', toolCallId: latestCall.id, toolName: latestCall.function.name,
        content: JSON.stringify({
          status: 'success',
          data: { output: { result: { ...output, success: true } } }
        }),
        ...(screenshot ? { files: [image] } : {}) }
    ]

    expect(projectDesktopAgentContext(transcript)).toEqual(focused ? transcript : null)
  })

  it('keeps the focused request prefix stable when appending a native tool result', async () => {
    const transcript: AgentToolTranscriptMessage[] = [{ role: 'user', content: 'Inspect both windows.' }]
    const requests: AgentToolTranscriptMessage[][] = []
    for (const id of ['first', 'second']) {
      const call = createComputerUseToolCall(id, 'observe')
      transcript.push(
        { role: 'assistant', content: '', toolCalls: [call] },
        { role: 'tool', toolCallId: id, toolName: call.function.name,
          content: JSON.stringify({ status: 'success', data: { output: { result: {
            tree_markdown: id, element_count: 1
          } } } }) }
      )
      await new DesktopInteractionLoop().next(transcript, [], { isRecoveryAttempt: false }, async (messages, options) => {
        expect(options.interactionFocus).toBe('desktop')
        requests.push(messages)
        return { textContent: 'Checked.' }
      }, () => {})
    }
    expect(requests[1]!.slice(0, requests[0]!.length)).toEqual(requests[0])
    expect(transcript).toHaveLength(5)
  })

  it('keeps earlier tools out of continued native decisions and restores them on handoff', async () => {
    const history: AgentToolTranscriptMessage[] = [{ role: 'user', content: 'Keep the original.' }]
    appendToolExchange(history, 'earlier', 'Prior tool result')
    history.push({ role: 'assistant', content: 'Found the file.' }, { role: 'user', content: 'Inspect it.' })
    const loop = new DesktopInteractionLoop()
    const next = createComputerUseToolCall('second', 'observe')
    const decisions: (string | undefined)[] = []
    for (const call of [createComputerUseToolCall('first', 'observe'), next]) {
      history.push(
        { role: 'assistant', content: '', toolCalls: [call] },
        { role: 'tool', toolCallId: call.id, toolName: call.function.name,
          content: JSON.stringify({ status: 'success', data: { output: { result: {
            pid: 42, window_id: 7, snapshot_id: call.id, tree_markdown: 'Ready', element_count: 1
          } } } }) }
      )
      await loop.next(history, [], { isRecoveryAttempt: false }, async (view, options) => {
        decisions.push(options.interactionFocus)
        if (!options.interactionFocus) {
          expect(view).toEqual(history)
          return { textContent: 'Done.' }
        }
        expect(view.slice(0, 3)).toEqual([history[0], history[3], history[4]])
        expect(view).not.toContain(history[2])
        expect(view).toContain(history.at(-1))
        return { toolCalls: [call === next ? createToolCall('other') : next] }
      }, () => {})
    }
    expect(decisions).toEqual(['desktop', 'desktop', undefined])
    expect(history).toHaveLength(9)
  })

  it('reuses the preceding text view within a pair and archives both on the next window update', () => {
    const history: AgentToolTranscriptMessage[] = [{ role: 'user', content: 'Check the status.' }]
    const views = ['initial', 'working', 'done'].map((id) => {
      const call = createComputerUseToolCall(id, 'observe')
      history.push(
        { role: 'assistant', content: '', toolCalls: [call] },
        { role: 'tool', toolCallId: id, toolName: call.function.name,
          content: JSON.stringify({ status: 'success', output_log_path: id, data: { output: { result: {
            pid: 42, window_id: 7, snapshot_id: id, tree_markdown: id, element_count: 1
          } } } }) }
      )
      return projectDesktopAgentContext(history)!
    })
    expect(views[1]!.slice(0, views[0]!.length)).toEqual(views[0])
    for (const index of [2, 4]) {
      expect(JSON.parse(views[2]![index]!.content as string)).toMatchObject({ observation_compacted: true })
    }
    expect(views[2]!.slice(-2)).toEqual(history.slice(-2))
  })

  it('drops a large superseded tree within a pair without changing the saved transcript', () => {
    const history: AgentToolTranscriptMessage[] = [{ role: 'user', content: 'Read the result.' }]
    for (const id of ['first', 'last']) {
      const call = createComputerUseToolCall(id, 'observe')
      history.push(
        { role: 'assistant', content: '', toolCalls: [call] },
        { role: 'tool', toolCallId: id, toolName: call.function.name,
          content: JSON.stringify({ status: 'success', output_log_path: id, data: { output: { result: {
            pid: 42, window_id: 7, snapshot_id: id, tree_markdown: id.repeat(2_000), element_count: 100
          } } } }) }
      )
    }
    const view = projectDesktopAgentContext(history)!
    expect(JSON.parse(view[2]!.content as string)).toMatchObject({ observation_compacted: true, output_log_path: 'first' })
    expect(history[2]!.content).toContain('first'.repeat(2_000))
    expect(view.slice(-2)).toEqual(history.slice(-2))
  })

  it('archives only reloadable snapshots replaced by a full view of the same window', () => {
    const history: AgentToolTranscriptMessage[] = [{ role: 'user', content: 'Check the new status.' }]
    const image = { dataBase64: 'ZnJhbWU=', mediaType: 'image/png' }
    const capture = (id: string, windowId: number, flags: Record<string, unknown> = {}): void => {
      const call = createComputerUseToolCall(id, 'observe')
      history.push(
        { role: 'assistant', content: '', toolCalls: [call] },
        { role: 'tool', toolCallId: id, toolName: call.function.name, files: [image],
          content: JSON.stringify({
            status: 'success', output_log_path: id, ...flags,
            data: { output: { result: {
              pid: 42, window_id: windowId, snapshot_id: id, tree_markdown: id, element_count: 1
            } } }
          }) }
      )
    }
    capture('other', 8)
    capture('retained', 7, { execution: { id: 'retained' } })
    capture('offline', 7, { output_log_path: null })
    capture('old', 7)
    capture('new', 7)
    const projected = projectDesktopAgentContext(history)!
    expect(projected.slice(0, 8)).toEqual(history.slice(0, 8))
    expect(projected[8]).not.toHaveProperty('files')
    expect(JSON.parse(projected[8]!.content as string)).toMatchObject({
      observation_compacted: true, output_log_path: 'old'
    })
    expect(history[8]).toMatchObject({ files: [image] })
    expect(projected.slice(-2)).toEqual(history.slice(-2))
  })

  it.each([{ truncated: true }, { elements_complete: false }, { tree_diff: 'delta' }, { degraded: true }])(
    'keeps the complete baseline when the same window returns %o', (partial) => {
      const history: AgentToolTranscriptMessage[] = [{ role: 'user', content: 'Compare the two views.' }]
      for (const id of ['original', 'intermediate', 'latest']) {
        const call = createComputerUseToolCall(id, 'observe')
        history.push(
          { role: 'assistant', content: '', toolCalls: [call] },
          { role: 'tool', toolCallId: id, toolName: call.function.name,
            content: JSON.stringify({ status: 'success', output_log_path: id, data: { output: { result: {
              pid: 42, window_id: 7, snapshot_id: id, tree_markdown: id.repeat(2_000), element_count: 5,
              ...(id === 'original' ? { elements_complete: true } : partial)
            } } } }) }
        )
      }
      expect(projectDesktopAgentContext(history)).toEqual('degraded' in partial ? null : history)
    }
  )

  it.each(['selection', 'dialog'])('only closes a simple verified %s after the model opts in', async (mode) => {
    const select = mode === 'selection'
    const read = createComputerUseToolCall('view', 'observe')
    const act = createComputerUseToolCall('act', 'act')
    const target = { kind: 'window', pid: 42, window_id: 7 }
    const dialog = { ...target, window_id: 9 }
    const owner = select ? 'Select Alpha and Bravo.' : 'Click Edit and fill City with Oslo in Contact.'
    const view = { ...target, snapshot_id: 'initial', tree_markdown: 'Ready', element_count: 1 }
    const final = { ...(select ? target : dialog), snapshot_id: 'new', window_title: 'Contact' }
    const names = ['Alpha', 'Bravo']
    const edits = [
      { action: 'click', parameters: { name: 'Edit' } },
      { action: 'set_value', wait_for_window: 'Contact', parameters: { role: 'AXTextField', name: 'City', value: 'Oslo' } }
    ]
    const args = { target, finish_if_verified: true, ...(select ? { select: names } : { steps: edits }) }
    const steps = select ? names.map((name) => ({ action: 'click', name, success: true }))
      : [{ action: 'click', success: true }, { action: 'set_value', resolved_target: dialog, success: true }]
    const result = {
      planned_action_count: 2, completed_action_count: 2, verified: true, success: true, steps,
      ...(select ? { native_batch: true, selected: names } : { capture_target: dialog }), post_action_state: final
    }
    const history: AgentToolTranscriptMessage[] = [
      { role: 'user', content: owner }, { role: 'assistant', content: '', toolCalls: [read] },
      { role: 'tool', toolName: read.function.name, toolCallId: read.id,
        content: JSON.stringify({ status: 'success', data: { output: { result: view } } }) }
    ]
    act.function.arguments = JSON.stringify(args)
    const proposal = await new DesktopInteractionLoop().next(history, [], { isRecoveryAttempt: false },
      async () => ({ toolCalls: [act] }), () => {})
    expect(proposal?.verifyToolAnswer).toBe(verifiedActionAnswer)
    const answer = (change = {}, input = {}, request = owner, warning = false): string | null => {
      act.function.arguments = JSON.stringify({ ...args, ...input })
      return verifiedActionAnswer([{ role: 'user', content: request }, ...history.slice(1),
        { role: 'assistant', content: '', toolCalls: [act] }, {
          role: 'tool', toolName: act.function.name, toolCallId: act.id,
          content: JSON.stringify({ status: 'success', computer_use_convergence: warning,
            data: { output: { result: { ...result, ...change } } } })
        }])
    }
    expect(answer()).toBe(select ? 'I selected Alpha, Bravo.' : 'I filled City and left Contact open.')
    expect(answer({}, { finish_if_verified: false })).toBeNull()
    expect(answer({}, { target: { ...target, window_id: 8 } })).toBeNull()
    expect(answer({}, { focus: { x: 1, y: 2 } })).toBeNull()
    expect(answer({ steps: [{ ...steps[0], success: false }, steps[1]] })).toBeNull()
    expect(answer({ steps: [steps[0], { ...steps[1], skipped: true }], completed_action_count: 1 })).not.toBeNull()
    expect(answer({}, {}, 'Do the usual.')).toBeNull()
    expect(answer({}, {}, owner, true)).toBeNull()
    for (const change of [
      { verified: false }, { success: false }, { completed_action_count: 1 }, { steps: [steps[0]] },
      { post_action_state: { ...final, snapshot_id: 'initial' } }, { post_action_state: { ...final, truncated: true } },
      { post_action_state: { ...final, pid: 43 } }, { post_action_state: { ...final, window_id: 10 } },
      select ? { selected: ['Alpha', 'Charlie'] } : { capture_target: target }
    ]) expect(answer(change)).toBeNull()
    if (!select) {
      expect(answer({}, { steps: [{ action: 'hotkey' }, edits[1]] })).toBeNull()
      expect(answer({}, { steps: [edits[0], { ...edits[1], wait_for_window: 'Other' }] })).toBeNull()
    }
  })

  it('only answers with a changed display after the whole button sequence in the same window', () => {
    const call = createComputerUseToolCall('view')
    const press = createComputerUseToolCall('press', 'press_buttons')
    const win = { pid: 42, window_id: 7 }
    const label = 'Balance'
    press.function.arguments = JSON.stringify({ ...win, buttons: ['Add', 'Total'], finish_if_number: 31 })
    const answer = (override: object, count = 2): string | null => {
      const initial = { ...win, snapshot_id: 'initial', numeric_display: { label, value: 0 } }
      const final = { ...win, snapshot_id: 'final', numeric_display: { label, value: 31 }, ...override }
      const receipt = (state: object): string => JSON.stringify({ status: 'success',
        ...(state === final ? { computer_use_convergence: 'Check the effect.' } : {}),
        data: { output: {
        result: { success: true, completed_action_count: count, post_action_state: state }
      } } })
      return verifiedButtonAnswer([
        { role: 'user', content: 'Press Add then Total and tell me the balance.' },
        { role: 'assistant', content: '', toolCalls: [call] },
        { role: 'tool', toolCallId: call.id, toolName: call.function.name, content: receipt(initial) },
        { role: 'assistant', content: '', toolCalls: [press] },
        { role: 'tool', toolCallId: press.id, toolName: press.function.name, content: receipt(final) }
      ])
    }
    expect(answer({})).toBe('31')
    expect(answer({}, 1)).toBeNull()
    for (const changed of [
      { window_id: 12 }, { degraded: true }, { snapshot_id: 'initial' },
      { numeric_display: { label, value: 0 } }, { numeric_display: { label, value: 'secret' } },
      { numeric_display: { label, value: 30 } }, { truncated: true },
      { numeric_display: { label: 'Subtotal', value: 31 } }
    ]) expect(answer(changed)).toBeNull()
  })

  it.each(['compact', 'explicit'])('requires matching document and sheet evidence for a %s save', (form) => {
    const text = 'Meeting notes'
    const target = { kind: 'window', pid: 42, window_id: 7 }
    const panel = { pid: 42, window_id: 10 }
    const history: AgentToolTranscriptMessage[] = [
      { role: 'user', content: 'Save “Meeting notes” to Draft in my Reports folder.' }
    ]
    const evidence = {
      ...target, snapshot_id: 'saved', document_path: '/home/local/Reports/Draft.rtf',
      document_home_path: '~/Reports/Draft.rtf', document_text_sha256: createHash('sha256').update(text).digest('hex')
    }
    const append = (name: string, args: object, state: object): void => {
      const call = createComputerUseToolCall(name, name)
      call.function.arguments = JSON.stringify(args)
      history.push({ role: 'assistant', content: '', toolCalls: [call] }, {
        role: 'tool', toolName: call.function.name, toolCallId: call.id,
        content: JSON.stringify({ status: 'success', data: { output: { result: { post_action_state: state } } } })
      })
    }
    const keys = ['cmd', 's']
    const steps = form === 'compact' ? [{ text }, { keys }] : [
      { action: 'type_text', parameters: { text } }, { action: 'hotkey', parameters: { keys } }
    ]
    append('act', { target, steps }, { ...panel, snapshot_id: 'sheet' })
    append('prepare_save', { ...panel, directory: '~/Reports', filename: 'Draft' }, { ...panel, snapshot_id: 'prepared' })
    expect(verifiedButtonAnswer(history)).toBeNull()
    for (const wrong of [
      { document_home_path: '~/Other/Draft.rtf' }, { document_text_sha256: 'other' },
      { window_id: 21 }, { document_path: undefined }, { document_path: '/elsewhere/Draft.rtf' }, { degraded: true }
    ]) {
      append('press_buttons', { ...panel, buttons: ['Save'], finish_if_saved: true }, { ...evidence, ...wrong })
      expect(verifiedButtonAnswer(history)).toBeNull()
      history.splice(-2)
    }
    append('press_buttons', { ...panel, buttons: ['Save'] }, evidence)
    expect(verifiedButtonAnswer(history)).toBeNull()
    history.splice(-2)
    append('press_buttons', { ...panel, buttons: ['Save'], finish_if_saved: true }, evidence)
    expect(verifiedButtonAnswer(history)).toBe('[FILE_PATH]/home/local/Reports/Draft.rtf[/FILE_PATH]')
    const prepared = history[3]
    if (prepared?.role !== 'assistant' || !prepared.toolCalls?.[0]) throw new Error('Expected prepared sheet')
    prepared.toolCalls[0].function.arguments = JSON.stringify({ ...panel, directory: '~/Reports', filename: 'Draft.rtf' })
    expect(verifiedButtonAnswer(history)).toBe('[FILE_PATH]/home/local/Reports/Draft.rtf[/FILE_PATH]')
    history[0] = { role: 'user', content: 'Save “Meeting notes” to Draft.txt in my Reports folder.' }
    expect(verifiedButtonAnswer(history)).toBeNull()
    prepared.toolCalls[0].function.arguments = JSON.stringify({ ...panel, directory: '~/Reports', filename: 'Draft' })
    expect(verifiedButtonAnswer(history)).toBeNull()
  })

  it('keeps the latest parent view when a new sheet takes focus', () => {
    const history: AgentToolTranscriptMessage[] = [{ role: 'user', content: 'Verify the document and dialog.' }]
    for (const [id, windowId] of [['draft', 7], ['saved', 7], ['dialog', 8]] as const) {
      const call = createComputerUseToolCall(id, 'observe')
      history.push(
        { role: 'assistant', content: '', toolCalls: [call] },
        { role: 'tool', toolCallId: id, toolName: call.function.name,
          files: [{ mediaType: 'image/png', dataBase64: 'ZnJhbWU=' }],
          content: JSON.stringify({ status: 'success', output_log_path: id, data: { output: { result: {
            pid: 42, window_id: windowId, snapshot_id: id, tree_markdown: id, element_count: 1, elements_complete: true
          } } } }) }
      )
    }
    const projected = projectDesktopAgentContext(history)!
    expect(projected[2]).not.toHaveProperty('files')
    expect(projected.slice(3)).toEqual(history.slice(3))
    expect(history[2]).toHaveProperty('files')
  })

  it('streams a desktop answer only after a fresh window following mixed work', async () => {
    const other = createToolCall('other')
    const initial = createComputerUseToolCall('initial')
    const current = createComputerUseToolCall('current')
    const evidence = JSON.stringify({
      status: 'success', data: { output: { result: { success: true, result: {
        pid: 42, window_id: 7, snapshot_id: 'recent', tree_markdown: 'Ready', element_count: 1
      } } } }
    })
    const history: AgentToolTranscriptMessage[] = [
      { role: 'user', content: 'Inspect the window and report any errors.' },
      { role: 'assistant', content: '', toolCalls: [initial, other] },
      { role: 'tool', toolCallId: initial.id, toolName: initial.function.name, content: evidence },
      { role: 'tool', toolCallId: other.id, toolName: other.function.name, content: 'Command rejected' }
    ]
    const decide = async (focused: boolean): Promise<void> => {
      const response = await new DesktopInteractionLoop().next(history, [], {
        isRecoveryAttempt: false, deferAnswerStream: true
      }, async (messages, options) => {
        expect(options.interactionFocus).toBe(focused ? 'desktop' : undefined)
        const original = messages.filter((message) => history.includes(message))
        expect(original).toEqual(history)
        expect(messages).toHaveLength(history.length + Number(focused))
        expect(options.deferAnswerStream).toBe(!focused)
        return { textContent: 'The command was rejected.' }
      }, () => {})
      expect(Boolean(response?.isInteractionAnswer)).toBe(focused)
      expect(response?.verifyToolAnswer).toBeUndefined()
    }
    await decide(false)
    history.push(
      { role: 'assistant', content: '', toolCalls: [current] },
      { role: 'tool', toolCallId: current.id, toolName: current.function.name, content: evidence }
    )
    // Replaying the pre-switch snapshot cannot restore focus.
    await decide(false)
    const last = history.at(-1)!
    last.content = evidence.replace('recent', 'updated')
    await decide(true)
    last.content = JSON.stringify({ status: 'error' })
    await decide(false)
  })

  it('follows the latest source across tool switches, runtime metadata and owner updates', async () => {
    const history: AgentToolTranscriptMessage[] = [{ role: 'user', content: 'Compare both sources.' }]
    const inspect = (id: string, extra = {}): void => {
      const call = createComputerUseToolCall(id)
      history.push(
        { role: 'assistant', content: '', toolCalls: [call] },
        { role: 'tool', toolCallId: id, toolName: call.function.name, content: JSON.stringify({
          status: 'success', ...extra, data: { output: { result: {
            pid: 42, window_id: 7, snapshot_id: id, tree_markdown: 'Ready', element_count: 1
          } } }
        }) },
        { role: 'user', content: 'Runtime metadata', runtimeContext: { elapsed_ms: 100 } }
      )
    }
    const decide = async (focused: boolean, nativeFallback = false): Promise<void> => {
      const result = await new DesktopInteractionLoop().next(history, [], { isRecoveryAttempt: false }, async (messages, options) => {
        expect(options.interactionFocus).toBe(focused ? 'desktop' : undefined)
        const original = messages.filter((message) => history.includes(message))
        expect(original).toEqual(history)
        expect(messages).toHaveLength(history.length + Number(focused || nativeFallback))
        if (nativeFallback) expect(messages.at(-1)).toMatchObject({ role: 'user', runtimeContext: { desktop_reply: expect.any(String) } })
        return { textContent: 'Ready' }
      }, () => {})
      expect(Boolean(result?.isInteractionAnswer)).toBe(focused)
    }
    inspect('stalled', { computer_use_convergence: 'Repeated input' })
    await decide(false, true)
    appendToolExchange(history, 'direct', 'First source')
    await decide(false)
    inspect('updated')
    await decide(true)
    appendToolExchange(history, 'second', 'Second source')
    await decide(false)
    inspect('again')
    await decide(true)
    history.push({ role: 'user', content: 'Stop using the window.' })
    await decide(false)
  })

  it.each(['receipt', 'error', 'diff'])('keeps the last complete view and pending work after a desktop %s', async (mode) => {
    const history: AgentToolTranscriptMessage[] = [{ role: 'user', content: 'Verify both windows.' }]
    const capture = (id: string, pid: number, state: object): void => {
      const call = createComputerUseToolCall(id)
      history.push(
        { role: 'assistant', content: '', toolCalls: [call] },
        { role: 'tool', toolCallId: id, toolName: call.function.name, content: JSON.stringify({
          status: 'success', output_log_path: id, data: { output: { result: {
            pid, window_id: 7, snapshot_id: id, element_count: 20, tree_markdown: id.repeat(800), ...state
          } } }
        }) }
      )
    }
    capture('unrelated', 18, { elements_complete: true })
    capture('superseded', 42, { elements_complete: true })
    capture('baseline', 42, { elements_complete: true })
    capture('change', 42, { tree_diff: 'updated', elements_complete: false })
    if (mode !== 'diff') {
      const action = createComputerUseToolCall('input', 'act')
      history.push({ role: 'assistant', content: '', toolCalls: [action] }, {
        role: 'tool', toolCallId: action.id, toolName: action.function.name,
        content: JSON.stringify({ status: mode === 'error' ? 'error' : 'success', message: 'Check the result.' })
      })
    }
    const original = structuredClone(history)
    await new DesktopInteractionLoop().next(history, [], { isRecoveryAttempt: false }, async (view, options) => {
      expect(options.interactionFocus).toBe(mode === 'diff' ? 'desktop' : undefined)
      const tools = view.filter((message) => message.role === 'tool')
      expect(tools[0]).toEqual(history[2])
      expect(JSON.parse(tools[1]!.content)).toMatchObject({ observation_compacted: true, output_log_path: 'superseded' })
      expect(tools.slice(2)).toEqual(history.slice(5).filter((message) => message.role === 'tool'))
      return { textContent: 'Still checking.' }
    }, () => {})
    expect(history).toEqual(original)
    appendToolExchange(history, 'lookup', 'Another source')
    await new DesktopInteractionLoop().next(history, [], { isRecoveryAttempt: false }, async (view, options) => {
      expect(options.interactionFocus).toBeUndefined()
      expect(view).toEqual(history)
      return { textContent: 'Checked.' }
    }, () => {})
  })

  it('bounds repeated partial trees while keeping the latest view, baseline, action and source', async () => {
    const history: AgentToolTranscriptMessage[] = [{ role: 'user', content: 'Check the updated selection.' }]
    for (const id of ['baseline', 'offline', 'old', 'recent', 'current']) {
      const call = createComputerUseToolCall(id, 'act')
      history.push({ role: 'assistant', content: '', toolCalls: [call] }, {
        role: 'tool', toolCallId: id, toolName: call.function.name, content: JSON.stringify({
          status: 'success', output_log_path: id === 'offline' ? undefined : id,
          data: { output: { result: { effect: 'delivered', post_action_state: {
            pid: 42, window_id: 7, snapshot_id: id, tree_markdown: id.repeat(2_000),
            element_count: 100, elements_complete: id === 'baseline', truncated: false
          } } } }
        })
      })
    }
    const original = structuredClone(history)
    await new DesktopInteractionLoop().next(history, [], { isRecoveryAttempt: false }, async (view) => {
      const frames = view.filter((message) => message.role === 'tool')
      expect(frames.filter((frame) => frame.toolCallId !== 'old')).toEqual(
        history.filter((message) => message.role === 'tool' && message.toolCallId !== 'old')
      )
      const older = frames[2]!
      expect(older.content.length).toBeLessThan(history[6]!.content!.length)
      expect(JSON.parse(older.content)).toMatchObject({
        output_log_path: 'old', data: { output: { result: {
          effect: 'delivered', post_action_state: { elements_complete: false, snapshot_id: 'old' }
        } } }
      })
      return { textContent: 'Updated.' }
    }, () => {})
    expect(history).toEqual(original)
    const recent = history.at(-3)!
    const unfiltered = recent.content
    const filtered = JSON.parse(recent.content as string)
    filtered.data.output.result.post_action_state.returned_element_count = 2
    recent.content = JSON.stringify(filtered)
    expect(projectDesktopAgentContext(history)).toEqual(history)
    recent.content = unfiltered

    const latest = history.at(-1)!
    const delta = JSON.parse(latest.content as string)
    delta.data.output.result.post_action_state.tree_diff = 'Updated selection'
    latest.content = JSON.stringify(delta)
    expect(projectDesktopAgentContext(history)).toEqual(history)
  })

  it('bounds logged partial trees across browser handoff without losing the current selection or changing the transcript', async () => {
    const history: AgentToolTranscriptMessage[] = [{ role: 'user', content: 'Attach my selection.' }]
    for (const id of ['old', 'new']) {
      const read = createComputerUseToolCall(id, 'observe')
      history.push({ role: 'assistant', content: '', toolCalls: [read] }, {
        role: 'tool', toolName: read.function.name, toolCallId: id,
        content: JSON.stringify({ status: 'success', output_log_path: id, data: { output: { result: {
          pid: 42, window_id: 7, snapshot_id: id, tree_markdown: id.repeat(3_000), element_count: 40,
          returned_element_count: 40, total_element_count: 40, elements_complete: false, truncated: false
        } } } })
      })
    }
    const original = structuredClone(history)
    const view = projectDesktopAgentContext(history)!
    expect(view[2]!.content!.length).toBeLessThan(2_000)
    expect(view[4]).toEqual(original[4])
    const call = createComputerUseToolCall('tab')
    call.function = { name: 'browser_use__browser-use__inspect', arguments: '{}' }
    history.push({ role: 'assistant', content: '', toolCalls: [call] }, {
      role: 'tool', toolName: call.function.name, toolCallId: call.id,
      content: JSON.stringify({ status: 'success', data: { output: { result: { success: true, observation: {
        tab_id: 'tab', state_id: 'page', url: 'https://example.org', items: [{ selector: '#next' }]
      } } } } })
    })
    await new DesktopInteractionLoop().next(history, [], { isRecoveryAttempt: false }, async (messages, options) => {
      expect(options.interactionFocus).toBe('browser')
      expect(messages.filter((m) => m.role === 'tool').slice(0, 2)).toEqual([view[2], original[4]])
      return { textContent: 'Checked.' }
    }, () => {})
    expect(history.slice(0, original.length)).toEqual(original)
  })

  it.each([
    ['recent.png', false, [undefined, 1, 1]],
    ['other.png', false, [1, 1, 1]],
    ['recent.png', true, [undefined, undefined, 1]],
    ['other.png', true, [undefined, 1, 1]]
  ] as const)('replaces only logged frames with matching images (%s, full latest %s)', async (recent, full, expected) => {
    const history: AgentToolTranscriptMessage[] = [{ role: 'user', content: 'Update the selection.' }]
    for (const id of ['old', 'recent', 'current']) {
      const call = createComputerUseToolCall(id, 'observe')
      const filename = id === 'recent' ? recent : id + '.png'
      history.push({ role: 'assistant', content: '', toolCalls: [call] }, {
        role: 'tool', toolName: call.function.name, toolCallId: id,
        files: [{ filename, dataBase64: 'AA==', mediaType: 'image/png' }],
        content: JSON.stringify({
          status: 'success', output_log_path: id, computer_use_convergence: id === 'old' ? 'Check previous input' : undefined,
          data: { output: { result: {
            pid: 42, window_id: 7, snapshot_id: id, tree_markdown: 'Selection'.repeat(1_000),
            ...(full && id === 'current' ? {
              screenshot_frame_valid: true, returned_element_count: 3, total_element_count: 3
            } : {}),
            element_count: 3, elements_complete: false, truncated: false, artifacts: [{ path: '/tmp/' + id + '.jpg', mime_type: 'image/jpeg' }]
          } } }
        })
      })
    }
    const original = structuredClone(history)
    await new DesktopInteractionLoop().next(history, [], { isRecoveryAttempt: false }, async (view) => {
      const frames = view.filter((message) => message.role === 'tool')
      expect(frames.map((message) => message.files?.length)).toEqual(expected)
      expect(frames[0]!.content).toContain('Check previous input')
      expect(frames[0]!.content.length).toBeLessThan(frames[full ? 2 : 1]!.content.length)
      if (full) expect(frames[1]!.content.length).toBeLessThan(frames[2]!.content.length)
      return { textContent: 'Updated.' }
    }, () => {})
    expect(history).toEqual(original)
  })

  it.each(['live', 'missing tool', 'missing plan', 'empty plan', 'prior plan', 'partial', 'failed', 'interrupted', 'recovery'])(
    'reconciles a plan inside a settled desktop turn only (%s)', async (mode) => {
      const loop = new DesktopInteractionLoop()
      const plan: OpenAITool = { type: 'function', function: {
        name: AGENT_PLAN_TOOL_NAME, description: 'Record progress', parameters: { type: 'object' }
      } }
      const history: AgentToolTranscriptMessage[] = [{ role: 'user', content: 'Process the queue in order.' }]
      const reported = { inspect: { status: 'in_progress' } }
      if (mode === 'prior plan') history.unshift({ role: 'user', content: 'Earlier plan.', runtimeContext: { reported_plan: reported } })
      const observe = (id: string): void => {
        const call = createComputerUseToolCall(id, 'observe')
        history.push({ role: 'assistant', content: '', toolCalls: [call] }, {
          role: 'tool', toolCallId: id, toolName: call.function.name, content: JSON.stringify({
            status: id === 'second' && mode === 'failed' ? 'error' : 'success',
            data: { output: { result: {
              pid: 42, window_id: 7, snapshot_id: id, tree_markdown: 'Ready', element_count: 1,
              truncated: id === 'second' && mode === 'partial'
            } } }
          })
        })
      }
      observe('first')
      await loop.next(history, [plan], { isRecoveryAttempt: false }, async () => ({
        toolCalls: [createComputerUseToolCall('second', 'observe')]
      }), () => {})
      observe('second')
      if (mode === 'interrupted') history.push({ role: 'user', content: 'Wait.' })
      history.push({ role: 'user', content: 'Keep the last step pending.', runtimeContext: {
        reported_plan: mode === 'missing plan' || mode === 'prior plan' ? undefined : mode === 'empty plan' ? {} : reported
      } })
      const original = structuredClone(history)
      const answer = await loop.next(history, mode === 'missing tool' ? [] : [plan], {
        isRecoveryAttempt: mode === 'recovery', requiresPlanReconciliation: true, hasUnfinishedPlan: true,
        deferAnswerStream: true
      }, async (view, options, tools) => {
        expect(options.interactionFocus).toBe(mode === 'live' ? 'desktop' : undefined)
        expect(options.deferAnswerStream).toBe(true)
        if (mode === 'live') expect(tools).toContainEqual(plan)
        expect(view).toEqual(expect.arrayContaining(original))
        return { textContent: 'Work remains.' }
      }, () => {})
      expect(answer?.isInteractionAnswer).toBeFalsy()
      expect(history).toEqual(original)
    }
  )

  it('retains plan updates alongside device evidence without treating a plan as proof', async () => {
    const plan = createToolCall('plan')
    plan.function = { name: AGENT_PLAN_TOOL_NAME, arguments: '{}' }
    const read = createComputerUseToolCall('window', 'observe')
    const history: AgentToolTranscriptMessage[] = [
      { role: 'user', content: 'Inspect the window and report missing steps.' },
      { role: 'assistant', content: '', toolCalls: [read, plan] },
      { role: 'tool', toolCallId: read.id, toolName: read.function.name, content: JSON.stringify({
        status: 'success', data: { output: { result: {
          pid: 42, window_id: 7, snapshot_id: 'current', tree_markdown: 'Ready', element_count: 1
        } } }
      }) },
      { role: 'tool', toolCallId: plan.id, toolName: plan.function.name, content: 'Plan updated.' }
    ]
    const tools: OpenAITool[] = [{ type: 'function', function: {
      name: AGENT_PLAN_TOOL_NAME, description: 'Record progress', parameters: { type: 'object' }
    } }]
    expect(isNativeDesktopTurn(history)).toBe(true)
    const next = createComputerUseToolCall('next')
    const result = await new DesktopInteractionLoop().next(history, tools, { isRecoveryAttempt: false }, async (view, options) => {
      expect(options.interactionFocus).toBe('desktop')
      expect(view).toContain(history.at(-1))
      return { toolCalls: [plan, next] }
    }, () => {})
    expect(result?.toolCalls).toEqual([plan, next])
    for (const unfinished of [true, false]) {
      const answer = await new DesktopInteractionLoop().next(history, tools, {
        isRecoveryAttempt: false, hasUnfinishedPlan: unfinished, deferAnswerStream: unfinished
      }, async (_, options) => {
        expect(options.deferAnswerStream).toBe(unfinished)
        return { textContent: 'The window is ready.' }
      }, () => {})
      expect(Boolean(answer?.isInteractionAnswer)).toBe(!unfinished)
    }
    expect(isNativeDesktopTurn([history[0]!, { role: 'assistant', content: '', toolCalls: [plan] }, history[3]!])).toBe(false)
  })

  it('keeps discovery guidance alongside a fresh native view without treating discovery as input', async () => {
    const catalog = createToolCall('catalog')
    catalog.function = { name: 'search_tool_catalog', arguments: JSON.stringify({ query: 'viewer' }) }
    const read = createComputerUseToolCall('window')
    const history: AgentToolTranscriptMessage[] = [
      { role: 'user', content: 'Check the current window.' },
      { role: 'assistant', content: '', toolCalls: [read, catalog] },
      { role: 'tool', toolName: read.function.name, toolCallId: read.id, content: JSON.stringify({
        status: 'success', data: { output: { result: {
          pid: 18, window_id: 6, snapshot_id: 'active', tree_markdown: 'Ready', element_count: 1
        } } }
      }) },
      { role: 'tool', toolCallId: catalog.id, toolName: catalog.function.name, content: 'Viewer unavailable' }
    ]
    const decisions: string[] = []
    await new DesktopInteractionLoop().next(history, [], { isRecoveryAttempt: false }, async (messages, options) => {
      expect(options.interactionFocus).toBe('desktop')
      expect(messages).toContain(history.at(-1))
      return { textContent: 'Ready' }
    }, () => {}, undefined, (reason) => decisions.push(reason))
    expect(decisions).toEqual(['desktop observation'])
    expect(isNativeDesktopTurn(history)).toBe(true)
    appendToolExchange(history, 'external', 'External evidence')
    expect(projectDesktopAgentContext(history)).toBeNull()
    expect(isNativeDesktopTurn(history)).toBe(false)
  })

  it('keeps skill instructions and requires device proof for an automatic answer', async () => {
    const skill = createToolCall('skill')
    skill.function = { name: AGENT_SKILL_TOOL_NAME, arguments: JSON.stringify({ skill_id: 'editing' }) }
    const read = createComputerUseToolCall('read')
    const history: AgentToolTranscriptMessage[] = [
      { role: 'user', content: 'Inspect the open file.' },
      { role: 'assistant', content: '', toolCalls: [skill] },
      { role: 'tool', toolName: skill.function.name, toolCallId: skill.id, content: 'Keep the original.' },
      { role: 'assistant', content: '', toolCalls: [read] },
      { role: 'tool', toolName: read.function.name, toolCallId: read.id, content: JSON.stringify({
        status: 'success', data: { output: { result: {
          pid: 42, window_id: 7, snapshot_id: 'fresh', tree_markdown: 'Ready', element_count: 1
        } } }
      }) }
    ]
    expect(isNativeDesktopTurn(history)).toBe(true)
    const result = await new DesktopInteractionLoop().next(history, [], { isRecoveryAttempt: false, deferAnswerStream: true },
      async (messages, options) => {
        expect(options.interactionFocus).toBe('desktop')
        expect(options.deferAnswerStream).toBe(false)
        expect(messages).toContain(history[2])
        return { toolCalls: [createComputerUseToolCall('press', 'press_buttons')] }
      }, () => {})
    expect(result?.verifyToolAnswer).toBeUndefined()
    appendToolExchange(history, 'file', 'File inspected')
    expect(isNativeDesktopTurn(history)).toBe(false)
  })

  it('resumes navigation after a failed native operation only with a fresh, usable tree', async () => {
    const failed = createComputerUseToolCall('failed', 'act')
    const read = createComputerUseToolCall('fresh', 'observe')
    const history: AgentToolTranscriptMessage[] = [
      { role: 'user', content: 'Keep the original intact.' },
      { role: 'assistant', content: '', toolCalls: [failed] },
      { role: 'tool', toolName: failed.function.name, toolCallId: failed.id, content: '{"status":"error"}' },
      { role: 'assistant', content: '', toolCalls: [read] }
    ]
    const inspect = async (state: object, focused: boolean, warning = false): Promise<void> => {
      const messages: AgentToolTranscriptMessage[] = [...history, {
        role: 'tool', toolName: read.function.name, toolCallId: read.id,
        content: JSON.stringify({ status: 'success', computer_use_convergence: warning, data: { output: { result: {
          pid: 42, window_id: 7, snapshot_id: 'new', tree_markdown: 'Ready', element_count: 1, ...state
        } } } })
      }]
      const result = await new DesktopInteractionLoop().next(messages, [], { isRecoveryAttempt: false, deferAnswerStream: true },
        async (view, options) => {
          expect(options.interactionFocus).toBe(focused ? 'desktop' : undefined)
          expect(options.deferAnswerStream).toBe(!focused)
          expect(view).toContain(history[2])
          return { textContent: 'Ready' }
        }, () => {})
      expect(Boolean(result?.isInteractionAnswer)).toBe(focused)
      expect(messages).toHaveLength(5)
    }
    await inspect({}, true)
    const counted = { elements_complete: false, returned_element_count: 1, total_element_count: 1, truncated: false }
    await inspect(counted, true)
    await inspect({ ...counted, total_element_count: 2 }, false)
    await inspect({ ...counted, omitted_element_count: 1 }, false)
    await inspect({ ...counted, tree_diff: 'delta' }, false)
    await inspect({ ...counted, truncated: true }, false)
    await inspect({}, false, true)
    for (const invalid of [{ truncated: true }, { snapshot_id: undefined }, { degraded: true },
      { window_id: 9 }, { pid: 9 }, { elements_complete: false }, { tree_diff: 'partial' }, { element_count: 0 }]) {
      await inspect(invalid, false)
    }
  })

  it('keeps a stopped sequence visible when a fresh filtered read identifies the same window', () => {
    const failed = createComputerUseToolCall('failed', 'act')
    const read = createComputerUseToolCall('read', 'observe')
    const history = (windowId = 7, completed = 0, snapshot = 'fresh'): AgentToolTranscriptMessage[] => {
      failed.function.arguments = JSON.stringify({ target: { kind: 'window', pid: 42, window_id: windowId } })
      return [
        { role: 'user', content: 'Check the selected rows.' },
        { role: 'assistant', content: '', toolCalls: [failed] },
        { role: 'tool', toolCallId: failed.id, toolName: failed.function.name,
          content: JSON.stringify({ status: 'error', data: { output: { result: {
            success: false, completed_action_count: completed
          } } } }) },
        { role: 'assistant', content: '', toolCalls: [read] },
        { role: 'tool', toolCallId: read.id, toolName: read.function.name,
          content: JSON.stringify({ status: 'success', data: { output: { result: {
            pid: 42, window_id: 7, snapshot_id: snapshot, truncated: false, tree_markdown: 'Selected',
            elements_complete: false, returned_element_count: 1, element_count: 3
          } } } }) }
      ]
    }
    const fresh = history()
    expect(resumeDesktopContext(fresh)).toEqual(fresh)
    expect(verifiedActionAnswer(fresh)).toBeNull()
    expect(resumeDesktopContext([...fresh, ...history().slice(1)])).toBeNull()
    expect(resumeDesktopContext(history(8))).toBeNull()
    expect(resumeDesktopContext(history(7, 1))).toBeNull()
    expect(resumeDesktopContext(history(7, 0, ''))).toBeNull()
  })

  it('resumes from fresh evidence only after review dismissed a proposed clarification', () => {
    const question = createToolCall('question')
    question.function = { name: 'request_clarification', arguments: JSON.stringify({ question: 'Which window?' }) }
    const history: AgentToolTranscriptMessage[] = [
      { role: 'user', content: 'Read the selected document.' },
      { role: 'assistant', content: '', toolCalls: [question] },
      { role: 'tool', toolCallId: question.id, toolName: question.function.name, content: 'Clarification requested.' }
    ]
    const read = createComputerUseToolCall('read', 'observe')
    const fresh: AgentToolTranscriptMessage[] = [
      { role: 'assistant', content: '', toolCalls: [read] },
      { role: 'tool', toolCallId: read.id, toolName: read.function.name, content: JSON.stringify({
        status: 'success', data: { output: { result: {
          pid: 42, window_id: 7, snapshot_id: 'current', tree_markdown: 'Document', element_count: 1
        } } }
      }) }
    ]
    expect(resumeDesktopContext([...history, ...fresh])).toBeNull()
    const feedback = { role: 'user' as const, content: 'Inspect the selection.',
      runtimeContext: { clarification_review_feedback: 'Inspect the selection.' } }
    expect(resumeDesktopContext([...history, feedback])).toBeNull()
    expect(resumeDesktopContext([...history, feedback, ...fresh])).toEqual([...history, feedback, ...fresh])
    expect(resumeDesktopContext([...history, { ...feedback, runtimeContext: { elapsed_ms: 1 } }, ...fresh])).toBeNull()
  })

  it('shortens the discovery index only in the focused view and keeps toolkit selection', () => {
    const loader: OpenAITool = { type: 'function', function: {
      name: 'load_toolkit', description: 'Function index '.repeat(100),
      parameters: { type: 'object', properties: { toolkit_id: { enum: ['computer_use', 'file_system'] } } }
    } }
    const [focused] = projectDesktopTools([loader], [
      { role: 'tool', toolName: 'computer_use__cua__observe', toolCallId: 'ui', content: '{}' }
    ])
    expect(focused!.function.description!.length).toBeLessThan(loader.function.description!.length)
    expect(focused!.function.parameters).toEqual(loader.function.parameters)
  })

  it('requires an identified, valid capture to recover with a partial tree', () => {
    const failed = createComputerUseToolCall('failed', 'act')
    const read = createComputerUseToolCall('fresh', 'observe')
    const history: AgentToolTranscriptMessage[] = [
      { role: 'user', content: 'Keep the source intact.' },
      { role: 'assistant', content: '', toolCalls: [failed] },
      { role: 'tool', toolCallId: failed.id, toolName: failed.function.name, content: '{"status":"error"}' },
      { role: 'assistant', content: '', toolCalls: [read] }
    ]
    const resume = (filename: string, valid: boolean, visualId?: string): AgentToolTranscriptMessage[] | null =>
      resumeDesktopContext([...history, {
        role: 'tool', toolCallId: read.id, toolName: read.function.name,
        files: [{ filename, mediaType: 'image/jpeg', dataBase64: 'AA==' }],
        content: JSON.stringify({ status: 'success', data: { output: { result: {
          pid: 42, window_id: 7, snapshot_id: 'view', visual_state_id: visualId, tree_markdown: 'Selection', element_count: 3,
          elements_complete: false, truncated: false, screenshot_frame_valid: valid,
          artifacts: [{ path: '/tmp/frame.png', mime_type: 'image/png' }]
        } } } })
      }])
    expect(resume('frame.jpg', true)).toBeNull()
    expect(resume('other.jpg', true, 'pixels')).toBeNull()
    expect(resume('frame.jpg', false, 'pixels')).toBeNull()
    const resumed = resume('frame.jpg', true, 'pixels')
    expect(resumed).toContain(history[2])
    expect(resumed?.at(-1)).toMatchObject({ files: [{ filename: 'frame.jpg' }] })
    history.splice(1, 0, { role: 'assistant', content: '', toolCalls: [createComputerUseToolCall('old')] }, {
      role: 'tool', toolName: 'computer_use__cua__get_window_state', toolCallId: 'old',
      content: JSON.stringify({ status: 'success', data: { output: { result: {
        pid: 42, window_id: 7, snapshot_id: 'older', visual_state_id: 'pixels'
      } } } })
    })
    expect(resume('frame.jpg', true, 'pixels')).toBeNull()
  })

  it('keeps discovery and active desktop schemas without changing the full catalog', () => {
    const name = 'computer_use__cua__observe'
    const tools: OpenAITool[] = ['load_toolkit', name, 'file_system__file__read'].map((tool) => ({
      type: 'function', function: { name: tool, description: tool, parameters: { type: 'object' } }
    }))
    const projected = projectDesktopTools(tools, [
      { role: 'tool', toolName: name, toolCallId: 'ui', content: '{}' }
    ])
    expect(projected).toEqual(tools.slice(0, 2))
    expect(tools).toHaveLength(3)
    const eager = tools.slice(1)
    expect(projectDesktopTools(eager, [
      { role: 'tool', toolName: name, toolCallId: 'ui', content: '{}' }
    ])).toEqual(eager)
  })

  it.each(['linux', 'win32'])('projects actions for a %s worker without changing another device’s catalog', (platform) => {
    const prefix = 'computer_use__cua__'
    const steps = { items: { properties: { keys: {}, wait_for_folder_sheet: {} } } }
    const tools: OpenAITool[] = Object.entries({
      open_app: { app_name: {}, menu_destination: {}, new_document: {}, wait_for_rows: {} },
      act: { steps, select: {}, file_panel: {}, open_path: {} },
      press_buttons: { buttons: {}, finish_if_saved: {}, finish_if_number: {} },
      prepare_save: { filename: {} }
    }).map(([name, properties]) => ({
      type: 'function', function: { name: prefix + name, parameters: { type: 'object', properties } }
    }))
    const project = (os: string): OpenAITool[] => projectDesktopTools(tools, [{
      role: 'tool', toolName: prefix + 'observe', toolCallId: 'ui',
      content: JSON.stringify({ status: 'success', data: { output: { result: { platform: os } } } })
    }])
    const focused = project(platform)
    expect(focused.map((tool) => tool.function.name)).toEqual(['open_app', 'act', 'press_buttons'].map((name) => prefix + name))
    expect(focused.map((tool) => tool.function.parameters['properties'])).toEqual([
      { app_name: {} }, { steps: { items: { properties: { keys: {} } } } }, { buttons: {} }
    ])
    expect(project('darwin')).toEqual(tools)
    expect(steps.items.properties).toHaveProperty('wait_for_folder_sheet')
  })

  it('removes redundant action forms only when both dedicated calls are available', () => {
    const prefix = 'computer_use__cua__'
    const properties = { buttons: {}, file_panel: {}, steps: {} }
    const tools: OpenAITool[] = ['load_toolkit', prefix + 'act', prefix + 'press_buttons', prefix + 'prepare_save']
      .map((name) => ({
        type: 'function', function: { name, description: name, parameters: { type: 'object', properties } }
      }))
    const history: AgentToolTranscriptMessage[] = [
      { role: 'tool', toolName: prefix + 'observe', toolCallId: 'ui', content: '{}' }
    ]
    expect(projectDesktopTools(tools, history)[1]?.function.parameters?.['properties']).toEqual({ steps: {} })
    expect(projectDesktopTools(tools.slice(0, 3), history)[1]?.function.parameters?.['properties']).toEqual(properties)
    expect(tools[1]?.function.parameters?.['properties']).toHaveProperty('file_panel')
  })

  it.each([
    { name: 'act', discovery: true, args: { steps: [{ action: 'click' }] } },
    { name: 'click', discovery: true, args: { x: 14, y: 27 } },
    { name: 'perform_actions', discovery: false, args: { steps: [{ action: 'click' }] } }
  ])('keeps the final observation on focused $name calls', async ({ name, discovery, args }) => {
    const view = createComputerUseToolCall('view', 'observe')
    const action = createComputerUseToolCall('input', name)
    const input = { target: { kind: 'window', pid: 42, window_id: 7 }, ...args }
    action.function.arguments = JSON.stringify({ ...input, capture_after: false })
    const fields = Object.fromEntries(Object.keys(input).map((key) => [key, {}]))
    const properties = { ...fields, capture_after: { type: 'boolean' } }
    const tools: OpenAITool[] = [{
      type: 'function', function: { name: action.function.name, description: 'Act', parameters: { type: 'object', properties } }
    }]
    if (discovery) tools.push({
      type: 'function', function: { name: 'load_toolkit', description: 'Load', parameters: { type: 'object' } }
    })
    const history: AgentToolTranscriptMessage[] = [
      { role: 'user', content: 'Advance one page.' },
      { role: 'assistant', content: '', toolCalls: [view] },
      { role: 'tool', toolName: view.function.name, toolCallId: view.id,
        content: JSON.stringify({ status: 'success', data: { output: { result: {
          tree_markdown: 'Next', element_count: 1
        } } } }) }
    ]
    const loop = new DesktopInteractionLoop()
    const result = await loop.next(history, tools, { isRecoveryAttempt: false }, async (_, request, available) => {
      expect(request.interactionFocus).toBe('desktop')
      expect(available[0]?.function.parameters?.['properties']).toEqual(fields)
      return { toolCalls: [action] }
    }, () => {})
    expect(JSON.parse(result!.toolCalls![0]!.function.arguments)).toEqual(input)
    const recovery = await loop.next(history, tools, { isRecoveryAttempt: true }, async (_, request, available) => {
      expect(request.interactionFocus).toBeUndefined()
      expect(available[0]?.function.parameters?.['properties']).toHaveProperty('capture_after')
      return { toolCalls: [action] }
    }, () => {})
    expect(JSON.parse(recovery!.toolCalls![0]!.function.arguments)).toEqual({ ...input, capture_after: false })
  })

  it.each(['test', 'computer_use'])('reconsiders discovery of %s batched with desktop input before sending either call', async (toolkit) => {
    const view = createComputerUseToolCall('view')
    const transcript: AgentToolTranscriptMessage[] = [
      { role: 'user', content: 'Check the status.' },
      { role: 'assistant', content: '', toolCalls: [view] },
      { role: 'tool', toolName: view.function.name, toolCallId: view.id,
        content: JSON.stringify({ status: 'success', data: { output: { result: {
          tree_markdown: 'Status', element_count: 1
        } } } }) }
    ]
    const loader = 'load_toolkit'
    const load = createToolCall('lookup')
    load.function = { name: loader, arguments: JSON.stringify({ toolkit_id: toolkit }) }
    const closed: string[] = []
    const result = await new DesktopInteractionLoop().next(transcript, [
      { type: 'function', function: { name: loader, description: loader, parameters: { type: 'object' } } }
    ], { isRecoveryAttempt: false }, async (_, request) => request.interactionFocus
      ? { toolCalls: [load, createComputerUseToolCall('input', 'click')] }
      : { textContent: 'Check the original instructions first.' },
    (id) => closed.push(id))
    expect(result?.toolCalls).toBeUndefined()
    expect(closed).toEqual(['lookup', 'input'])
  })

  describe('browser interaction focus', () => {
    const page = {
      tab_id: 'active', state_id: 'page', url: 'https://example.org', title: 'Dashboard',
      items: [{ selector: '#next', text: 'Next' }]
    }
    let nextView = 0
    const view = (name = 'inspect', result: object = { observation: page }, extra: object = {}): AgentToolTranscriptMessage[] => {
      const call = createToolCall(`view-${++nextView}`)
      call.function = { name: `browser_use__browser-use__${name}`, arguments: JSON.stringify({ tab_id: 'active' }) }
      return [
        { role: 'user', content: 'Check the dashboard.' },
        { role: 'assistant', content: '', toolCalls: [call] },
        { role: 'tool', toolCallId: call.id, toolName: call.function.name, content: JSON.stringify({
          status: 'success', output_log_path: '/logs/view', ...extra,
          data: { output: { result: { success: true, ...result } } }
        }) },
        { role: 'user', content: 'Clock', runtimeContext: { elapsed_ms: 100 } }
      ]
    }

    it.each([
      view(), view('navigate'), view('act', { result: { observation: page } }),
      ...['frame', 'shadow', 'accessibility'].map((scope) =>
        view('inspect', { observation: { ...page, items: [{ scope, ref: 'a2fbb43d2601' }] } })),
      view('run', { stdout: JSON.stringify(page) }),
      view('run', { stdout: 'Batch complete', observation: page })
    ].map((history) => ({ history })))('uses the same compact policy for live browser controls', async ({ history }) => {
      const run = createToolCall('batch')
      run.function.name = 'browser_use__browser-use__run'
      const tools: OpenAITool[] = ['load_toolkit', run.function.name, 'computer_use__cua__act'].map((name) => ({
        type: 'function', function: { name, description: name, parameters: { type: 'object' } }
      }))
      const proposal = await new DesktopInteractionLoop().next(history, tools, { isRecoveryAttempt: false },
        async (_, options, available) => {
          expect(options.interactionFocus).toBe('browser')
          expect(available).toEqual(tools.slice(0, 2))
          return { toolCalls: [run] }
        }, () => { throw new Error('Unexpected second decision') })
      expect(proposal?.toolCalls).toEqual([run])
      expect(proposal?.verifyToolAnswer).toBeUndefined()
    })

    it.each(['browser_use', 'computer_use', 'file_system'])('retains page evidence only for same-toolkit discovery of %s', async (toolkit) => {
      const messages = view()
      const load = createToolCall('load')
      load.function = { name: 'load_toolkit', arguments: JSON.stringify({ toolkit_id: toolkit }) }
      messages.push(
        { role: 'assistant', content: '', toolCalls: [load] },
        { role: 'tool', toolCallId: load.id, toolName: load.function.name, content: 'Additional guidance' }
      )
      const original = structuredClone(messages)
      const result = await new DesktopInteractionLoop().next(messages, [], { isRecoveryAttempt: false }, async (history, options) => {
        expect(options.interactionFocus).toBe(toolkit === 'browser_use' ? 'browser' : undefined)
        expect(history.at(-1)).toEqual(original.at(-1))
        return { textContent: page.title }
      }, () => {})
      expect(Boolean(result?.isInteractionAnswer)).toBe(toolkit === 'browser_use')
      expect(messages).toEqual(original)
    })

    it('restores the full model for extraction, failed or stale browser state', async () => {
      for (const history of [
        view('run', { stdout: JSON.stringify({ findings: ['First', 'Second'] }) }),
        view('run', { stdout: JSON.stringify(page), output_truncated: true }),
        view('run', { stdout: JSON.stringify(page), observation: { ...page, tab_id: 'other' } }),
        view('act', { success: false, observation: page }),
        view('act', { result: { value_verified: true } }),
        view('inspect', { observation: { ...page, tab_id: 'other' } }),
        view('inspect', { observation: { ...page, dialog: {} } }),
        view('inspect', { observation: { ...page, ready: false } }),
        view('inspect', { observation: { ...page, items: [{ scope: 'frame', ref: '' }] } }),
        view('inspect', { observation: { ...page, items: [{ ref: 'a2fbb43d2601' }] } }),
        view('inspect', { observation: page }, { computer_use_convergence: 'Repeated input' }),
        [...view(), { role: 'user' as const, content: 'Stop.' }]
      ]) {
        await new DesktopInteractionLoop().next(history, [], { isRecoveryAttempt: false }, async (messages, request) => {
          expect(request.interactionFocus).toBeUndefined()
          expect(messages).toBe(history)
          return { textContent: 'Checked.' }
        }, () => {})
      }
    })

    it('retains browser focus only with current same-page evidence during recovery', async () => {
      const image = { mediaType: 'image/png', dataBase64: 'ZnJhbWU=' }
      const capture = view('screenshot')
      const message = capture[2]
      if (message?.role !== 'tool') throw new Error('Missing capture')
      message.files = [image]
      const failure = { success: false, effect: 'not_sent', observation: page,
        result: { completed: 0, error_code: 'stale_target' } }
      const error = { status: 'error', observed_tool_failure: { success: false } }
      const rejected = view('act', failure, error)
      const script = view('run', { ...failure, browser_actions: [{ tab_id: page.tab_id, state_id: page.state_id,
        success: false, effect: 'not_sent', error_code: 'target_covered' }] }, error)
      const check = async (history: AgentToolTranscriptMessage[], focused: boolean): Promise<void> => {
        const answer = await new DesktopInteractionLoop().next(history, [], {
          isRecoveryAttempt: false, deferAnswerStream: true
        }, async (messages, options) => {
          expect(options.interactionFocus).toBe(focused ? 'browser' : undefined)
          expect(messages).toContain(history[history.length - 2])
          return { textContent: page.title }
        }, () => {})
        expect(Boolean(answer?.isInteractionAnswer)).toBe(focused)
      }
      for (const recovery of [capture, rejected, script]) {
        await check([...view(), ...recovery.slice(1)], true)
        await check(recovery, false)
        await check([...view('inspect', { observation: { ...page, url: 'https://elsewhere.test/' } }),
          ...recovery.slice(1)], false)
      }
      for (const invalid of [
        view('screenshot'),
        view('act', { ...failure, effect: 'unverifiable' }, error),
        view('act', { ...failure, result: { completed: 1, error_code: 'stale_target' } }, error),
        view('run', { ...failure, observation: undefined, stdout: JSON.stringify(page) }, error),
        view('act', { ...failure, observation: { ...page, dialog: {} } }, error),
        view('act', { ...failure, observation: { ...page, tab_id: 'other' } }, error)
      ]) await check([...view(), ...invalid.slice(1)], false)
    })

    it.each(['verified', 'repeated move', 'changed page', 'wrong ref', 'unknown delivery', 'missing count'])(
      'uses partial browser actions only for same-page recovery (%s)', async (scenario) => {
        const repeated = scenario === 'repeated move'
        const steps = repeated ? [{ action: 'click', ref: 'alerts', move: 'next', repeat: 2 }]
          : [{ action: 'click', ref: 'alerts' }, { action: 'click', ref: 'email' }]
        const observation = scenario === 'changed page' ? { ...page, url: 'https://example.org/other' } : page
        const partial = view('act', {
          success: false, effect: 'unverifiable', observation,
          result: { completed: 1, remaining: scenario === 'missing count' ? undefined : 1, error_code: 'stale_target' },
          browser_actions: [{ action: 'click', ref: scenario === 'wrong ref' ? 'other' : 'alerts',
            success: true, effect: scenario === 'unknown delivery' ? 'unverifiable' : 'observed',
            state_changed: !repeated, movement_verified: repeated, tab_id: page.tab_id, state_id: page.state_id }]
        }, { status: 'error' })
        const assistant = partial[1]
        if (assistant?.role !== 'assistant') throw new Error('Missing browser action')
        assistant.toolCalls![0]!.function.arguments = JSON.stringify({ tab_id: page.tab_id, steps })
        const history = [...view(), ...partial.slice(1)]
        await new DesktopInteractionLoop().next(history, [], { isRecoveryAttempt: false }, async (messages, options) => {
          expect(options.interactionFocus).toBe(repeated || scenario === 'verified' ? 'browser' : undefined)
          expect(messages).toContain(partial[2])
          if (repeated || scenario === 'verified') {
            expect(messages.some((message) => message.role === 'user' && message.runtimeContext?.['browser_outcome'])).toBe(true)
          }
          return { textContent: 'The second control disappeared.' }
        }, () => {})
      }
    )

    it.each(['not sent', 'unknown effect', 'wrong control', 'stale view', 'different error'])(
      'resumes after a verified prefix only for a matching refusal (%s)', async (scenario) => {
        const steps = [{ action: 'fill', ref: 'title' }, { action: 'click', ref: 'save' }]
        const partial = view('act', {
          success: false, effect: 'unverifiable', observation: page,
          result: { completed: 1, remaining: 1, error_code: 'target_covered', failed_effect: 'not_sent' },
          browser_actions: [
            { ...steps[0], success: true, effect: 'observed', tab_id: page.tab_id, state_id: 'before' },
            { action: 'click', ref: scenario === 'wrong control' ? 'cancel' : 'save', tab_id: page.tab_id,
              state_id: scenario === 'stale view' ? 'before' : page.state_id, success: false,
              effect: scenario === 'unknown effect' ? 'unverifiable' : 'not_sent',
              error_code: scenario === 'different error' ? 'operation_failed' : 'target_covered' }
          ]
        }, { status: 'error' })
        const assistant = partial[1]
        if (assistant?.role !== 'assistant') throw new Error('Missing browser action')
        assistant.toolCalls![0]!.function.arguments = JSON.stringify({ tab_id: page.tab_id, steps })
        await new DesktopInteractionLoop().next([...view(), ...partial.slice(1)], [], { isRecoveryAttempt: false },
          async (messages, options) => {
            expect(options.interactionFocus).toBe(scenario === 'not sent' ? 'browser' : undefined)
            expect(messages).toContain(partial[2])
            return { textContent: 'The save button is covered.' }
          }, () => {})
      }
    )

    it('lets the acting browser model answer directly until control returns to the general agent', async () => {
      const decide = (history: AgentToolTranscriptMessage[], answer: string, revision = false): ReturnType<DesktopInteractionLoop['next']> =>
        new DesktopInteractionLoop().next(history, [], {
          isRecoveryAttempt: false, deferAnswerStream: true, isReviewRevision: revision
        }, async (_, options) => {
          expect(options.interactionFocus).toBe(revision ? undefined : 'browser')
          return { textContent: answer }
        }, () => {})
      expect((await decide(view(), page.title))?.isInteractionAnswer).toBe(true)
      expect((await decide(view('navigate'), page.url))?.isInteractionAnswer).toBe(true)
      expect((await decide(view(), 'Analysis of the dashboard'))?.isInteractionAnswer).toBe(true)
      expect((await decide(view(), page.title, true))?.isInteractionAnswer).toBeFalsy()
      for (const history of [
        view('run', { stdout: 'Extracted source' }),
        view('inspect', { observation: { ...page, url: 'https://example.org/other' } }),
        view('inspect', { success: false })
      ]) {
        history.push(...view().slice(1))
        expect((await decide(history, page.title))?.isInteractionAnswer).toBe(true)
      }
    })

    it('flags incomplete receipts for the acting model without a second reviewer', async () => {
      const steps = [{ action: 'select', ref: 'region', value: 'east' }, { action: 'click', ref: 'alerts' }]
      const receipt = { tab_id: 'active', success: true, effect: 'observed', state_id: page.state_id }
      const selected = { ...receipt, action: 'select', ref: 'region' }
      const toggled = { ...receipt, action: 'click', ref: 'alerts', state_changed: true }
      const edit = (actions: object[], completed = steps.length): AgentToolTranscriptMessage[] => {
        const history = view('act', { observation: page, result: { completed }, browser_actions: actions })
        const assistant = history[1]
        if (assistant?.role !== 'assistant') throw new Error('Missing browser action')
        assistant.toolCalls![0]!.function.arguments = JSON.stringify({ tab_id: page.tab_id, steps })
        return history
      }
      const checkOutcome = async (history: AgentToolTranscriptMessage[], hasUnfinishedPlan = false): Promise<boolean> => {
        let warned = false
        const result = await new DesktopInteractionLoop().next(history, [], {
          isRecoveryAttempt: false, deferAnswerStream: true, hasUnfinishedPlan
        }, async (messages, options) => {
          expect(options.deferAnswerStream).toBe(hasUnfinishedPlan)
          warned = messages.some((message) => message.role === 'user' && message.runtimeContext?.['browser_outcome'])
          return { textContent: warned ? 'I could not confirm the change.' : 'Changed the region and enabled alerts.' }
        }, () => {})
        expect(Boolean(result?.isInteractionAnswer)).toBe(!hasUnfinishedPlan)
        return warned
      }
      const complete = edit([selected, toggled])
      expect(await checkOutcome([...view(), ...complete.slice(1)])).toBe(false)
      expect(await checkOutcome(complete, true)).toBe(false)
      for (const history of [
        edit([selected]), edit([selected, toggled], 1),
        edit([{ ...selected, ref: 'wrong' }, toggled]),
        edit([{ ...selected, success: false }, toggled]),
        edit([{ ...selected, effect: 'unverifiable' }, toggled]),
        edit([selected, { ...toggled, state_changed: false }]),
        edit([selected, { ...toggled, state_id: 'stale' }]),
        edit([selected, { ...toggled, tab_id: 'other' }])
      ]) {
        expect(await checkOutcome(history)).toBe(true)
      }
      const moved = { ...receipt, action: 'click', ref: 'down', movement_verified: true }
      Object.assign(steps[1]!, { ref: 'down', move: 'next', repeat: 2 })
      expect(await checkOutcome(edit([selected, moved, moved], 3))).toBe(false)
      expect(await checkOutcome(edit([selected, moved], 2))).toBe(true)
      expect(await checkOutcome(edit([selected, moved, { ...moved, movement_verified: false }], 3))).toBe(true)
      // Prior calls are still visible, but do not invalidate a new receipt.
      for (const history of [
        [...view('act', { observation: page, success: false }), ...complete.slice(1)],
        [...view('run', { observation: page }), ...complete.slice(1)],
        [...view('inspect', { observation: { ...page, tab_id: 'other' } }), ...complete.slice(1)]
      ]) {
        expect(await checkOutcome(history)).toBe(false)
      }
    })

    it('shares identical controls while retaining earlier state and the full browser transcript', async () => {
      const fixed = { selector: '#help', ref: 'help', text: 'Help center', label: '', href: null }
      const choice = { selector: '#send', ref: 'send', disabled: false, checked: 'false', value: '' }
      const history = view('inspect', { observation: { ...page, items: [fixed, choice] } })
      history.push(...view('act', { observation: {
        ...page, state_id: 'new', items: [fixed, { ...choice, checked: 'true' }]
      } }).slice(1))
      const original = structuredClone(history)
      await new DesktopInteractionLoop().next(history, [], { isRecoveryAttempt: false }, async (messages) => {
        const results = messages.filter((message) => message.role === 'tool')
        expect(results[0]?.content).toContain('"unchanged_ref":"help"')
        expect(results[0]?.content).toContain('"checked":"false"')
        expect(results[1]?.content).toContain('"checked":"true"')
        expect(results[1]?.content).toContain('"disabled":false')
        expect(results[1]?.content).toContain('"value":""')
        expect(results[1]?.content).toContain('Help center')
        expect(results[1]?.content).not.toContain('"label":""')
        return { textContent: 'Checked.' }
      }, () => {})
      expect(history).toEqual(original)
    })

    it('reuses identical inspections without spending another inference or dropping different controls', async () => {
      const history = view()
      const other = view('inspect', { observation: { ...page, items: [{ selector: '#previous' }] } })
      history.push(...other.slice(1), ...view().slice(1))
      const proposal = await new DesktopInteractionLoop().next(history, [], {
        isRecoveryAttempt: false, deferAnswerStream: true
      }, async (messages, request) => {
        expect(request.interactionFocus).toBe('browser')
        expect(request.deferAnswerStream).toBe(false)
        const results = messages.filter((message) => message.role === 'tool')
        expect(results[0]?.content).toContain('identical_to_tool_call')
        expect(results[0]?.content).toContain('/logs/view')
        expect(results[0]?.content).not.toContain('#next')
        expect(results[1]?.content).toContain('#previous')
        expect(results[2]?.content).toContain('#next')
        return { textContent: 'The views have different controls.' }
      }, () => {})
      expect(proposal?.isInteractionAnswer).toBe(true)
      expect(history[2]?.content).toContain('#next')
    })
  })

  it('ends desktop focus when the owner changes the task between tool calls', () => {
    const transcript: AgentToolTranscriptMessage[] = [
      { role: 'user', content: 'Keep the document open.' }
    ]
    appendToolExchange(transcript, 'older', 'Prior command transcript')
    transcript.push(
      { role: 'assistant', content: 'The document is open.' },
      { role: 'user', content: 'Check the document layout.' },
      { role: 'assistant', content: '', toolCalls: [createComputerUseToolCall('layout')] },
      { role: 'tool', toolCallId: 'layout', toolName: 'computer_use__cua__get_window_state',
        content: '{"status":"success"}', files: [{ dataBase64: 'ZnJhbWU=', mediaType: 'image/png' }] }
    )
    const focused = projectDesktopAgentContext(transcript)
    expect(focused).toEqual([transcript[0], ...transcript.slice(3)])
    expect(transcript.some((message) => message.content === 'Prior command transcript')).toBe(true)

    transcript.push({ role: 'user', content: 'Actually, read the project instructions first.' })

    expect(projectDesktopAgentContext(transcript)).toBeNull()
  })

  it.each([
    { returncode: 0, lines: 600, complete: true },
    { returncode: 0, lines: 2_500, complete: false },
    { returncode: 2, lines: 600, complete: true },
    { returncode: 2, lines: 2_500, complete: false }
  ])('preserves complete command evidence or a diagnostic tail ($returncode, $lines lines)', ({
    returncode, lines, complete
  }) => {
    const stdout = `${'Progress update\n'.repeat(lines)}Last check: 37 assets\n`
    const stderr = returncode ? 'Permission denied for snapshot.json' : ''
    const original = {
      execution: { id: 'saved-command' },
      result: { stdout, stderr, returncode, success: returncode === 0 }
    }

    const observation = JSON.parse(buildBoundedToolObservation({
      status: returncode ? 'observed' : 'success',
      output_log_path: '/logs/command.json',
      data: { output: original }
    }))
    const { result, execution } = observation.data.output

    expect(execution).toEqual(original.execution)
    expect(result).toMatchObject({ returncode, success: returncode === 0, stderr })
    if (complete) {
      expect(result).toEqual(original.result)
    } else {
      expect(observation.observation_compacted).toBe(true)
      expect(result.output_truncated).toBe(true)
      expect(result.stdout.length).toBeLessThan(stdout.length)
      expect(result.stdout).toBe(stdout.slice(-result.stdout.length))
    }
    expect(original.result.stdout).toBe(stdout)
  })

  it.each(['', 'Warning: source metadata missing'])('keeps both completed command streams within the replay budget (%s)', (stderr) => {
    const execution = { id: 'source', state: 'completed' }
    const line = 'Records\n'
    const stdout = line.repeat(Math.ceil(TOOL_RESULT_INLINE_MAX_CHARS / line.length))
    const result = { stdout, stderr, returncode: 0, commandSucceeded: true, success: true }
    const observation = {
      status: 'success', execution, output_log_path: 'result.log',
      data: { output: { execution, result } }
    }

    const full = JSON.parse(buildBoundedToolObservation(observation))
    const replay = JSON.parse(buildBoundedToolObservation(observation, TOOL_RESULT_INLINE_MAX_CHARS))

    expect(full.execution).toEqual(execution)
    expect(full.data.output.result).toEqual(result)
    expect(completeCommandEvidence(full)).toMatchObject({ stdout, stderr })
    expect(replay.observation_compacted).toBe(true)
    expect(completeCommandEvidence(replay)).toBeNull()
    expect(replay.data.output.result.stdout.length).toBeLessThan(stdout.length)
  })

  it('keeps live progress until the retained command supplies its final output', () => {
    const progress = { message: 'Scanning the source' }
    const result = { stdout: 'All records checked', stderr: '', returncode: 0 }

    for (const state of ['running', 'completed']) {
      const execution = { id: 'scan', state, progress }
      const observation = JSON.parse(buildBoundedToolObservation({
        status: 'success', execution, data: { output: { execution, result } }
      }))

      const expected = state === 'running' ? execution : { id: 'scan', state }
      expect(observation.execution).toEqual(expected)
      expect(observation.data.output).toEqual({ execution: expected, result })
      expect(execution.progress).toBe(progress)
    }
  })

  it('shows clean command output directly and preserves diagnostics and retained handles', () => {
    const result = {
      success: true, commandSucceeded: true, returncode: 0, stdout: 'Source text', stderr: ''
    }
    const view = (extra: Record<string, unknown>, execution?: { id: string }): AgentToolTranscriptMessage => ({
      role: 'tool', toolName: 'operating_system_control__shell__executeCommand', toolCallId: 'inspect',
      content: JSON.stringify({
        status: 'success', execution,
        data: {
          toolkit_id: 'operating_system_control', tool_id: 'shell', function_name: 'executeCommand',
          output: { result: { ...result, ...extra } }
        }
      })
    })
    const lines = ['Start', ...Array<string>(600).fill('Checking sources'), 'Complete']
    const calls = [
      view({}),
      view({ stdout: lines.join('\n') }),
      view({ stderr: 'Incomplete coverage' }),
      view({ output_truncated: true }),
      view({ returncode: 1 }),
      view({}, { id: 'ongoing' })
    ]
    const original = structuredClone(calls)
    const [clean, log, ...diagnostics] = reuseToolContext(calls)

    expect(clean?.content).toBe(result.stdout)
    const groups: Array<{ text: string, count: number }> = JSON.parse(log!.content).stdout_lines
    expect(groups.flatMap(({ text, count }) => Array<string>(count).fill(text))).toEqual(lines)
    expect(diagnostics).toEqual(original.slice(2))
    for (const message of diagnostics.slice(1)) {
      expect(completeCommandEvidence(JSON.parse(message.content))).toBeNull()
    }
    expect(calls).toEqual(original)
  })

  it('requires the complete visible inventory even when a retained search finished', () => {
    const result = {
      summary: { complete: true, returnedRecords: 2 },
      preview: { truncated: false }, truncated: false,
      files: [{ text: 'report.txt' }, { text: 'sources.csv' }]
    }
    const observation = {
      status: 'success', execution: { state: 'completed' }, data: { output: { result } }
    }

    expect(completeFileInventory(observation)).toEqual(result)
    result.files.pop()
    expect(completeFileInventory(observation)).toBeNull()
  })

  it('keeps provenance, expiry and correction IDs visible without repeating search inputs', () => {
    const hit = {
      id: 'visit', content: 'Staying in Nantes', expiresAt: '2027-05-23T00:00:00Z',
      sourceType: 'explicit_user', sourceRef: 'session:visit', excerpted: false
    }
    const external = { ...hit, id: 'other', sourcePath: 'calendar.md', excerpted: true }
    const data = {
      query: 'visit', tokenBudget: 500, omittedCandidateCount: 1,
      hits: [{ ...hit, sourcePath: 'memory-db://visit' }, external]
    }
    const observation = {
      status: 'success', data: { output: { result: { success: true, data } } }
    }
    const read = (result: object): AgentToolTranscriptMessage => ({
      role: 'tool', toolName: 'structured_knowledge__memory__read',
      toolCallId: 'lookup', content: JSON.stringify(result)
    })
    const original = read(observation)
    const [view] = reuseToolContext([original])

    expect(JSON.parse(view!.content as string)).toEqual({
      success: true, data: { omittedCandidateCount: 1, hits: [hit, external] }
    })
    expect(original).toEqual(read(observation))

    const recovery = [
      read({ ...observation, status: 'error', message: 'Index unavailable' }),
      read({ ...observation, observation_compacted: true, output_log_path: '/logs/lookup' }),
      read({ ...observation, execution: { id: 'live', state: 'running' } })
    ]
    expect(reuseToolContext(recovery)).toEqual(recovery)
  })

  it('shares repeated file prefixes without changing order, path spelling or retained records', () => {
    const folders = ['/reports/daily/', 'C:\\work\\reports\\', '/reports/daily/']
    const paths = folders.flatMap((folder) => ['draft.txt', 'final.txt', 'notes.txt'].map((name) => folder + name))
    const files = paths.map((text) => ({ text }))
    const inventory = (entries: unknown[]): AgentToolTranscriptMessage => ({
      role: 'tool', toolName: 'file_system__ripgrep__listFiles', toolCallId: 'inventory',
      content: JSON.stringify({
        status: 'success',
        execution: { id: 'original', state: 'completed', progress: { message: 'Done' } },
        data: {
          output: {
            result: {
              files: entries, truncated: false,
              retainedOutput: { path: '/internal/inventory.json' },
              summary: { complete: true, returnedRecords: entries.length },
              preview: { truncated: false }
            }
          }
        }
      })
    })
    const original = inventory(files)
    const [view] = reuseToolContext([original])
    const projected = JSON.parse(view!.content as string)
    const groups: { directory: string, names: string[] }[] = projected.data.output.result.filesByDirectory

    expect(groups.flatMap(({ directory, names }) => names.map((name) => directory + name))).toEqual(paths)
    expect(projected.execution).toEqual({ id: 'original', state: 'completed' })
    expect(projected.data.output.result.retainedOutput).toBeUndefined()
    expect(original).toEqual(inventory(files))

    const encoded = inventory([...files, { bytes: '/w==' }])
    expect(reuseToolContext([encoded])).toEqual([encoded])
  })

  it('keeps retained command pages readable from their original absolute cursor', () => {
    const offsetChars = 120
    const output = 'Completed asset check.\n'.repeat(520)
    const original = { result: { data: {
      sessionId: 'command-session', output, offsetChars, nextOffsetChars: offsetChars + output.length,
      hasMore: false, outputLost: true
    } } }
    const { data } = (projectCommandSession(original, false) as typeof original).result

    expect(data.output.length).toBeLessThan(output.length)
    expect(data.output).toBe(output.slice(0, data.output.length))
    expect(data.nextOffsetChars).toBe(offsetChars + data.output.length)
    expect(data).toMatchObject({ hasMore: true, outputLost: true })
    expect(projectCommandSession(original, true)).toBe(original)
  })

  it('keeps short sources whole and previews long ones with a precise continuation and repository instructions', () => {
    const content = 'Source evidence. '.repeat(1_400)
    const original = { result: { success: true, data: {
      content, offsetChars: 0, totalChars: content.length, nextOffsetChars: null,
      returnedChars: content.length, truncated: false, modelContextId: 'complete range',
      repositoryInstructions: [{ content: 'Use pnpm.' }]
    } } }
    const output = projectImplicitSourcePage(original) as typeof original
    const page = output.result.data
    const shortContent = content.slice(0, 10_000)
    const shortSource = { result: { success: true, data: {
      content: shortContent, offsetChars: 0, totalChars: shortContent.length
    } } }

    expect(projectImplicitSourcePage(shortSource)).toBe(shortSource)
    expect(page.content.length).toBeLessThan(shortContent.length)
    expect(page).toHaveProperty('preview', expect.any(String))
    expect(page).toMatchObject({ truncated: true })
    expect(page.content).toBe(content.slice(0, page.nextOffsetChars!))
    expect(page.returnedChars).toBe(page.content.length)
    expect(page.totalChars).toBe(content.length)
    expect(page.repositoryInstructions).toEqual(original.result.data.repositoryInstructions)
    expect(page).not.toHaveProperty('modelContextId')
    expect(original.result.data.content).toBe(content)
    expect(projectImplicitSourcePage(original, { allowMissing: true })).toEqual(output)
    expect(projectImplicitSourcePage(original, { allowMissing: true, maxChars: content.length })).toBe(original)
    expect(projectImplicitSourcePage(original, { startLine: 1, endLine: 2 })).toBe(original)
  })

  it('keeps small saved pages byte-identical across follow-ups within the replay budget', () => {
    const transcript: AgentToolTranscriptMessage[] = [{ role: 'user', content: 'Read the release notes.' }]
    const page = JSON.stringify({
      status: 'success',
      output_log_path: '/tmp/notes.json',
      data: { content: 'Release notes. '.repeat(340) }
    })

    appendToolExchange(transcript, 'notes', page)
    appendToolExchange(transcript, 'related', page)
    transcript.push({ role: 'user', content: 'Which release was that?' })

    expect(projectSettledAgentEvidence(transcript, true)).toBe(transcript)
  })

  it('bounds archived tool results without losing their source or touching the latest exchange', () => {
    const transcript: AgentToolTranscriptMessage[] = [{ role: 'user', content: 'Inspect the records.' }]
    const fullResult = JSON.stringify({
      status: 'success',
      output_log_path: '/tmp/archived-result.json',
      data: { content: 'An archived record. '.repeat(500) }
    })
    appendToolExchange(transcript, 'first', fullResult)
    appendToolExchange(transcript, 'latest', fullResult)

    expect(projectSettledAgentEvidence(transcript)).toBe(transcript)
    const projected = projectSettledAgentEvidence(transcript, true)

    expect(projected[1]).toEqual(transcript[1])
    expect(projected[2]).toMatchObject({ toolCallId: 'first' })
    expect(JSON.parse(projected[2]!.content)).toMatchObject({
      output_log_path: '/tmp/archived-result.json', observation_compacted: true
    })
    expect(projected[2]!.content.length).toBeLessThan(fullResult.length)
    expect(projected[4]).toEqual(transcript[4])
    expect(projectSettledAgentEvidence(projected, true)).toBe(projected)
  })

  it('preserves shared sources when shortening saved results would expand the active request', () => {
    const shared: AgentToolTranscriptMessage[] = []
    const independent: AgentToolTranscriptMessage[] = []
    const content = 'Observe the current policy. '.repeat(320)

    for (let index = 0; index < 16; index += 1) {
      const id = `read-${index}`
      for (const transcript of [shared, independent]) {
        const modelContextId = transcript === shared ? 'policy' : id
        appendToolExchange(transcript, id, JSON.stringify({
          status: 'success',
          output_log_path: `/archive/${id}`,
          data: { output: { result: { modelContextId, content } } }
        }))
      }
    }

    expect(projectSettledAgentEvidence(shared)).toBe(shared)
    const reduced = projectSettledAgentEvidence(independent)
    expect(JSON.parse(reduced[1]!.content)).toMatchObject({
      output_log_path: '/archive/read-0',
      observation_compacted: true
    })
    expect(reduced.at(-1)).toEqual(independent.at(-1))
  })

  it('bounds accumulated older results while keeping exact sources and current evidence', () => {
    const transcript: AgentToolTranscriptMessage[] = [{ role: 'user', content: 'Inspect the records.' }]
    const savedResult = JSON.stringify({
      status: 'success',
      execution: { id: 'archived-execution' },
      data: { content: 'Retained evidence. '.repeat(180) }
    })

    for (let index = 0; index < 24; index += 1) {
      appendToolExchange(transcript, `archived-${index}`, savedResult)
    }

    const correction = { role: 'user' as const, content: 'Use the corrected source.' }
    transcript.push(correction)
    appendToolExchange(transcript, 'current', savedResult)

    const projected = projectSettledAgentEvidence(transcript, true)

    expect(JSON.parse(projected[2]!.content)).toEqual({
      status: 'success',
      execution: { id: 'archived-execution' },
      result_note: expect.stringContaining('execution.id'),
      observation_compacted: true
    })
    expect(projected[2]!.content.length).toBeLessThan(savedResult.length)
    expect(projected.slice(-3)).toEqual(transcript.slice(-3))
    expect(transcript[2]!.content).toBe(savedResult)
    expect(projectSettledAgentEvidence(projected, true)).toBe(projected)
  })

  it('pages oversized inspections by bytes and saves every source before releasing previews', () => {
    const files = [7, 7, 1].map((size, index) => ({
      dataBase64: 'x'.repeat(size * 1_024 * 1_024),
      mediaType: 'image/jpeg', filename: `photo-${index}.jpg`
    }))
    const transcript: AgentToolTranscriptMessage[] = [
      { role: 'user', content: 'Compare the photos.' }
    ]
    appendToolExchange(transcript, 'photos', 'Original sources: /photos/0.jpg, /photos/1.jpg, /photos/2.jpg')
    const result = transcript.at(-1)!
    if (result.role === 'tool') {
      result.files = files
    }
    const observed: string[] = []

    for (let page = 0; page < 2; page += 1) {
      const batch = prepareAgentImageBatch(transcript)!
      const projected = projectAgentImageBatch(transcript, batch)
      const visible = projected.flatMap((message) => message.role === 'assistant' ? [] : message.files ?? [])
      expect(visible.reduce((bytes, file) => bytes + file.dataBase64.length, 0))
        .toBeLessThanOrEqual(AGENT_IMAGE_BATCH_MAX_BYTES)
      expect(visible).toHaveLength(page === 0 ? 2 : 1)
      expect(projected.filter((message) => message.role === 'tool')).toHaveLength(1)
      expect(projected.some((message) =>
        message.role === 'user' && message.runtimeContext?.['visualInspectionBatch']
      )).toBe(false)
      const observations = batch.entries.map((entry) => ({
        source_id: entry.source.id, findings: `Visual facts for ${entry.source.filename}`
      }))
      observed.push(...batch.entries.map((entry) => entry.source.filename!))
      expect(completeAgentImageBatch(transcript, batch, JSON.stringify({ observations }))).toBe(true)
    }

    expect(prepareAgentImageBatch(transcript)).toBeNull()
    expect(observed.sort()).toEqual(files.map((file) => file.filename).sort())
    expect(transcript.filter((message) => message.role === 'user' && message.runtimeContext))
      .toHaveLength(2)
    expect(result).toMatchObject({ content: expect.stringContaining('/photos/0.jpg'), files: [] })
    expect(files.every((file) => file.dataBase64.length > 0)).toBe(true)
  })

  it.each(['invalid-json', 'missing', 'duplicate', 'empty', 'too-long'])('preserves unseen previews after %s inspection findings', (failure) => {
    const transcript: AgentToolTranscriptMessage[] = [{
      role: 'user', content: 'Inspect these photos.',
      files: Array.from({ length: 9 }, (_, index) => ({
        dataBase64: 'image', mediaType: 'image/png', filename: `${index}.png`
      }))
    }]
    const batch = prepareAgentImageBatch(transcript)!
    const observations = batch.entries.map((entry) => ({ source_id: entry.source.id, findings: 'A visible object.' }))
    if (failure === 'missing') {
      observations.pop()
    } else if (failure === 'duplicate') {
      observations[1] = observations[0]!
    } else if (failure === 'empty') {
      observations[0]!.findings = ' '
    } else if (failure === 'too-long') {
      observations[0]!.findings = 'x'.repeat(3_000)
    }

    expect(completeAgentImageBatch(transcript, batch,
      failure === 'invalid-json' ? '{' : JSON.stringify({ observations }))).toBe(false)
    expect(transcript[0]).toMatchObject({ files: expect.arrayContaining([
      expect.objectContaining({ inspectionPending: true })
    ]) })
    expect(transcript).toHaveLength(1)
    expect(prepareAgentImageBatch(transcript)!.remainingImages).toBe(1)
  })

  it('retains queued inspections across later exchanges and leaves small inspections unchanged', () => {
    const transcript: AgentToolTranscriptMessage[] = []
    appendToolExchange(transcript, 'photos', 'Source paths remain available.')
    const source = transcript.at(-1)!
    if (source.role === 'tool') {
      source.files = Array.from({ length: 9 }, () => ({ dataBase64: 'image', mediaType: 'image/png' }))
    }
    prepareAgentImageBatch(transcript)
    for (let index = 0; index < 5; index += 1) {
      appendToolExchange(transcript, `later-${index}`, 'Other work.')
      const message = transcript.at(-1)!
      if (message.role === 'tool') {
        message.files = [{ dataBase64: 'other', mediaType: 'image/png' }]
      }
    }

    const retained = retainRecentToolImages(transcript)
    expect(retained[1]).toMatchObject({ files: expect.any(Array) })
    const batch = prepareAgentImageBatch(retained)!
    expect(batch.entries).toHaveLength(8)
    expect(batch.remainingImages).toBe(2)
    expect(projectAgentImageBatch(retained, batch, true).every((message) =>
      message.role === 'assistant' || !message.files?.length)).toBe(true)
    expect(prepareAgentImageBatch([{ role: 'user', content: 'Inspect.', files: [
      { dataBase64: 'image', mediaType: 'image/png' }
    ] }])).toBeNull()
  })

  it('keeps full file text and edit safeguards without replaying page metadata', () => {
    const page = {
      path: '/project/report.md', content: 'Done', contentHash: 'snapshot',
      modelContextId: 'report', offsetChars: 0, returnedChars: 4,
      totalChars: 4, truncated: false, nextOffsetChars: null,
      repositoryInstructions: [{ content: 'Keep the heading.' }]
    }
    const read = (id: string, totalChars: number): AgentToolTranscriptMessage => ({
      role: 'tool', toolCallId: id, toolName: 'file_system__file__read',
      content: JSON.stringify({
        status: 'success',
        data: {
          toolkit_id: 'file_system', tool_id: 'file', function_name: 'read',
          output: { result: { success: true, data: { ...page, totalChars } } }
        }
      })
    })
    const source = read('source', page.totalChars)
    const range = read('head', 40)

    const [first, repeat] = reuseToolContext([source, read('repeat', page.totalChars)])

    expect(JSON.parse(first!.content)).toEqual({
      status: 'success', path: page.path, content: page.content, contentHash: page.contentHash,
      truncated: false, repositoryInstructions: page.repositoryInstructions
    })
    expect(JSON.parse(repeat!.content).contentReference).toContain('source')
    expect(reuseToolContext([range])[0]).toBe(range)
    expect(JSON.parse(source.content).data.output.result.data).toEqual(page)
  })

  it('reuses visible context, refreshes changed content and restores it after compaction', () => {
    const result = (id: string, content: string): AgentToolTranscriptMessage => ({
      role: 'tool', toolCallId: id, toolName: 'source',
      content: JSON.stringify({ data: { output: {
        instructions: [{ modelContextId: 'workspace/rules', content }]
      } } })
    })
    const transcript = [
      result('first', 'Follow these rules.'),
      result('repeat', 'Follow these rules.'),
      result('changed', 'Follow the current rules.'),
      result('reverted', 'Follow these rules.')
    ]
    const original = JSON.stringify(transcript)
    const projected = reuseToolContext(transcript)

    expect(projected[0]).toBe(transcript[0])
    expect(JSON.parse(projected[1]!.content).data.output.instructions[0]).toEqual({
      modelContextId: 'workspace/rules',
      contentReference: 'Unchanged context; complete content is in tool call first.'
    })
    expect(projected[2]).toBe(transcript[2])
    expect(projected[3]).toBe(transcript[3])
    expect(reuseToolContext(transcript.slice(1))[0]).toBe(transcript[1])
    expect(JSON.stringify(transcript)).toBe(original)
  })

  it('keeps reusable context isolated by tool and leaves ordinary evidence intact', () => {
    const content = JSON.stringify({ data: {
      parsed_input: { modelContextId: 'rules', content: 'Read me.' },
      output: { modelContextId: 'rules', content: 'Read me.' }
    } })
    const transcript: AgentToolTranscriptMessage[] = [
      { role: 'tool', toolCallId: 'a', toolName: 'first', content },
      { role: 'tool', toolCallId: 'b', toolName: 'second', content },
      { role: 'tool', toolCallId: 'c', toolName: 'first', content: 'Read me.' }
    ]

    const original = structuredClone(transcript)
    expect(reuseToolContext(transcript)).toEqual(original)
  })

  it('references repeated pages and independently keeps the current nested instructions', () => {
    const result = (id: string, content: string, instructions: string): AgentToolTranscriptMessage => ({
      role: 'tool', toolCallId: id, toolName: 'source',
      content: JSON.stringify({ data: { output: {
        modelContextId: 'page', content,
        instructions: [{ modelContextId: 'rules', content: instructions }]
      } } })
    })
    const projected = reuseToolContext([
      result('first', 'Original page', 'Original rules'),
      result('second', 'Updated page', 'Original rules'),
      result('third', 'Updated page', 'Updated rules')
    ])

    expect(JSON.parse(projected[1]!.content).data.output).toEqual({
      modelContextId: 'page', content: 'Updated page',
      instructions: [{
        modelContextId: 'rules',
        contentReference: expect.stringContaining('first')
      }]
    })
    expect(JSON.parse(projected[2]!.content).data.output).toEqual({
      modelContextId: 'page', contentReference: expect.stringContaining('second'),
      instructions: [{ modelContextId: 'rules', content: 'Updated rules' }]
    })
  })

  it('restores full context when pressure removes the earlier complete source', () => {
    const context = { modelContextId: 'workspace', content: 'Required context. '.repeat(300) }
    const observation = JSON.stringify({
      status: 'success', output_log_path: '/logs/source.json',
      data: { output: { result: context } }
    })
    const transcript: AgentToolTranscriptMessage[] = [{
      role: 'tool', toolCallId: 'source',
      toolName: 'computer_use__cua__get_window_state', content: observation
    }]
    for (let index = 0; index < 8; index += 1) {
      appendToolExchange(transcript, `read-${index}`, 'Observed evidence.')
    }
    transcript.push({ ...transcript[0]!, toolCallId: 'latest' } as AgentToolTranscriptMessage)

    const prepared = prepareAgentModelContext({
      transcript, systemPrompt: 'Inspect context.', tools: [],
      compactionTriggerTokens: 100_000, forceCompaction: true
    })

    expect(prepared.transcript[0]!.content).not.toBe(observation)
    expect(prepared.transcript.at(-1)!.content).toBe(observation)
    expect(transcript[0]!.content).toBe(observation)
  })

  it('batches image removals while preserving the request prefix between removals', () => {
    const transcript: AgentToolTranscriptMessage[] = []
    const image = { dataBase64: 'image', mediaType: 'image/png' }
    const appendImage = (id: string): void => {
      appendToolExchange(transcript, id, 'Inspected image.')
      const message = transcript.at(-1)!
      if (message.role === 'tool') {
        message.files = [image]
      }
    }

    appendImage('one')
    appendImage('two')
    appendImage('three')
    const original = structuredClone(transcript)
    expect(retainRecentToolImages(transcript)).toEqual(original)

    appendImage('four')
    const removed = retainRecentToolImages(transcript)
    expect(removed[1]).not.toHaveProperty('files')
    expect(removed[3]).not.toHaveProperty('files')
    expect(removed[5]).toHaveProperty('files')
    expect(removed[7]).toHaveProperty('files')

    appendImage('five')
    expect(retainRecentToolImages(transcript).slice(0, removed.length)).toEqual(removed)
    expect(transcript.slice(0, original.length)).toEqual(original)
  })

  it.each([5, 7])('withholds oversized previews while preserving queued inspections (%s MiB)', (size) => {
    const image = { dataBase64: 'x'.repeat(size * 1_024 * 1_024), mediaType: 'image/png' }
    const transcript: AgentToolTranscriptMessage[] = []
    appendToolExchange(transcript, 'old', 'Original source remains reloadable.')
    const old = transcript.at(-1)!
    if (old.role === 'tool') {
      old.files = [image]
    }
    const calls = ['first', 'second'].map(createToolCall)
    transcript.push({ role: 'assistant', content: '', toolCalls: calls })
    for (const call of calls) {
      transcript.push({
        role: 'tool', toolCallId: call.id, toolName: call.function.name,
        content: 'Current source.', files: [{ ...image, inspectionPending: true }]
      })
    }

    const retained = retainRecentToolImages(transcript)

    expect(retained[1]).toEqual({ ...old, files: undefined })
    expect(retained.slice(2, -1)).toEqual(transcript.slice(2))
    expect(retained.at(-1)).toMatchObject({
      runtimeContext: {
        withheld_image_previews: [{ toolCallId: 'old' }],
        instruction: expect.stringContaining('Do not claim to have inspected withheld images')
      }
    })
    expect(old).toHaveProperty('files', [image])
  })

  it('keeps a default retained-result page complete in the model observation', () => {
    const content = 'x'.repeat(8_000)
    const observation = {
      status: 'success',
      data: { output: { result: {
        execution: { id: 'original-result', state: 'completed' },
        content: JSON.stringify(content), value: content, truncated: false
      } } }
    }

    const result = JSON.parse(buildBoundedToolObservation(observation))

    expect(result.data.output.result).toEqual({
      execution: { id: 'original-result', state: 'completed' },
      value: content, truncated: false
    })
    expect(observation.data.output.result.content).toBe(JSON.stringify(content))
  })

  it('preserves projection text when decoding cannot retain its exact number', () => {
    const content = '9007199254740993'
    const observation = { data: { output: { result: {
      execution: { id: 'original-result', state: 'completed' },
      content, value: JSON.parse(content), truncated: false
    } } } }

    expect(JSON.parse(buildBoundedToolObservation(observation))).toEqual(observation)
  })

  it('retains complete review capabilities while exposing context pressure', () => {
    const tools: OpenAITool[] = [
      'load_toolkit',
      'file_system__file__read',
      'weather__openmeteo__getWeather'
    ].map((name) => ({
      type: 'function',
      function: { name, description: name, parameters: { type: 'object' } }
    }))
    const params = {
      transcript: [{ role: 'user' as const, content: 'Review the evidence.' }],
      systemPrompt: 'Review completion.',
      tools,
      compactionTriggerTokens: 1,
      forceCompaction: true
    }

    expect(prepareAgentModelContext(params).tools.length).toBeLessThan(tools.length)

    const review = prepareAgentModelContext({ ...params, preserveToolSchemas: true })

    expect(review.tools).toEqual(tools)
    expect(review.estimatedInputTokens).toBeGreaterThan(params.compactionTriggerTokens)
  })

  it('budgets native context tokens without counting ciphertext or source snapshots', () => {
    const context = {
      provider: LLMProviders.OpenAI, model: 'gpt-6.1-sol', binding: 'connection',
      output: [{ type: 'compaction', id: 'cmp', encrypted_content: 'x'.repeat(100_000) }],
      estimatedTokens: 500,
      sourceTranscript: [{ role: 'user' as const, content: 'Evidence '.repeat(100_000) }]
    }
    const transcript: AgentToolTranscriptMessage[] = [{
      role: 'assistant', content: 'Generated response', compactionContext: context,
      reasoningItems: [{ provider: LLMProviders.OpenAI, id: 'rs', text: '', encryptedContent: 'x'.repeat(100_000) }]
    }]
    const prepared = prepareAgentModelContext({
      transcript, systemPrompt: '', tools: [], compactionTriggerTokens: 1_000,
      forceCompaction: true
    })

    expect(prepared.estimatedInputTokens).toBeGreaterThanOrEqual(500)
    expect(prepared.estimatedInputTokens).toBeLessThan(1_000)
    expect(prepared.transcript[0]).toEqual(transcript[0])
  })

  it('preserves UI text until context pressure requires reloadable evidence to shrink', () => {
    const transcript: AgentToolTranscriptMessage[] = []
    for (let index = 0; index < 12; index += 1) {
      transcript.push({ role: 'tool', toolCallId: String(index),
        toolName: 'computer_use__cua__get_window_state',
        content: JSON.stringify({ status: index === 1 ? 'error' : 'success',
          ...(index !== 2 ? { output_log_path: `/logs/${index}.json` } : {}),
          data: { output: { elements: 'Old screen '.repeat(400) } } }) })
    }
    const original = JSON.stringify(transcript)
    const normal = prepareAgentModelContext({
      transcript, systemPrompt: '', tools: [], compactionTriggerTokens: 96_000
    })

    expect(normal.transcript).toEqual(transcript)
    expect(normal.wasCompacted).toBe(false)

    const result = prepareAgentModelContext({
      transcript, systemPrompt: '', tools: [], compactionTriggerTokens: 1
    })
    expect(result.transcript[0]!.content.length).toBeLessThan(1_500)
    expect(result.transcript[0]!.content).toContain('/logs/0.json')
    expect(result.transcript[1]).toEqual(transcript[1])
    expect(result.transcript[2]).toEqual(transcript[2])
    expect(result.transcript.slice(-8)).toEqual(transcript.slice(-8))
    expect(JSON.stringify(transcript)).toBe(original)
    expect(result.estimatedInputTokens).toBeLessThan(result.estimatedInputTokensBeforePreparation)
  })
  it.each([
    'computer_use__cua__get_window_state',
    'browser_use__cli__screenshot',
    'file_system__file__readImage',
    'file_system__file__readPdf'
  ])('keeps only the two most recent %s image results', (toolName) => {
    const transcript: AgentToolTranscriptMessage[] = [
      { role: 'user', content: 'Operate the app.' }
    ]
    for (let index = 1; index <= 4; index += 1) {
      transcript.push({
        role: 'tool',
        toolCallId: `cua-${index}`,
        toolName,
        content: `Capture ${index}`,
        files: [
          {
            dataBase64: 'x'.repeat(100_000),
            mediaType: 'image/png'
          }
        ]
      })
    }

    const context = prepareAgentModelContext({
      transcript,
      systemPrompt: 'Use tools.',
      tools: [],
      compactionTriggerTokens: 10_000
    })
    const toolMessages = context.transcript.filter(
      (message) => message.role === 'tool'
    )

    expect(toolMessages[0]).not.toHaveProperty('files')
    expect(toolMessages[1]).not.toHaveProperty('files')
    expect(toolMessages[2]).toHaveProperty('files')
    expect(toolMessages[3]).toHaveProperty('files')
    expect(context.wasCompacted).toBe(false)
    expect(context.estimatedInputTokens).toBeLessThan(10_000)
  })

  it('preserves a complete parallel inspection batch and reloadable older evidence', () => {
    const image = { dataBase64: 'x'.repeat(100_000), mediaType: 'image/png' }
    const document = { dataBase64: 'document', mediaType: 'application/pdf' }
    const transcript: AgentToolTranscriptMessage[] = [
      { role: 'user', content: 'Inspect these documents.', files: [image] }
    ]

    appendToolExchange(transcript, 'older', JSON.stringify({
      status: 'success',
      data: { path: '/tmp/older.pdf', figure_count: 3 }
    }))
    const olderResult = transcript.at(-1)!
    if (olderResult.role === 'tool') {
      olderResult.files = [image, document]
    }

    const calls = ['first', 'second', 'third'].map(createToolCall)
    transcript.push({ role: 'assistant', content: '', toolCalls: calls })
    for (const call of calls) {
      transcript.push({
        role: 'tool',
        toolCallId: call.id,
        toolName: call.function.name,
        content: JSON.stringify({ path: `/tmp/${call.id}.pdf` }),
        files: [image, image]
      })
    }
    appendToolExchange(transcript, 'save', 'Verified counts saved.')

    const original = structuredClone(transcript)
    const context = prepareAgentModelContext({
      transcript,
      systemPrompt: '',
      tools: [],
      compactionTriggerTokens: 96_000
    })

    expect(context.transcript[0]).toEqual(original[0])
    expect(context.transcript[2]).toEqual({
      ...original[2],
      files: [document]
    })
    expect(context.transcript.slice(3)).toEqual(original.slice(3))
    expect(transcript).toEqual(original)
  })

  it('preserves older computer-use evidence below the context budget', () => {
    const transcript: AgentToolTranscriptMessage[] = [
      { role: 'user', content: 'Operate the app.' }
    ]
    for (let index = 1; index <= 7; index += 1) {
      const toolCall = createComputerUseToolCall(`cua-${index}`)
      transcript.push(
        { role: 'assistant', content: '', toolCalls: [toolCall] },
        {
          role: 'tool',
          toolCallId: toolCall.id,
          toolName: toolCall.function.name,
          content: JSON.stringify({
            status: 'success',
            data: `capture ${index} `.repeat(200)
          })
        }
      )
    }

    const original = structuredClone(transcript)
    const context = prepareAgentModelContext({
      transcript,
      systemPrompt: 'Use tools.',
      tools: [],
      compactionTriggerTokens: 96_000
    })

    expect(context.wasCompacted).toBe(false)
    expect(context.transcript).toEqual(original)
  })

  it('exposes pressure to semantic continuity without clipping evidence on recovery', () => {
    const transcript: AgentToolTranscriptMessage[] = [
      { role: 'user', content: 'Download the remaining documents.' }
    ]
    for (let index = 0; index < 20; index += 1) {
      appendToolExchange(transcript, String(index), JSON.stringify({
        status: index === 0 ? 'error' : 'success',
        data: { output: {
          elements: 'Captured controls. '.repeat(300),
          document_id: `document-${index}`,
          ...(index === 0 ? { error_code: 'browser_consent_required' } : {})
        } }
      }))
    }

    const original = structuredClone(transcript)
    const context = prepareAgentModelContext({
      transcript, systemPrompt: 'Use tools.', tools: [],
      compactionTriggerTokens: 2_000,
      forceCompaction: true
    })
    expect(context.estimatedInputTokens).toBeGreaterThan(2_000)
    expect(context.transcript).toEqual(original)
  })

  it('scales the 90% compaction ceiling to local and remote context limits', () => {
    expect(resolveContextCompactionTriggerTokens(LLMProviders.LlamaCPP, 'local.gguf'))
      .toBe(Math.floor(LOCAL_LLM_CONTEXT_WINDOW_TOKENS * 0.9))
    expect(resolveContextCompactionTriggerTokens(LLMProviders.LlamaCPP, 'local.gguf', 131_072))
      .toBe(117_964)
    expect(resolveContextCompactionTriggerTokens(LLMProviders.Anthropic, 'custom-model', 200_000))
      .toBe(180_000)
    expect(resolveContextCompactionTriggerTokens(LLMProviders.OpenRouter, 'custom-model'))
      .toBe(115_200)
  })

  it('scales recovery to the failed request within the endpoint budget', () => {
    expect(
      resolveAgentContextRecoveryTriggerTokens(LLMProviders.LlamaCPP)
    ).toBe(Math.floor(LOCAL_LLM_CONTEXT_WINDOW_TOKENS * 0.5))
    expect(
      resolveAgentContextRecoveryTriggerTokens(LLMProviders.OpenAI)
    ).toBe(64_000)
    expect(resolveAgentContextRecoveryTriggerTokens(LLMProviders.OpenAI, 1_050_000, 110_000))
      .toBe(55_000)
    expect(resolveAgentContextRecoveryTriggerTokens(LLMProviders.OpenAI, 128_000, 10_000, 8_000))
      .toBe(9_000)
    expect(resolveAgentContextRecoveryTriggerTokens(LLMProviders.OpenAI, 16_000, 12_000, 9_000))
      .toBe(8_000)
    expect(resolveAgentContextRecoveryTriggerTokens(LLMProviders.Anthropic, 200_000, 300_000))
      .toBe(100_000)
  })

  it('uses the remaining local context capacity for model output', () => {
    const estimatedInputTokens = Math.floor(
      LOCAL_LLM_CONTEXT_WINDOW_TOKENS * 0.75
    )

    expect(
      resolveAgentMaxOutputTokens(
        LLMProviders.LlamaCPP,
        estimatedInputTokens
      )
    ).toBe(
      LOCAL_LLM_CONTEXT_WINDOW_TOKENS -
        estimatedInputTokens -
        Math.floor(LOCAL_LLM_CONTEXT_WINDOW_TOKENS * 0.05)
    )
    expect(
      resolveAgentMaxOutputTokens(LLMProviders.SGLang, 0)
    ).toBe(
      LOCAL_LLM_CONTEXT_WINDOW_TOKENS -
        Math.floor(LOCAL_LLM_CONTEXT_WINDOW_TOKENS * 0.05)
    )
  })

  it('leaves remote output limits to their providers', () => {
    expect(
      resolveAgentMaxOutputTokens(LLMProviders.OpenAI, 12_000)
    ).toBeUndefined()
  })

  it('reports an irreducibly oversized prompt without altering conversation messages', () => {
    const transcript: AgentToolTranscriptMessage[] = [
      { role: 'user', content: 'large request '.repeat(1_000) }
    ]

    const original = structuredClone(transcript)
    const context = prepareAgentModelContext({
      transcript,
      systemPrompt: 'Use tools.',
      tools: [],
      compactionTriggerTokens: 100
    })

    expect(context.estimatedInputTokens).toBeGreaterThan(100)
    expect(context.transcript).toEqual(original)
  })
})

it('recovers a failed batch only with its own fresh window and preserves the error', () => {
  const call = createComputerUseToolCall('steps', 'act')
  const target = { kind: 'window', pid: 42, window_id: 7 }
  call.function.arguments = JSON.stringify({ target })
  const frame = { ...target, snapshot_id: 'fresh', truncated: false, tree_markdown: 'Name', element_count: 1 }
  const receipt = (state: Record<string, unknown>): AgentToolTranscriptMessage => ({
    role: 'tool', toolCallId: call.id, toolName: call.function.name,
    content: JSON.stringify({ status: 'error', data: { output: { result: {
      success: false, error_code: 'sequence_precondition_failed', steps: [{ success: false }], post_action_state: state
    } } } })
  })
  expect(nativeWindow(receipt(frame), call)?.result['status']).toBe('error')
  expect(nativeWindow(receipt(frame))).toBeUndefined()
  for (const invalid of [{ window_id: 8 }, { pid: 41 }, { truncated: true }, { degraded: true }, { screenshot_frame_valid: false }]) {
    expect(nativeWindow(receipt({ ...frame, ...invalid }), call)).toBeUndefined()
  }
})

it('continues desktop focus only with the pending live refusal and its fresh window image', async () => {
  const window = { kind: 'window', pid: 42, window_id: 7 }
  const observe = createComputerUseToolCall('view', 'observe')
  const act = createComputerUseToolCall('point', 'act')
  act.function.arguments = JSON.stringify({ target: { ...window, live_view: 'old' }, focus: { x: 90, y: 50 } })
  const history: AgentToolTranscriptMessage[] = [
    { role: 'user', content: 'Select the item.' },
    { role: 'assistant', content: '', toolCalls: [observe] },
    { role: 'tool', toolCallId: observe.id, toolName: observe.function.name,
      content: JSON.stringify({ status: 'success', data: { output: { result: {
        ...window, snapshot_id: 'initial', tree_markdown: 'Item', element_count: 1
      } } } }) }
  ]
  const loop = new DesktopInteractionLoop()
  await loop.next(history, [], { isRecoveryAttempt: false }, async () => ({ toolCalls: [act] }), () => {})
  const receipt = (change: Record<string, unknown> = {}, capture = window): AgentToolTranscriptMessage => ({
    role: 'tool', toolCallId: act.id, toolName: act.function.name,
    files: [{ mediaType: 'image/png', dataBase64: 'ZnJhbWU=' }],
    content: JSON.stringify({ status: 'error', data: { output: { result: {
      success: false, error_code: 'live_input_not_sent', attempted_action_count: 0,
      completed_action_count: 0, missing_receipt: false, steps: [{ action: 'click', success: false }],
      post_action_state: { ...window, capture_target: capture, visual_state_id: 'current', screenshot_frame_valid: true },
      ...change
    } } } })
  })
  const fallback = receipt()
  history.push({ role: 'assistant', content: '', toolCalls: [act] }, fallback)
  await loop.next(history, [], { isRecoveryAttempt: false }, async (view, options) => {
    expect(options.interactionFocus).toBe('desktop')
    expect(view).toContain(fallback)
    return { textContent: 'Checking the updated window.' }
  }, () => {})
  expect(nativeWindow(fallback)).toBeUndefined()
  const refreshed = { ...window, live_view: 'fresh' }
  expect(nativeWindow(receipt({}, refreshed), act)?.result['status']).toBe('error')
  for (const invalid of [{ attempted_action_count: 1 }, { completed_action_count: 1 }, { missing_receipt: true }]) {
    expect(nativeWindow(receipt(invalid), act)).toBeUndefined()
  }
  expect(nativeWindow(receipt({}, { ...window, window_id: 8 }), act)).toBeUndefined()
})

it('recovers focus from a refused control only on the pending window with no completed input', () => {
  const target = { kind: 'window', pid: 42, window_id: 7 }
  const call = createComputerUseToolCall('select', 'act')
  call.function.arguments = JSON.stringify({
    target, steps: [{ action: 'click', parameters: { element_token: 'previous:1' } }]
  })
  const error = (changes = {}, capture = target): AgentToolTranscriptMessage => ({
    role: 'tool', toolName: call.function.name, toolCallId: call.id,
    content: JSON.stringify({ status: 'error', data: { output: { result: {
      success: false, error_code: 'stale_element_token', completed_action_count: 0,
      steps: [{ action: 'click', success: false, result: { status: 'refused' } }],
      post_action_state: {
        ...target, capture_target: capture, snapshot_id: 'current', tree_markdown: 'Options',
        element_count: 3, total_element_count: 3, returned_element_count: 3, truncated: false
      }, ...changes
    } } } })
  })
  expect(nativeWindow(error(), call)?.result['status']).toBe('error')
  expect(nativeWindow(error())).toBeUndefined()
  expect(nativeWindow(error({}, { ...target, window_id: 8 }), call)).toBeUndefined()
  for (const invalid of [{ completed_action_count: 1 }, { error_code: 'delivery_failed' },
    { steps: [{ action: 'click', success: false, result: { effect: 'partial' } }] }]) {
    expect(nativeWindow(error(invalid), call)).toBeUndefined()
  }
})
