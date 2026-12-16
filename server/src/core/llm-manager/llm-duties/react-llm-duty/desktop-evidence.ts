import { createHash } from 'node:crypto'
import { posix } from 'node:path'

import type { AgentToolTranscriptMessage, OpenAIToolCall } from '@/core/llm-manager/types'
import {
  COMPUTER_USE_BUTTONS_NAME, COMPUTER_USE_FOCUSED_SEQUENCE_NAME, COMPUTER_USE_SAVE_PANEL_NAME, expandKeyboardStep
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
          !['sequence_precondition_failed', 'native_batch_failed'].includes(String(runtime['error_code'])) ||
          !runtime['post_action_state'] || !state || state['truncated'] !== false || !state['snapshot_id']) return
      const target = asRecord(parseToolCallArguments(pending.function.arguments)?.['target'])
      if (target?.['kind'] !== 'window' || target['pid'] !== state['pid'] || target['window_id'] !== state['window_id']) return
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

/** Partial views are useful for navigation, but cannot supersede an earlier view. */
export function isCompleteWindow({ state }: WindowEvidence): boolean {
  return !state['truncated'] && !state['tree_diff'] && state['elements_complete'] !== false &&
    !(Number(state['returned_element_count']) < Number(state['element_count']))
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
