import { describe, expect, it } from 'vitest'

import {
  getComputerUseConvergence,
  getComputerUseRetryBlocker
} from '@/core/llm-manager/llm-duties/react-llm-duty/computer-use-convergence'
import { projectBrowserRecoveryTools } from '@/core/llm-manager/llm-duties/react-llm-duty/browser-evidence'
import type { ExecutionRecord } from '@/core/llm-manager/llm-duties/react-llm-duty/agent-types'

const CLICK = 'computer_use.cua.click'
const BATCH = 'computer_use.cua.perform_actions'
const TARGET = { kind: 'desktop', display_id: 'primary' }
const INPUT = { target: TARGET, x: 500, y: 300 }

function buildComputerUseConvergenceHint(history: ExecutionRecord[]): string | null {
  return getComputerUseConvergence(history)?.hint ?? null
}

function click(visualStateId = 'unchanged'): ExecutionRecord {
  return {
    function: CLICK,
    status: 'success',
    requestedToolInput: JSON.stringify(INPUT),
    observation: JSON.stringify({ data: { output: {
      result: { effect: 'unverifiable' },
      post_action_state: { visual_state_id: visualStateId }
    } } })
  }
}

function batch(key = 'space', target = TARGET, repetitions = 1): ExecutionRecord {
  const inputs = [
    { action: 'click', parameters: { x: INPUT.x, y: INPUT.y } },
    { action: 'press_key', parameters: { key } }
  ]
  const steps = Array.from({ length: repetitions }, () => inputs).flat()

  return {
    ...click(),
    function: BATCH,
    requestedToolInput: JSON.stringify({ target, steps }),
    observation: JSON.stringify({ data: { output: {
      steps: steps.map(({ action }) => ({ action, success: true, result: { effect: 'unverifiable' } })),
      post_action_state: { visual_state_id: 'unchanged' }
    } } })
  }
}

describe('repeated successful UI observations', () => {
  const window = { pid: 41, window_id: 12, tree_markdown: 'Reading', visual_state_id: 'frame' }
  const observation = (name: string, input: object, result: object): ExecutionRecord => ({
    function: name,
    status: 'success',
    requestedToolInput: JSON.stringify(input),
    observation: JSON.stringify({ data: { output: { result: { success: true, ...result } } } })
  })
  const read = (state: object = {}): ExecutionRecord => observation('computer_use.cua.observe',
    { pid: 41, window_id: 12 }, { result: { ...window, ...state } })
  const run = (output: object = {}): ExecutionRecord => observation('browser_use.browser-use.run',
    { code: 'print(leon_observe())' }, { stdout: 'Ready', ...output })
  const inspect = (tab: string): ExecutionRecord => observation('browser_use.browser-use.inspect',
    {}, { observation: { tab_id: tab, state_id: 'same' } })
  const block = (history: ExecutionRecord[], next = history.at(-1)!): string | null =>
    getComputerUseRetryBlocker(history, next.function, next.requestedToolInput!)

  it('keeps distinct token navigation focused but stops returning through the same controls', () => {
    const target = { kind: 'window', pid: 41, window_id: 12 }
    const press = (token: string, snapshot: string, tree: string, changes = {}): ExecutionRecord =>
      observation('computer_use.cua.act', {
        target, steps: [{ action: 'click', parameters: { element_token: token } }]
      }, {
        steps: [{ action: 'click', success: true, result: { effect: 'unverifiable' } }],
        post_action_state: {
          ...target, snapshot_id: snapshot, tree_markdown: tree, truncated: false, element_count: 4,
          returned_element_count: 4, total_element_count: 4, ...changes
        }
      })
    const path = (prefix: string, changes = {}): ExecutionRecord[] => [
      press(prefix + '0:2', prefix + '1', 'Overview'),
      press(prefix + '1:3', prefix + '2', 'Options', changes),
      press(prefix + '2:1', prefix + '3', 'Selection')
    ]
    const first = [...path('a'), press('a3:2', 'a4', 'Edit'), read()]
    const repeat = [...first, ...path('b')]
    const same = press('b3:2', 'b4', 'Edit')
    expect(getComputerUseConvergence(path('a'))).toBeNull()
    expect(getComputerUseConvergence(path('a', { truncated: true }))).not.toBeNull()
    expect(getComputerUseConvergence(path('a', { tree_markdown: 'Selection' }))).not.toBeNull()
    expect(block(repeat, same)).toContain('same screens')
    expect(block(repeat, press('b3:1', 'b4', 'Review'))).toBeNull()
    for (const change of [{ window_id: 42 }, { truncated: true }, { tree_markdown: 'New options' }]) {
      expect(block([...first, ...path('b', change)], same)).toBeNull()
    }
    expect(block([...first, click(), ...path('b')], same)).toBeNull()
  })

  it('keeps expired native tokens and live view handles separate on the same window', () => {
    const target = { kind: 'window', pid: 41, window_id: 12 }
    const press = (parameters: object, window = target): ExecutionRecord =>
      observation('computer_use.cua.act', { target: window, steps: [{ action: 'click', parameters }] }, {})
    const live = { ...target, live_view: 'watch' }
    const old = { element_token: 'old:3' }
    const native = read({ snapshot_id: 'new', invalidated_snapshot_ids: ['old'] })
    const watch = read({ capture_target: live })
    expect(block([native], press(old))).toContain('expired')
    expect(block([native], press({ element_token: 'new:3' }))).toBeNull()
    expect(block([watch], press(old))).toContain('live=false')
    expect(block([watch], press({ row: 3 }, live))).toBeNull()
    expect(block([watch], press(old, { ...target, pid: 99 }))).toBeNull()
  })

  it('stops alternating refused steps across unchanged snapshots but allows a changed window', () => {
    const observe = (snapshot: string, tree = 'Editor'): ExecutionRecord => read({
      snapshot_id: snapshot, tree_markdown: tree, returned_element_count: 4,
      total_element_count: 4, element_count: 4, truncated: false
    })
    const refused = (index: number, snapshot: string): ExecutionRecord => ({
      function: 'computer_use.cua.act',
      status: 'error',
      requestedToolInput: JSON.stringify({
        target: { kind: 'window', pid: 41, window_id: 12 },
        steps: [{ action: 'click', parameters: { element_token: `${snapshot}:${index}` } }]
      }),
      observation: JSON.stringify({ data: { output: { result: {
        steps: [{ action: 'click', success: false, error_code: 'foreground_changed' }]
      } } } })
    })
    const attempts = [observe('old'), refused(1, 'old'), refused(2, 'old')]
    expect(block(attempts, refused(1, 'old'))).toContain('foreground')
    expect(block([...attempts, observe('new')], refused(1, 'new'))).toContain('foreground')
    expect(block([...attempts, observe('new')], refused(3, 'new'))).toBeNull()
    expect(block([...attempts, observe('new', 'Other editor')], refused(1, 'new'))).toBeNull()
    expect(block([...attempts, observation('computer_use.cua.bring_to_front', window, {})], refused(1, 'old'))).toBeNull()
  })

  it('requests the exact observed window for a token-only click without retargeting old input', () => {
    const token = { element_token: 's00000001:12' }
    const state = read({ snapshot_id: 's00000001' })
    const retry = (previous: ExecutionRecord, input: object): string | null =>
      getComputerUseRetryBlocker([previous], CLICK, JSON.stringify(input))
    const correction = JSON.parse(retry(state, token)!)
    expect(correction).toMatchObject({
      effect: 'not_sent', required_target: { kind: 'window', pid: 41, window_id: 12 }
    })
    expect(retry(state, { ...token, target: correction.required_target })).toBeNull()
    expect(retry(state, { ...token, pid: 47 })).toBeNull()
    expect(retry(read({ snapshot_id: 's00000002' }), token)).toBeNull()
    expect(retry({ ...state, status: 'error' }, token)).toBeNull()
  })

  it('stops a fourth unchanged read despite fresh capture IDs and reordered arguments', () => {
    const history = [1, 2, 3].map((id) => read({ snapshot_id: id }))
    expect(block(history.slice(0, 2))).toBeNull()
    expect(block(history, { ...read(), requestedToolInput: '{"window_id":12,"pid":41}' })).toContain('unchanged evidence')
    expect(block(history, { ...read(), requestedToolInput: '{"query":"different"}' })).toBeNull()
  })

  it('stops alternating inventory and state reads only when both views keep repeating', () => {
    const inventory = observation('computer_use.cua.list_windows', {}, { windows: [{ window_id: 12 }] })
    const change = observation('computer_use.cua.list_windows', {}, { windows: [{ window_id: 13 }] })
    const repeated = [inventory, read(), inventory, read(), inventory, read()]
    expect(block(repeated, inventory)).toContain('unchanged evidence')
    expect(block([...repeated.slice(1), inventory], read())).toContain('unchanged evidence')
    expect(block([...repeated.slice(0, 4), change, read()], inventory)).toBeNull()
    expect(block([...repeated.slice(0, 5), read({ visual_state_id: 'new' })], inventory)).toBeNull()
    expect(block([...repeated.slice(0, 4), click(), read()], inventory)).toBeNull()
    expect(block([inventory, inventory, inventory])).toContain('unchanged evidence')
  })

  it('directs failed browser batches back to observed controls without suppressing fresh work', () => {
    const rejected = { ...run(), status: 'error', observation: 'Access denied' }
    expect(getComputerUseConvergence([rejected])).toBeNull()
    expect(getComputerUseConvergence([rejected, rejected])?.hint).toContain('inspect')
    expect(getComputerUseConvergence([rejected, inspect('a'), rejected])).toBeNull()
  })

  it('offers controls after two script errors and restores scripts after recovery', () => {
    const failed = { ...run(), status: 'error' }
    const name = (action: string): string => 'browser_use__browser-use__' + action
    const tools = [name('run'), name('inspect'), name('act'), 'load_toolkit'].map((tool) => ({
      type: 'function' as const, function: { name: tool, parameters: {} }
    }))
    const attempts = [failed, failed]
    expect(projectBrowserRecoveryTools(tools, [failed])).toBe(tools)
    expect(projectBrowserRecoveryTools(tools, attempts)).toEqual(tools.slice(1))
    expect(projectBrowserRecoveryTools(tools, [...attempts, inspect('a')])).toEqual(tools.slice(1))
    expect(projectBrowserRecoveryTools(tools, [...attempts, inspect('a'), inspect('b')])).toBe(tools)
    expect(projectBrowserRecoveryTools(tools, [...attempts, click()])).toBe(tools)
    expect(projectBrowserRecoveryTools(tools.slice(0, 2), attempts)).toEqual(tools.slice(0, 2))
  })

  it('interrupts alternating failed targets when the loaded browser tools omit act', () => {
    const tools = ['run', 'screenshot', 'inspect'].map((action) => ({
      type: 'function' as const, function: { name: 'browser_use__browser-use__' + action, parameters: {} }
    }))
    const attempts = ['ambiguous_target', 'target_not_ready'].map((code) => ({
      ...run({ error_code: code }), status: 'error', requestedToolInput: JSON.stringify({ code })
    }))
    expect(projectBrowserRecoveryTools(tools, attempts.slice(1))).toBe(tools)
    expect(projectBrowserRecoveryTools(tools, attempts)).toEqual(tools.slice(1))
    expect(projectBrowserRecoveryTools(tools, [...attempts, inspect('a')])).toBe(tools)
    expect(projectBrowserRecoveryTools(tools.slice(0, 1), attempts)).toEqual(tools.slice(0, 1))
  })

  it('blocks a failed input across repeating cleanup actions until evidence or the route changes', () => {
    const key = (value: string, windowId = 12): ExecutionRecord => observation('computer_use.cua.press_key',
      { key: value, target: { kind: 'window', pid: 41, window_id: windowId } }, {})
    const denied = { ...key('f'), status: 'error', observation: 'Operation denied' }
    const pass = [denied, key('tab'), key('escape')]
    const history = [...pass, ...pass]
    expect(block(history, denied)).toContain('two passes')
    expect(block(history, key('f', 13))).toBeNull()
    expect(block(history, key('tab'))).toBeNull()
    expect(block(pass, denied)).toBeNull()
    expect(block([...pass, key('f'), ...pass.slice(1)], denied)).toBeNull()
    expect(block([...pass, denied, read(), key('escape')], denied)).toBeNull()
    expect(block([...history, read()], denied)).toBeNull()
    expect(block([...pass, denied, key('tab'), { ...key('escape'), observation: JSON.stringify({
      post_action_state: { visual_state_id: 'updated' }
    }) }], denied)).toBeNull()
    expect(block([...pass, denied, key('tab', 13), key('escape')], denied)).toBeNull()
  })

  it('bounds empty filtered window searches while allowing fresh evidence or a deliberate wait', () => {
    const search = (id: number, changes: object = {}, query = 'Status'): ExecutionRecord =>
      observation('computer_use.cua.get_window_state', { pid: 41, window_id: 12, query }, { result: {
        pid: 41, window_id: 12, snapshot_id: id, invalidated_snapshot_ids: [id - 1],
        elements: [], elements_complete: false, total_element_count: 12,
        returned_element_count: 0, omitted_element_count: 0, truncated: false, ...changes
      } })
    const history = [search(1), search(2), search(3)]
    expect(block(history.slice(0, 2))).toBeNull()
    expect(block(history)).toContain('unchanged evidence')
    expect(block(history, search(4, {}, 'Other'))).toBeNull()
    expect(block([search(1), click(), search(3)])).toBeNull()
    expect(block([{ ...search(1), startedAt: Date.now() - 60_000 }, search(2), search(3)])).toBeNull()
    expect(block(history.map((_, index) => search(index, {}, '')))).toBeNull()
    for (const change of [{ elements: [{ label: 'Found' }] }, { total_element_count: 13 },
      { window_title: 'Updated' }, { focused_element: 'New' }]) {
      expect(block([search(1), search(2), search(3, change)])).toBeNull()
    }
    for (const partial of [{ omitted_element_count: 1 }, { returned_element_count: 1 }, { truncated: true },
      { degraded: true }, { total_element_count: 0 }, { tree_diff: 'diff' }]) {
      expect(block(history.map((_, index) => search(index, partial)))).toBeNull()
    }
    expect(block(history.map((entry) => ({ ...entry, modelFileCount: 1 })))).toBeNull()
  })

  it('allows new evidence, new targets, intervening actions and incomplete captures', () => {
    for (const change of [{ tree_markdown: 'Updated' }, { visual_state_id: 'other' }, { pid: 1 },
      { window_id: 2 }, { truncated: true }, { degraded: true }, { tree_diff: 'changed' }]) {
      expect(block([read(), read(), read(change)])).toBeNull()
    }
    expect(block([read(), click(), read()])).toBeNull()
    expect(block([read(), read(), { ...read(), status: 'error' }])).toBeNull()
    expect(block([{ ...read(), startedAt: Date.now() - 60_000 }, read(), read()])).toBeNull()
  })

  it('requires a tab choice after ambiguity even if the next inspection changes its filter', () => {
    const failed: ExecutionRecord = {
      ...observation('browser_use.browser-use.inspect', {}, {
        success: false, observation: { requires_tab_selection: true, effect: 'not_sent' }
      }),
      status: 'error'
    }
    const retry = (args: object): ExecutionRecord => ({ ...failed, requestedToolInput: JSON.stringify(args) })
    expect(block([failed], retry({ limit: 5 }))).toContain('tab_id')
    expect(block([failed], retry({ tab_id: 'current' }))).toContain('tab_id')
    expect(block([failed], retry({ tab_id: 'chosen' }))).toBeNull()
    expect(block([failed, click()], retry({}))).toBeNull()
    expect(block([{ ...failed, startedAt: Date.now() - 60_000 }], retry({}))).toBeNull()
    expect(block([{ ...failed, observation: '{}' }], retry({}))).toBeNull()
  })

  it('requires the same tab and page for browser inspections', () => {
    expect(block([inspect('a'), inspect('a'), inspect('a')])).toContain('unchanged evidence')
    expect(block([inspect('a'), inspect('a'), inspect('b')])).toBeNull()
  })

  it('compares browser output without volatile paths and timings', () => {
    const history = [1, 2, 3].map((id) => run({ duration_ms: id, artifacts_directory: String(id) }))
    expect(block(history)).toContain('unchanged evidence')
    expect(block([...history, run({ stdout: 'Updated' })])).toBeNull()
    expect(block(history, { ...run(), requestedToolInput: '{"code":"print(current_tab())"}' })).toBeNull()
  })

  it.each(['inspect', 'screenshot'])('offers %s after identical browser reads and restores scripting on new evidence', (fallback) => {
    const tools = ['run', fallback].map((action) => ({
      type: 'function' as const, function: { name: 'browser_use__browser-use__' + action, parameters: {} }
    }))
    const history = [run(), run(), run()]
    expect(getComputerUseConvergence(history.slice(1))).toBeNull()
    expect(getComputerUseConvergence(history)?.hint).toContain('unchanged evidence')
    expect(getComputerUseConvergence([...history, run({ stdout: 'Updated' })])).toBeNull()
    expect(projectBrowserRecoveryTools(tools, history.slice(1))).toBe(tools)
    expect(projectBrowserRecoveryTools(tools, history)).toEqual([tools[1]])
    expect(projectBrowserRecoveryTools(tools, [...history, inspect('a')])).toBe(tools)
    expect(projectBrowserRecoveryTools(tools, [...history, run({ stdout: 'Updated' })])).toBe(tools)
    expect(projectBrowserRecoveryTools([tools[0]!], history)).toEqual([tools[0]])
    expect(projectBrowserRecoveryTools(tools, [read(), read(), read()])).toBe(tools)
  })

  it('offers inspection for alternating unchanged checks without blocking another action', () => {
    const submit = (stdout = 'Waiting'): ExecutionRecord => observation('browser_use.browser-use.run',
      { code: 'submit()' }, { stdout, input_activity_path: 'activity' })
    const history = [run(), submit(), run(), submit(), run()]
    expect(getComputerUseConvergence(history)?.hint).toContain('unchanged evidence')
    expect(block(history, submit())).toBeNull()
    expect(getComputerUseConvergence([...history.slice(0, 4), run({ stdout: 'Done' })])).toBeNull()
    expect(getComputerUseConvergence([...history.slice(0, 3), submit('Done'), run()])).toBeNull()
    expect(getComputerUseConvergence([{ ...run(), startedAt: Date.now() - 60_000 }, ...history.slice(1)])).toBeNull()
  })

  it('stops alternating browser reads only after both scripts repeat without new evidence or recorded input', () => {
    const tabs = { ...run(), requestedToolInput: JSON.stringify({ code: 'print(list_tabs())' }) }
    const history = [run(), tabs, run(), tabs, run()]
    expect(block([...history, tabs], run())).toContain('observed HTTP(S) link')
    expect(block([...history, tabs].slice(1), run())).toBeNull()
    expect(block([...history, { ...tabs, observation: run({ stdout: 'New tab' }).observation }], run())).toBeNull()
    expect(block([...history, { ...tabs, observation: run({ input_activity_path: 'activity' }).observation }], run())).toBeNull()
  })

  it('leaves browser actions, opaque output and unrelated tools alone', () => {
    for (const output of [{ stdout: '' }, { output_truncated: true }, { input_activity_path: 'activity' },
      { pointer_events: [{}] }, { browser_actions: [{ success: true }] }]) {
      expect(block([run(output), run(output), run(output)])).toBeNull()
    }
    const other = { ...run(), function: 'another.tool.run' }
    expect(block([other, other, other])).toBeNull()
  })
})

describe('computer-use retry guard', () => {
  it('ignores animation for semantic input but respects changed content and canvas pixels', () => {
    const target = { kind: 'window', pid: 7, window_id: 8 }
    const input = JSON.stringify({ target, element_token: 'snapshot:1' })
    const pixels = JSON.stringify({ target, x: 20, y: 10 })
    const record = (frame: string, text: string, requestedToolInput = input): ExecutionRecord => ({
      ...click(), requestedToolInput,
      observation: JSON.stringify({
        result: { effect: 'unverifiable' },
        post_action_state: { ...target, element_count: 2, visual_state_id: frame, tree_markdown: text }
      })
    })
    const first = record('frame', 'Page one')
    expect(getComputerUseRetryBlocker([first, record('blink', 'Page one')], CLICK, input)).toBeTruthy()
    expect(getComputerUseRetryBlocker([first, record('frame', 'Page two')], CLICK, input)).toBeNull()
    expect(getComputerUseRetryBlocker([
      record('frame', 'Canvas', pixels), record('changed', 'Canvas', pixels)
    ], CLICK, pixels)).toBeNull()
  })

  it('uses CLI batch outcomes in the shared guard even when scripts catch failures', () => {
    const target = { selector: '#download', text: 'Download' }
    const action = { action: 'download', target, tab_id: 'tab-a', success: false,
      effect: 'unverifiable', state_id: 'same', error_code: 'outcome_timeout' }
    const input = JSON.stringify({ tab_id: 'tab-a', action: 'download', target })
    const batch: ExecutionRecord = {
      function: 'browser_use.browser-use.run', status: 'success', requestedToolInput: '{"code":"caught_error()"}',
      observation: JSON.stringify({ output: { result: { success: false, browser_actions: [action, action, action] } } })
    }
    expect(buildComputerUseConvergenceHint([batch])).toContain('multiple uncertain actions')
    expect(getComputerUseRetryBlocker([batch], 'browser_use.browser-use.act', input)).toContain('retry blocked')
    const inspect: ExecutionRecord = { function: 'browser_use.browser-use.inspect', status: 'success',
      requestedToolInput: '{"tab_id":"tab-a"}', observation: '{"observation":{"state_id":"changed"}}' }
    expect(getComputerUseRetryBlocker([batch, inspect], 'browser_use.browser-use.act', input)).toBeNull()
    expect(getComputerUseRetryBlocker([batch], 'browser_use.browser-use.act', JSON.stringify({
      tab_id: 'tab-b', action: 'download', target
    }))).toBeNull()
  })

  it('checks every browser batch ref for a repeated uncertain input on the same tab', () => {
    const name = 'browser_use.browser-use.act'
    const action = { action: 'click', ref: 'row', tab_id: 'tab-a', success: false,
      effect: 'unverifiable', state_id: 'same', error_code: 'outcome_timeout' }
    const batch: ExecutionRecord = {
      function: name, status: 'error', requestedToolInput: '{}',
      observation: JSON.stringify({ output: { result: { browser_actions: [action, action, action] } } })
    }
    const steps = [{ action: 'select', ref: 'other', value: 'value' }, { action: 'click', ref: 'row' }]
    const retry = (tab: string): string | null => getComputerUseRetryBlocker(
      [batch], name, JSON.stringify({ tab_id: tab, steps })
    )
    expect(retry('tab-a')).toContain('retry blocked')
    expect(retry('tab-b')).toBeNull()
  })

  it('shares browser DOM retry detection and resets it only when the observed state changes', () => {
    const name = 'browser_use.playwright.act'
    const input = JSON.stringify({ tab_id: 'tab-a', action: 'click', ref: 'e1' })
    const action: ExecutionRecord = {
      function: name, requestedToolInput: input, status: 'success',
      observation: JSON.stringify({ output: { state_id: 'same', effect: 'unverifiable' } })
    }
    const inspection = { ...action, function: 'browser_use.playwright.inspect',
      observation: JSON.stringify({ output: { state_id: 'same' } }) }
    expect(getComputerUseRetryBlocker([action, action, inspection], name, input)).toContain('retry blocked')
    const changed = { ...inspection, observation: JSON.stringify({ output: { state_id: 'changed' } }) }
    expect(getComputerUseRetryBlocker([action, action, changed], name, input)).toBeNull()
    expect(getComputerUseRetryBlocker([action, action], name, JSON.stringify({ tab_id: 'tab-b', action: 'click', ref: 'e1' }))).toBeNull()
  })

  it('blocks nearby clicks only after repeated uncertain unchanged results', () => {
    const next = JSON.stringify({ ...INPUT, x: 503 })
    expect(getComputerUseRetryBlocker([click()], CLICK, next)).toBeNull()
    expect(getComputerUseRetryBlocker([click(), click()], CLICK, next)).toContain('retry blocked')
    expect(getComputerUseRetryBlocker([click(), click('changed')], CLICK, next)).toBeNull()
  })

  it('stops repeated unverified desktop clicks despite incidental screen changes', () => {
    const name = 'computer_use.cua.act'
    const focus = (x: number): string => JSON.stringify({ target: TARGET, focus: { x, y: INPUT.y } })
    const attempt = (id: string, effect = 'unverifiable'): ExecutionRecord => ({
      function: name, status: 'success', startedAt: Date.now(), requestedToolInput: focus(INPUT.x),
      observation: JSON.stringify({ data: { output: { result: {
        steps: [{ action: 'click', success: true, result: { effect } }],
        post_action_state: { visual_state_id: id, capture_target: TARGET }
      } } } })
    })
    const history = [attempt('a'), attempt('b'), attempt('c')]
    const check = (steps: ExecutionRecord[], x = INPUT.x): string | null =>
      getComputerUseRetryBlocker(steps, name, focus(x))
    expect(check(history)).toContain('retry blocked')
    expect(check(history.slice(1))).toBeNull()
    expect(check(history, INPUT.x + 1)).toBeNull()
    expect(check([...history, attempt('d', 'confirmed')])).toBeNull()
    expect(check([{ ...attempt('a'), startedAt: Date.now() - 60_000 }, ...history.slice(1)])).toBeNull()
  })

  it('treats guesses within one control-sized region as the same retry', () => {
    const first = {
      ...click(),
      requestedToolInput: JSON.stringify({ ...INPUT, x: 294, y: 821 })
    }
    const second = {
      ...click(),
      requestedToolInput: JSON.stringify({ ...INPUT, x: 293, y: 821 })
    }
    const next = JSON.stringify({ ...INPUT, x: 262, y: 824 })

    expect(getComputerUseRetryBlocker([first, second], CLICK, next))
      .toContain('retry blocked')
  })

  it('blocks repeated structured failures without inventing a visual outcome', () => {
    const failed = { ...click(), status: 'error', observation: JSON.stringify({
      data: { output: { error_code: 'foreground_unavailable' } }
    }) }
    expect(getComputerUseRetryBlocker([failed], CLICK, JSON.stringify(INPUT))).toBeNull()
    expect(getComputerUseRetryBlocker([failed, failed], CLICK, JSON.stringify(INPUT)))
      .toContain('foreground_unavailable')
    expect(getComputerUseRetryBlocker([failed, failed], CLICK,
      JSON.stringify({ ...INPUT, delivery_mode: 'background' }))).toContain('foreground_unavailable')
    expect(getComputerUseRetryBlocker([failed, failed, click('recovered')], CLICK, JSON.stringify(INPUT))).toBeNull()
    const differentFailure = { ...failed, observation: JSON.stringify({ error_code: 'stale_element' }) }
    expect(getComputerUseRetryBlocker([failed, differentFailure], CLICK, JSON.stringify(INPUT))).toBeNull()
  })

  it('allows a retry after successful focus recovery on the same window', () => {
    const input = JSON.stringify({ pid: 42, window_id: 7, x: 100, y: 100 })
    const failed = { ...click(), requestedToolInput: input, status: 'error',
      observation: JSON.stringify({ error_code: 'foreground_unavailable' }) }
    const focus = { ...failed, function: 'computer_use.cua.bring_to_front',
      status: 'success', observation: '{}' }
    expect(getComputerUseRetryBlocker([failed, failed, focus], CLICK, input)).toBeNull()
    expect(getComputerUseRetryBlocker([failed, failed, { ...focus, status: 'error' }], CLICK, input))
      .toContain('foreground_unavailable')
    expect(getComputerUseRetryBlocker([failed, failed, {
      ...focus, requestedToolInput: JSON.stringify({ pid: 42, window_id: 8 })
    }], CLICK, input)).toContain('foreground_unavailable')
  })

  it('includes the attempted failed batch step but ignores unexecuted steps', () => {
    const failed = { ...batch(), status: 'error', observation: JSON.stringify({ steps: [
      { action: 'click', success: false, error_code: 'foreground_unavailable' }
    ] }) }
    expect(getComputerUseRetryBlocker([failed, failed], CLICK, JSON.stringify(INPUT)))
      .toContain('foreground_unavailable')
    expect(getComputerUseRetryBlocker([failed, failed], 'computer_use.cua.press_key',
      JSON.stringify({ target: TARGET, key: 'space' }))).toBeNull()
  })

  it('does not attach desktop fallback evidence to a window input', () => {
    const action = { ...click(), requestedToolInput: JSON.stringify({ pid: 42, window_id: 7, x: 500, y: 300 }),
      observation: JSON.stringify({ result: { effect: 'unverifiable' }, post_action_state: {
        visual_state_id: 'desktop', capture_target: { kind: 'desktop' }
      } }) }
    expect(getComputerUseRetryBlocker([action, action], CLICK, action.requestedToolInput)).toBeNull()
  })

  it('allows different points, targets, and tools', () => {
    const history = [click(), click()]
    for (const input of [
      { ...INPUT, x: 900 },
      { x: 500, y: 300, pid: 42, window_id: 7 }
    ]) {
      expect(getComputerUseRetryBlocker(history, CLICK, JSON.stringify(input))).toBeNull()
    }
    expect(getComputerUseRetryBlocker(history, 'other.tool.click', JSON.stringify(INPUT))).toBeNull()
  })

  it('requires changed evidence on the affected target to reset', () => {
    const observation = {
      ...click(), function: 'computer_use.cua.get_desktop_state',
      requestedToolInput: '{}'
    }
    expect(getComputerUseRetryBlocker([click(), click(), observation], CLICK, JSON.stringify(INPUT))).toContain('retry blocked')
    expect(getComputerUseRetryBlocker([click(), click(), {
      ...observation, observation: JSON.stringify({ result: { visual_state_id: 'changed' } })
    }], CLICK, JSON.stringify(INPUT))).toBeNull()
    for (const invalid of [
      { ...observation, status: 'error' },
      { ...observation, observation: '{}' },
      { ...observation, requestedToolInput: JSON.stringify({ target: { kind: 'desktop', display_id: 'other' } }) }
    ]) {
      expect(getComputerUseRetryBlocker([click(), click(), invalid], CLICK, JSON.stringify(INPUT))).toContain('retry blocked')
    }
  })

  it('does not treat missing captures or confirmed effects as no progress', () => {
    for (const observation of [
      JSON.stringify({ result: { effect: 'unverifiable' } }),
      JSON.stringify({ result: { effect: 'confirmed' }, visual_state_id: 'unchanged' })
    ]) {
      const action = { ...click(), observation }
      expect(getComputerUseRetryBlocker([action, action], CLICK, JSON.stringify(INPUT))).toBeNull()
    }
  })

  it('counts one final frame once even when a native batch repeats an input', () => {
    const sequence = batch('space', TARGET, 2)
    const input = JSON.stringify(INPUT)
    expect(getComputerUseRetryBlocker([sequence], CLICK, input)).toBeNull()
    expect(getComputerUseRetryBlocker([sequence, sequence], CLICK, input)).toContain('retry blocked')
    // Repeated sequences still warrant a warning, even inside one batch.
    expect(buildComputerUseConvergenceHint([sequence])).toContain('sequence')
    expect(buildComputerUseConvergenceHint([sequence])).not.toContain('same visual state')
    expect(buildComputerUseConvergenceHint([batch()])).toBeNull()
  })

  it('bounds refused points across changing frames while leaving fresh native input available', () => {
    const name = 'computer_use.cua.act'
    const window = { kind: 'window', pid: 42, window_id: 7 }
    const focus = { x: 60, y: 30 }
    const attempt = (view: string, next: string): ExecutionRecord => ({
      function: name, status: 'error',
      requestedToolInput: JSON.stringify({ target: { ...window, live_view: view }, focus, steps: [{ text: 'Find' }] }),
      observation: JSON.stringify({ data: { output: { result: {
        error_code: 'live_input_not_sent', attempted_action_count: 0, completed_action_count: 0, missing_receipt: false,
        steps: [{ action: 'click', success: false }, { action: 'type_text', success: false }],
        post_action_state: { ...window, visual_state_id: next, capture_target: { ...window, live_view: next } }
      } } } })
    })
    const history = [attempt('first', 'second'), attempt('second', 'third')]
    const current = { ...window, live_view: 'third' }
    const check = (target: object, point = focus): string | null =>
      getComputerUseRetryBlocker(history, name, JSON.stringify({ target, focus: point }))
    expect(check(current)).toContain('live=false')
    expect(check(window)).toBeNull()
    expect(check({ ...current, window_id: 8 })).toBeNull()
    expect(check(current, { x: 360, y: 250 })).toBeNull()
  })

  it('accepts a leading click and plain typing on the current view without reusing a refused view', () => {
    const name = 'computer_use.cua.act'
    const win = { kind: 'window', pid: 42, window_id: 7 }
    const current = { ...win, live_view: 'current' }
    const click = { action: 'click', parameters: { x: 50, y: 30 } }
    const type = { action: 'type_text', parameters: { text: 'Search terms' } }
    const request = (target: object, steps: object[]): string => JSON.stringify({ target, steps })
    const failed: ExecutionRecord = {
      function: name, status: 'error',
      requestedToolInput: request({ ...win, live_view: 'old' }, [click]),
      observation: JSON.stringify({ data: { output: { result: {
        error_code: 'live_input_not_sent', post_action_state: { capture_target: current }
      } } } })
    }
    expect(getComputerUseRetryBlocker([failed], name, failed.requestedToolInput!)).toContain('expired')
    for (const steps of [[click], [click, type], [click, { text: 'Search terms' }]]) {
      expect(getComputerUseRetryBlocker([failed], name, request(current, steps))).toBeNull()
      expect(getComputerUseRetryBlocker([], name, request(win, steps))).toBeNull()
    }
    for (const steps of [
      [type, click], [click, click], [{ ...click, expect: 'Title' }, type],
      [click, { ...type, parameters: { ...type.parameters, element_token: 'other' } }],
      [click, { ...type, parameters: { ...type.parameters, mode: 'replace' } }]
    ]) {
      expect(getComputerUseRetryBlocker([], name, request(current, steps))).toContain('No input was sent')
    }
  })

  it('rejects unsafe pixel menus before dispatch and allows standalone grounded requests', () => {
    const name = 'computer_use.cua.act'
    const focus = { x: 4, y: 8, button: 'right' }
    const check = (args: object): string | null =>
      getComputerUseRetryBlocker([], name, JSON.stringify({ target: TARGET, ...args }))
    expect(check({ focus })).toBeNull()
    expect(check({ steps: [{ action: 'click', parameters: focus }] })).toBeNull()
    for (const args of [
      { focus, steps: [{ key: 'return' }] }, { focus: { ...focus, count: 2 } },
      { focus: { ...focus, extra: true } }, { focus, target: { kind: 'desktop' } },
      { focus, target: { kind: 'window', pid: 42, window_id: 7, live_view: 'active' } }
    ]) {
      expect(check(args)).toContain('No input was sent')
    }
  })

  it('blocks repeated unsupported controls even when no batch step ran', () => {
    const name = 'computer_use.cua.act'
    const target = { kind: 'window', pid: 42, window_id: 7 }
    const menu = (token: string): string => JSON.stringify({
      target, steps: [{ action: 'click', parameters: { element_token: token, button: 'right' } }]
    })
    const failed: ExecutionRecord = {
      function: name, requestedToolInput: menu('first'), status: 'error',
      observation: JSON.stringify({ error_code: 'unsupported_control_action', effect: 'not_sent' })
    }
    expect(getComputerUseRetryBlocker([failed], name, menu('first'))).toContain('retry blocked')
    expect(getComputerUseRetryBlocker([failed], name, menu('second'))).toBeNull()
    const pixels = JSON.stringify({ target: TARGET, focus: { x: 20, y: 30, button: 'right' } })
    expect(getComputerUseRetryBlocker([failed], name, pixels)).toContain('Observe')
    expect(getComputerUseRetryBlocker([failed, batch()], name, pixels)).toBeNull()
  })

  it('requests a non-live window capture before dragging tokens from a tree or live view', () => {
    const win = { pid: 42, window_id: 7 }
    const drag = JSON.stringify({ ...win, from_element_token: 'view:1', to_element_token: 'view:2' })
    const check = (state: object): string | null => getComputerUseRetryBlocker([{
      function: 'computer_use.cua.observe', status: 'success',
      observation: JSON.stringify({ data: { output: { result: { ...win, ...state } } } })
    }], 'computer_use.cua.drag_elements', drag)
    expect(check({ snapshot_id: 'view' })).toContain('live=false')
    expect(check({ capture_target: { live_view: 'active' } })).toContain('live=false')
    expect(check({ snapshot_id: 'view', screenshot_frame_valid: true })).toBeNull()
  })

  it('includes clicks inside executed and proposed batches', () => {
    expect(getComputerUseRetryBlocker([batch(), batch()], BATCH, batch().requestedToolInput!)).toContain('retry blocked')
    expect(getComputerUseRetryBlocker([batch(), batch()], CLICK, JSON.stringify(INPUT))).toContain('retry blocked')
    expect(buildComputerUseConvergenceHint([batch(), batch(), batch()])).toContain('same visual state')
    const focused = { ...batch(), function: 'computer_use.cua.act', requestedToolInput: JSON.stringify({
      target: TARGET, focus: { x: INPUT.x, y: INPUT.y },
      steps: [{ action: 'press_key', parameters: { key: 'space' } }]
    }) }
    expect(getComputerUseRetryBlocker([focused, focused], focused.function, focused.requestedToolInput!)).toContain('retry blocked')
    expect(getComputerUseRetryBlocker([focused, focused], CLICK, JSON.stringify(INPUT))).toContain('retry blocked')
  })

  it('matches compact keyboard steps to their full forms during retry checks', () => {
    const name = 'computer_use.cua.act'
    const request = (step: object): string => JSON.stringify({ target: TARGET, steps: [step] })
    const compact = request({ key: 'tab' })
    const full = request({ action: 'press_key', parameters: { key: 'tab' } })
    for (const [previous, next] of [[compact, full], [full, compact]] as const) {
      const attempt = { ...batch(), function: name, requestedToolInput: previous }
      expect(getComputerUseRetryBlocker([attempt, attempt], name, next)).toContain('retry blocked')
      expect(getComputerUseRetryBlocker([attempt, attempt], name, request({ text: 'tab' }))).toBeNull()
    }
  })

  it('checks compact button sequences against explicit clicks and vice versa', () => {
    const target = { kind: 'window', pid: 42, window_id: 7 }
    const action = {
      ...batch(), function: 'computer_use.cua.act',
      requestedToolInput: JSON.stringify({ target, buttons: ['Continue'] })
    }
    const expanded = { ...action, requestedToolInput: JSON.stringify({
      target, steps: [{ action: 'click', parameters: { name: 'Continue' } }]
    }) }
    const direct = { ...action, function: 'computer_use.cua.press_buttons',
      requestedToolInput: JSON.stringify({ pid: target.pid, window_id: target.window_id, buttons: ['Continue'] }) }
    for (const [past, next] of [
      [action, expanded], [expanded, action], [direct, expanded], [expanded, direct]
    ] as const) {
      expect(getComputerUseRetryBlocker([past, past], next.function, next.requestedToolInput))
        .toContain('retry blocked')
    }
  })

  it('checks a compact file panel edit against an explicit retry of its filename', () => {
    const target = { kind: 'window', pid: 42, window_id: 7 }
    const filename = 'note.rtf'
    const action = {
      ...batch(), function: 'computer_use.cua.act',
      requestedToolInput: JSON.stringify({ target, file_panel: { filename, directory: '/tmp' } })
    }
    const direct = { ...action, function: 'computer_use.cua.prepare_save',
      requestedToolInput: JSON.stringify({ pid: target.pid, window_id: target.window_id, filename, directory: '/tmp' }) }
    expect(getComputerUseRetryBlocker([direct, direct], action.function, action.requestedToolInput))
      .toContain('retry blocked')
    const retry = JSON.stringify({ target, text: filename, mode: 'replace' })
    expect(getComputerUseRetryBlocker([action, action], 'computer_use.cua.type_text', retry))
      .toContain('retry blocked')
  })

  it('does not attribute a batch capture to an earlier, different target', () => {
    const action = batch()
    action.requestedToolInput = JSON.stringify({ steps: [
      { action: 'click', parameters: INPUT },
      { action: 'press_key', parameters: { pid: 42, window_id: 7, key: 'space' } }
    ] })
    expect(getComputerUseRetryBlocker([action, action], CLICK, JSON.stringify(INPUT))).toBeNull()
  })

  it('does not attribute an uncertain key effect to a confirmed batch click', () => {
    const action = batch()
    action.observation = JSON.stringify({
      steps: [
        { action: 'click', success: true, result: { effect: 'confirmed' } },
        { action: 'press_key', success: true, result: { effect: 'unverifiable' } }
      ],
      post_action_state: { visual_state_id: 'unchanged' }
    })
    expect(getComputerUseRetryBlocker([action, action], CLICK, JSON.stringify(INPUT))).toBeNull()
  })

  it('ignores unexecuted steps in a stopped batch', () => {
    const stopped = { ...batch(), status: 'error', observation: JSON.stringify({
      steps: [], post_action_state: { visual_state_id: 'unchanged' }
    }) }
    expect(getComputerUseRetryBlocker([stopped, stopped], CLICK, JSON.stringify(INPUT))).toBeNull()
  })

  it('uses final evidence instead of an intermediate batch capture', () => {
    const action = batch()
    action.observation = JSON.stringify({ steps: [
      { action: 'click', success: true, result: { effect: 'unverifiable', visual_state_id: 'old' } },
      { action: 'press_key', success: true, result: { effect: 'unverifiable' } }
    ], post_action_state: { visual_state_id: 'changed' } })
    expect(getComputerUseRetryBlocker([click('old'), action], CLICK, JSON.stringify(INPUT))).toBeNull()
  })

  it.each(['scroll', 'hotkey', 'press_key', 'type_text'])(
    'also guards repeated ineffective %s input', (action) => {
      const input = JSON.stringify({ ...INPUT, direction: 'down', key: 'space', keys: ['ctrl', 'l'], text: 'example' })
      const execution = { ...click(), function: `computer_use.cua.${action}`, requestedToolInput: input }
      expect(getComputerUseRetryBlocker([execution, execution], execution.function, input)).toContain('retry blocked')
    }
  )

  it('ignores obsolete delivery overrides and ends a retry streak on a confirmed effect', () => {
    const history = [click(), click()]
    expect(getComputerUseRetryBlocker(history, CLICK, JSON.stringify({ ...INPUT, delivery_mode: 'foreground' }))).toContain('retry blocked')
    const confirmed = { ...click(), observation: JSON.stringify({
      result: { effect: 'confirmed' }, post_action_state: { visual_state_id: 'unchanged' }
    }) }
    expect(getComputerUseRetryBlocker([...history, confirmed], CLICK, JSON.stringify(INPUT))).toBeNull()
  })
})

describe('computer-use convergence hints', () => {
  it('recognizes a repeated sequence across changing frames without blocking the next action', () => {
    const actions = [INPUT, { key: 'escape' }, { ...INPUT, y: 100 }, { key: 'delete' }]
    const history = [...actions, ...actions].map((input, index) => ({
      ...click(String(index)),
      function: 'key' in input ? 'computer_use.cua.press_key' : CLICK,
      requestedToolInput: JSON.stringify({ target: TARGET, ...input })
    }))

    expect(buildComputerUseConvergenceHint(history.slice(0, -1))).not.toContain('sequence')
    expect(buildComputerUseConvergenceHint(history)).toContain('click → press_key → click → press_key')
    expect(getComputerUseRetryBlocker(history, CLICK, JSON.stringify(INPUT))).toBeNull()
  })

  it('restores configured reasoning on a cycle even within the first warned result', () => {
    const cycle = batch('space', TARGET, 2)

    expect(getComputerUseConvergence([cycle])?.desktopConvergence?.restoreReasoning).toBe(true)
  })

  it('reports costs only for recent desktop calls after a switch when progress stalls', () => {
    const calls = ['a', 'b', 'c'].map((id) => ({ ...click(id), durationMs: 400, modelFileCount: 1 }))
    const other = { ...click('other'), function: 'test.lookup.read', durationMs: 900 }
    expect(getComputerUseConvergence([other, calls[0]!])).toBeNull()
    const warning = getComputerUseConvergence([other, ...calls])
    expect(warning?.hint).toContain('3 calls, 1200 ms of tool time, 0 failures, 3 attachments')
    expect(getComputerUseConvergence([...calls, other])).toBeNull()
  })

  it('escalates consecutive warnings and clears the streak with confirmed progress', () => {
    const history = [click('a'), click('b'), click('c')]
    const warning = getComputerUseConvergence(history)

    expect(warning?.desktopConvergence?.restoreReasoning).toBe(false)
    history.at(-1)!.desktopConvergence = warning!.desktopConvergence!
    history.push(click('d'))
    const continued = getComputerUseConvergence(history)

    expect(continued?.desktopConvergence?.restoreReasoning).toBe(true)
    expect(continued?.hint).not.toContain('sequence')
    history.push({ ...click(), observation: JSON.stringify({ result: { effect: 'confirmed' } }) })
    expect(getComputerUseConvergence(history)).toBeNull()
    expect(getComputerUseConvergence([...history, click('e')])).toBeNull()
  })

  it('keeps actions on different targets and different keys out of a cycle', () => {
    const other = batch('space', { ...TARGET, display_id: 'secondary' })

    expect(buildComputerUseConvergenceHint([batch(), batch('enter')])).not.toContain('sequence')
    expect(buildComputerUseConvergenceHint([batch(), other, batch()])).not.toContain('sequence')
  })

  it('does not classify a long successful inspection as ineffective', () => {
    const executions = Array.from({ length: 8 }, (_, index) => ({
      function: 'computer_use.cua.scroll',
      status: 'success',
      observation: `Captured viewport ${index + 1}.`,
      requestedToolInput: JSON.stringify({
        pid: 42,
        window_id: 7,
        direction: 'down',
        by: 'page',
        amount: 1
      })
    }))

    expect(buildComputerUseConvergenceHint(executions)).toBeNull()
  })

  it('detects recent scroll oscillation', () => {
    const executions = ['down', 'up', 'down'].map((direction) => ({
      function: 'computer_use.cua.scroll',
      status: 'success',
      observation: 'Captured viewport.',
      requestedToolInput: JSON.stringify({
        pid: 42,
        window_id: 7,
        direction
      })
    }))

    expect(buildComputerUseConvergenceHint(executions)).toContain(
      'scrolled back and forth repeatedly'
    )
  })

  it('distinguishes new named controls from uncertain clicks, reused frames and navigation cycles', () => {
    function advance(label: string, next: string, snapshot: string, changes = {}, buttons = false): ExecutionRecord {
      const window = { pid: 77, window_id: 13 }
      const step = { action: 'click', parameters: { name: label } }
      return {
        function: buttons ? 'computer_use.cua.press_buttons' : 'computer_use.cua.act', status: 'success',
        requestedToolInput: JSON.stringify(buttons ? { ...window, buttons: [label] } : {
          target: { kind: 'window', ...window }, steps: [step]
        }),
        observation: JSON.stringify({ status: 'success', data: { output: { result: {
          success: true, steps: [{ action: 'click', success: true, result: { effect: 'unverifiable' } }],
          post_action_state: {
            ...window, snapshot_id: snapshot, tree_markdown: 'AXButton ' + JSON.stringify(next),
            returned_element_count: 3, element_count: 3, total_element_count: 3,
            truncated: false, elements_complete: false, ...changes
          }
        } } } })
      }
    }
    const first = advance('Start', 'Edit', 'one')
    const second = advance('Edit', 'Preview', 'two', {}, true)
    const third = advance('Preview', 'Finish', 'three')
    expect(getComputerUseConvergence([first, second, third])).toBeNull()
    expect(getComputerUseConvergence([first, second, third, advance('Finish', 'Done', 'four')])).toBeNull()
    for (const last of [
      advance('Preview', 'Start', 'three'), advance('Preview', 'Preview', 'three'),
      advance('Preview', 'Finish', 'one'), advance('Other', 'Finish', 'three'),
      ...[{ truncated: true }, { degraded: true }, { window_id: 19 }, { tree_diff: 'new' },
        { omitted_element_count: 1 }, { total_element_count: 5 }, { snapshot_id: '' }]
        .map((change) => advance('Preview', 'Finish', 'three', change))
    ]) {
      expect(buildComputerUseConvergenceHint([first, second, last])).toContain('several recent inputs')
    }
    expect(buildComputerUseConvergenceHint([first, second, first, second])).toContain('same unverified sequence')
  })

  it('requests verification after several uncertain inputs on the same target', () => {
    const executions = [
      [560, 160],
      [563, 163],
      [568, 167]
    ].map(([x, y]) => ({
      function: 'computer_use.cua.click',
      status: 'success',
      observation: JSON.stringify({ result: { effect: 'unverifiable' } }),
      requestedToolInput: JSON.stringify({
        pid: 42,
        window_id: 7,
        x,
        y
      })
    }))

    expect(buildComputerUseConvergenceHint(executions)).toContain(
      'several recent inputs lack driver verification'
    )
  })

  it('detects uncertain actions that leave the same visual state', () => {
    const executions = [120, 360].map((y) => ({
      function: 'computer_use.cua.click',
      status: 'success' as const,
      observation: JSON.stringify({
        data: {
          output: {
            result: { effect: 'unverifiable' },
            post_action_state: { visual_state_id: 'same-screen' }
          }
        }
      }),
      requestedToolInput: JSON.stringify({
        target: { kind: 'desktop', display_id: 'primary' },
        x: 500,
        y
      })
    }))

    expect(buildComputerUseConvergenceHint(executions)).toContain(
      'multiple uncertain actions produced the same visual state'
    )
    expect(buildComputerUseConvergenceHint(executions)).toContain(
      'not routine internal recovery'
    )
  })

  it('remembers unavailable background delivery for the target', () => {
    const executions = [
      {
        function: 'computer_use.cua.click',
        status: 'error',
        observation: JSON.stringify({
          data: { output: { code: 'background_unavailable' } }
        }),
        requestedToolInput: JSON.stringify({
          pid: 42,
          window_id: 7,
          x: 100,
          y: 100
        })
      }
    ]

    expect(buildComputerUseConvergenceHint(executions)).toContain(
      'background delivery is unavailable for this target'
    )
  })

  it('stops retrying accessibility when only the app frame is exposed', () => {
    const executions = Array.from({ length: 2 }, () => ({
      function: 'computer_use.cua.get_window_state',
      status: 'success',
      observation: JSON.stringify({
        data: {
          output: {
            result: {
              total_element_count: 1,
              elements: [{ role: 'frame', label: 'Feishu' }]
            }
          }
        }
      }),
      requestedToolInput: JSON.stringify({ pid: 42, window_id: 7 })
    }))

    expect(buildComputerUseConvergenceHint(executions)).toContain(
      'accessibility snapshots exposed only the outer application frame'
    )
  })

})
