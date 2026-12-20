import { createHash } from 'node:crypto'
import { posix } from 'node:path'

import type { AgentToolTranscriptMessage, OpenAIToolCall } from '@/core/llm-manager/types'
import {
  COMPUTER_USE_BUTTONS_NAME, COMPUTER_USE_FOCUSED_SEQUENCE_NAME, COMPUTER_USE_SAVE_PANEL_NAME,
  LIVE_INPUT_NOT_SENT, REFUSED_CONTROL_CODES, expandKeyboardStep
} from '@@/tools/computer_use/cua/src/nodejs/lib/action-contract'

import { findCompletedToolExchanges } from './agent-context-budget'
import { asRecord, formatFilePath, parseToolCallArguments } from './agent-utils'
import { CUA_TOOL_PREFIX, mentionsName } from './desktop-tools'

/** Read the current frame from either the SDK envelope or the direct tool output. */
export function desktopState(result: Record<string, unknown>): Record<string, unknown> | null {
  const data = asRecord(result['data'])
  const output = asRecord(data?.['output'])
  const runtimeOutput = asRecord(output?.['result'])
  // SDK results wrap the runtime output. Use post-action state ahead of any
  // intermediate evidence, including for results already stored in a session.
  return asRecord(
    runtimeOutput?.['post_action_state'] ?? output?.['post_action_state'] ??
    runtimeOutput?.['result'] ?? runtimeOutput
  )
}

export interface WindowEvidence {
  pid: number
  windowId: number
  state: Record<string, unknown>
  result: Record<string, unknown>
}

/** A warning must keep prior evidence visible to the next decision. */
export function nativeWindow(message?: AgentToolTranscriptMessage, pending?: OpenAIToolCall): WindowEvidence | undefined {
  const window = readWindowEvidence(message, pending)
  return window?.result['computer_use_convergence'] ? undefined : window
}

/** A failed batch can supply a new observation, never proof that the action succeeded. */
export function readWindowEvidence(message?: AgentToolTranscriptMessage, pending?: OpenAIToolCall): WindowEvidence | undefined {
  if (message?.role !== 'tool' || !message.toolName.startsWith(CUA_TOOL_PREFIX)) return

  try {
    const result = asRecord(JSON.parse(message.content))
    if (!result || result['execution'] || result['observation_compacted']) return
    const output = asRecord(asRecord(result['data'])?.['output'])
    const runtime = asRecord(output?.['result'])
    const state = desktopState(result)
    if (result['status'] !== 'success' || result['observed_tool_failure'] || runtime?.['success'] === false) {
      // Only the live owner can recover on the original exact window. Leave
      // error status, completed steps and warnings intact in the transcript.
      if (!pending || pending.function.name !== CUA_TOOL_PREFIX + COMPUTER_USE_FOCUSED_SEQUENCE_NAME ||
          message.toolName !== pending.function.name || message.toolCallId !== pending.id || !runtime || !Array.isArray(runtime['steps']) ||
          !runtime['post_action_state'] || !state) return
      const target = asRecord(parseToolCallArguments(pending.function.arguments)?.['target'])
      if (target?.['kind'] !== 'window' || target['pid'] !== state['pid'] || target['window_id'] !== state['window_id']) return
      if (runtime['error_code'] === LIVE_INPUT_NOT_SENT) {
        // Keep focus only for a verified zero-input receipt and its own new image.
        const capture = asRecord(state['capture_target'])
        if (!target['live_view'] || runtime['attempted_action_count'] !== 0 ||
            runtime['completed_action_count'] !== 0 || runtime['missing_receipt'] !== false ||
            capture?.['kind'] !== 'window' || capture['pid'] !== state['pid'] ||
            capture['window_id'] !== state['window_id'] || capture['live_view'] === target['live_view'] ||
            !state['visual_state_id'] || state['screenshot_frame_valid'] !== true ||
            !message.files?.some((file) => file.mediaType.startsWith('image/') && file.dataBase64 && !file.inspectionPending)) {
          return
        }
      } else if (REFUSED_CONTROL_CODES.has(String(runtime['error_code']))) {
        const step = asRecord(runtime['steps'][0])
        const outcome = asRecord(step?.['result'])
        const capture = asRecord(state['capture_target'])
        if (runtime['completed_action_count'] !== 0 || runtime['steps'].length !== 1 ||
            step?.['action'] !== 'click' || step['success'] !== false ||
            (outcome?.['effect'] !== 'refused' && outcome?.['status'] !== 'refused') ||
            capture?.['kind'] !== 'window' || capture['pid'] !== target['pid'] ||
            capture['window_id'] !== target['window_id'] || !state['snapshot_id'] || !hasFullElementCount(state)) {
          return
        }
      } else if (!['sequence_precondition_failed', 'native_batch_failed'].includes(String(runtime['error_code'])) ||
          state['truncated'] !== false || !state['snapshot_id']) {
        return
      }
    }
    const pid = state?.['pid']
    const windowId = state?.['window_id']
    if (state && state['success'] !== false && !state['degraded'] && !state['refusal'] && !state['recovery'] &&
        state['screenshot_frame_valid'] !== false && typeof pid === 'number' && pid > 0 &&
        Number.isSafeInteger(pid) && typeof windowId === 'number' && windowId > 0 &&
        Number.isSafeInteger(windowId) && (state['snapshot_id'] || state['visual_state_id'])) {
      return { pid, windowId, state, result }
    }
  } catch {
    // Keep earlier evidence if the window cannot be identified.
  }
  return undefined
}

/** Checks the current observation for controls or text the model can use. */
export function hasUsableAccessibilityTree(result: Record<string, unknown>): boolean {
  const state = desktopState(result)
  if (!state || state['success'] === false) {
    return false
  }

  const elements = state['elements']
  const tree = state['tree_markdown']
  const elementCount = state['returned_element_count'] ?? state['element_count']

  return (Array.isArray(elements) && elements.some((element) =>
    typeof asRecord(element)?.['role'] === 'string'
  )) ||
    (typeof tree === 'string' && tree.trim().length > 0 &&
      typeof elementCount === 'number' && elementCount > 0)
}

/** Some drivers mark the tree partial even when every control was returned. */
export function hasFullElementCount(state: Record<string, unknown>): boolean {
  const returned = state['returned_element_count']
  return state['truncated'] === false && !state['tree_diff'] &&
    typeof returned === 'number' && Number.isSafeInteger(returned) && returned > 0 &&
    returned === state['element_count'] && returned === state['total_element_count'] && !state['omitted_element_count']
}

/** Partial views are useful for navigation, but cannot supersede an earlier view. */
export function isCompleteWindow({ state }: WindowEvidence): boolean {
  return !state['truncated'] && !state['tree_diff'] && state['elements_complete'] !== false &&
    !(Number(state['returned_element_count']) < Number(state['element_count']))
}

/**
 * End a simple native request only when the model requested a short receipt
 * and the device read back the complete selection or dialog edits.
 */
export function verifiedActionAnswer(transcript: AgentToolTranscriptMessage[]): string | null {
  const owner = transcript.findLastIndex((message) => message.role === 'user' && !message.runtimeContext)
  const request = transcript[owner]?.content
  if (!request) return null
  // Exclude discovery, earlier edits, incomplete exchanges and other obligations.
  const turn = transcript.slice(owner + 1).filter((message) => message.role !== 'user' || !message.runtimeContext)
  if (turn.length !== 4) return null
  const [observe, act] = findCompletedToolExchanges(turn)
  const read = observe?.assistantMessage.toolCalls[0]
  const call = act?.assistantMessage.toolCalls[0]
  const last = act?.toolMessages[0]
  if (!observe || !act || !read || !call || !last || turn.at(-1) !== last ||
      observe.assistantMessage.toolCalls.length !== 1 || observe.toolMessages.length !== 1 ||
      act.assistantMessage.toolCalls.length !== 1 || act.toolMessages.length !== 1 ||
      ![CUA_TOOL_PREFIX + 'observe', CUA_TOOL_PREFIX + 'get_window_state'].includes(read.function.name) ||
      read.function.name !== observe.toolMessages[0]?.toolName || last.toolName !== call.function.name ||
      call.function.name !== CUA_TOOL_PREFIX + COMPUTER_USE_FOCUSED_SEQUENCE_NAME) return null

  const args = parseToolCallArguments(call.function.arguments)
  const target = asRecord(args?.['target'])
  const before = nativeWindow(observe.toolMessages[0])
  const after = nativeWindow(last)
  if (args?.['finish_if_verified'] !== true || args['focus'] || args['buttons'] || args['open_path'] ||
      args['file_panel'] || !before || !after ||
      target?.['kind'] !== 'window' || target['pid'] !== before.pid || target['window_id'] !== before.windowId ||
      before.pid !== after.pid || before.state['snapshot_id'] === after.state['snapshot_id'] ||
      [before, after].some(({ state }) => !state['snapshot_id'] || state['truncated'] || state['tree_diff'])) return null

  const result = asRecord(asRecord(asRecord(after.result['data'])?.['output'])?.['result'])
  const steps = result?.['steps']
  if (result?.['success'] !== true || result['verified'] !== true || result['error_code'] ||
      !result['post_action_state'] || !Array.isArray(steps) || !steps.length ||
      result['planned_action_count'] !== steps.length || steps.some((step) => asRecord(step)?.['success'] !== true) ||
      result['completed_action_count'] !== steps.filter((step) => !step.skipped).length) return null

  const supplied = (value: unknown): value is string =>
    typeof value === 'string' && Boolean(value.trim()) && mentionsName(request, [value])
  const names = args['select']
  if (Array.isArray(names)) {
    const selected = result['selected']
    return !args['steps'] && result['native_batch'] === true && before.windowId === after.windowId &&
      names.length === steps.length && new Set(names).size === names.length &&
      Array.isArray(selected) && selected.length === names.length &&
      names.every((name, i) => supplied(name) && selected[i] === name && steps[i].action === 'click' &&
        (steps[i].skipped || steps[i].name === name))
      ? 'I selected ' + names.join(', ') + '.' : null
  }

  // The dialog verifier covers field edits, never an arbitrary earlier input.
  // Limit navigation to named clicks and require the new dialog to stay open.
  const actions = args['steps']
  const dialog = asRecord(result['capture_target'])
  const title = after.state['window_title']
  if (!Array.isArray(actions) || actions.length !== steps.length || before.windowId === after.windowId ||
      dialog?.['pid'] !== after.pid || dialog['window_id'] !== after.windowId || !supplied(title)) return null
  const fields = new Set<string>()
  for (const [index, input] of actions.entries()) {
    const step = asRecord(input)
    const parameters = asRecord(step?.['parameters'])
    const name = parameters?.['name']
    if (!step || !parameters || !supplied(name) || step['action'] !== steps[index].action) return null
    if (step['action'] === 'click' && !fields.size) {
      if (index > 0 && !supplied(step['wait_for_title'])) return null
      continue
    }
    const resolved = asRecord(steps[index].resolved_target)
    if (!index || step['action'] !== 'set_value' || step['wait_for_window'] !== title ||
        parameters['role'] !== 'AXTextField' || !supplied(parameters['value']) || fields.has(name) ||
        resolved?.['pid'] !== after.pid || resolved['window_id'] !== after.windowId) return null
    fields.add(name)
  }
  return fields.size ? 'I filled ' + [...fields].join(', ') + ' and left ' + title + ' open.' : null
}

/**
 * Accept a direct reply only when the device independently verifies the
 * requested result. Any missing or inconsistent evidence needs another turn.
 */
export function verifiedButtonAnswer(transcript: AgentToolTranscriptMessage[]): string | null {
  const last = transcript.at(-1)
  if (last?.role !== 'tool' || last.toolName !== CUA_TOOL_PREFIX + COMPUTER_USE_BUTTONS_NAME) return null
  const current = readWindowEvidence(last)
  const exchanges = findCompletedToolExchanges(transcript)
  const press = exchanges.at(-1)
  const previousExchange = exchanges.at(-2)
  if (!current || !press || !previousExchange || press.toolMessages[0] !== last) return null
  const read = (exchange: typeof press, name: string): Record<string, unknown> | null => {
    const calls = exchange.assistantMessage.toolCalls
    const call = calls[0]
    return calls.length === 1 && call?.function.name === CUA_TOOL_PREFIX + name
      ? parseToolCallArguments(call.function.arguments) : null
  }
  const confirm = read(press, COMPUTER_USE_BUTTONS_NAME)
  if (!confirm || !Array.isArray(confirm['buttons']) || confirm['pid'] !== current.pid) return null
  const expectedNumber = confirm['finish_if_number']
  if (expectedNumber !== undefined) {
    // Individual clicks may lack driver confirmation. A fresh display matching
    // a value specified before the batch independently confirms the result.
    const previous = nativeWindow(previousExchange.toolMessages[0])
    const result = asRecord(asRecord(asRecord(current.result['data'])?.['output'])?.['result'])
    if (typeof expectedNumber !== 'number' || !Number.isFinite(expectedNumber) || confirm['finish_if_saved'] || !previous ||
        previousExchange.toolMessages.length !== 1 || previous.pid !== current.pid || previous.windowId !== current.windowId ||
        confirm['window_id'] !== current.windowId || !previous.state['snapshot_id'] || !current.state['snapshot_id'] ||
        previous.state['snapshot_id'] === current.state['snapshot_id'] || current.state['truncated'] ||
        previous.state['truncated'] || current.state['tree_diff'] || previous.state['tree_diff'] ||
        !confirm['buttons'].length || result?.['completed_action_count'] !== confirm['buttons'].length) return null
    const before = asRecord(previous.state['numeric_display'])
    const after = asRecord(current.state['numeric_display'])
    return typeof before?.['label'] === 'string' && before['label'] && before['label'] === after?.['label'] &&
      Number.isFinite(before['value']) && after['value'] === expectedNumber && before['value'] !== after['value']
      ? String(after['value']) : null
  }

  // A Save must return from the prepared sheet to the original editor.
  const path = current.state['document_path']
  const edit = exchanges.at(-3)
  if (current.result['computer_use_convergence'] || !edit || typeof path !== 'string' || !posix.isAbsolute(path) || path.includes('[/FILE_PATH]')) return null
  const action = read(edit, COMPUTER_USE_FOCUSED_SEQUENCE_NAME)
  const prepare = read(previousExchange, COMPUTER_USE_SAVE_PANEL_NAME)
  const target = asRecord(action?.['target'])
  const inputs = action?.['steps']
  const steps = Array.isArray(inputs) ? inputs.map(expandKeyboardStep) : null
  const directory = prepare?.['directory']
  const filename = prepare?.['filename']
  if (confirm['finish_if_saved'] !== true || confirm['buttons'].length !== 1 ||
      !prepare || prepare['pid'] !== current.pid ||
      confirm['window_id'] !== prepare['window_id'] || confirm['window_id'] === current.windowId ||
      target?.['pid'] !== current.pid ||
      target['window_id'] !== current.windowId || !steps || steps.length !== 2 ||
      steps[0]?.['action'] !== 'type_text' || steps[1]?.['action'] !== 'hotkey' ||
      typeof directory !== 'string' || typeof filename !== 'string') return null

  // Both preceding operations must have observed the sheet that was confirmed.
  for (const exchange of [edit, previousExchange]) {
    const sheet = nativeWindow(exchange.toolMessages[0])
    if (!sheet || sheet.pid !== current.pid || sheet.windowId !== confirm['window_id']) return null
  }
  const text = asRecord(steps[0]?.['parameters'])?.['text']
  if (typeof text !== 'string' || !text || createHash('sha256').update(text).digest('hex') !== current.state['document_text_sha256']) return null
  const actual = directory.startsWith('~/') ? current.state['document_home_path'] : path
  const owner = transcript.findLast((message) => message.role === 'user' && !message.runtimeContext)
  if (typeof actual !== 'string' || typeof owner?.content !== 'string' ||
      (actual !== path && (!actual.startsWith('~/') || !path.normalize().endsWith(actual.normalize().slice(1)))) ||
      !owner.content.includes(text) || !owner.content.normalize().includes(posix.basename(directory).normalize())) return null
  // The editor may supply its default extension when the owner named only
  // the stem. Require the complete name or a standalone stem, never a prefix.
  const request = owner.content.normalize()
  const supplied = posix.parse(filename.normalize())
  if (!mentionsName(request, [supplied.base, supplied.name])) return null
  const expected = posix.join(directory, filename).normalize()
  const extension = posix.extname(filename) ? '' : posix.extname(actual)
  if (actual.normalize() !== expected + extension.normalize()) return null
  return formatFilePath(path)
}
