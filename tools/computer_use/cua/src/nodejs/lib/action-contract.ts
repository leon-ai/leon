import { isAbsolute } from 'node:path'

import { asRecord, hasText } from './utils'

/**
 * Use the same native shortcut for direct input, text replacement and batches.
 */
export function shortcutParameters(parameters: Record<string, unknown>): Record<string, unknown> {
  const { keys, ...target } = parameters
  if (!Array.isArray(keys) || keys.length < 2 || !keys.every(hasText)) {
    throw new Error('A shortcut requires modifiers followed by one key.')
  }
  return { ...target, key: keys.at(-1), modifiers: keys.slice(0, -1) }
}

/**
 * Extension consent is separate from a worker's permission to read windows.
 */
export enum WindowAccessDecision {
  Approved = 'approved',
  Declined = 'declined',
  Dismissed = 'dismissed'
}

export const MACOS_FOLDER_SHORTCUT = ['cmd', 'shift', 'g']
const COMPUTER_USE_SEQUENCE_TARGET_FIELDS = [
  'target', 'pid', 'window_id', 'display_id', 'scope'
]

export const COMPUTER_USE_FOCUSED_SEQUENCE_NAME = 'act'
export const LIVE_INPUT_NOT_SENT = 'live_input_not_sent'
export const TEXT_FOCUS_UNVERIFIED = 'text_focus_unverified'
export const REFUSED_CONTROL_CODES = new Set(['element_disabled', 'stale_element_token'])
export const COMPUTER_USE_BUTTONS_NAME = 'press_buttons'
export const COMPUTER_USE_SAVE_PANEL_NAME = 'prepare_save'
export const COMPUTER_USE_WINDOW_BATCHES = [COMPUTER_USE_BUTTONS_NAME, COMPUTER_USE_SAVE_PANEL_NAME]
export const COMPUTER_USE_DRAG_ELEMENTS_NAME = 'drag_elements'
export const COMPUTER_USE_OPEN_APP_NAME = 'open_app'

/**
 * Cua input names shared by its evidence capture and the agent repetition guard.
 */
export const COMPUTER_USE_CAPTURE_ACTIONS = new Set([
  'copy_text',
  'hover',
  'invoke_menu',
  'click',
  'drag',
  COMPUTER_USE_DRAG_ELEMENTS_NAME,
  'scroll',
  'type_text',
  'set_value',
  'press_key',
  'hotkey'
])

/**
 * Dispatch success alone does not establish the intended interface effect.
 */
export function isComputerUseEffectUncertain(effect: unknown): boolean {
  return effect === 'unverifiable' || effect === 'suspected_noop'
}

/**
 * Expands an explicit batch target identically for execution and retry checking.
 * A step selecting another target must provide its complete target itself.
 */
export function resolveComputerUseSequenceParameters(
  parameters: Record<string, unknown>,
  target: unknown
): Record<string, unknown> {
  if (target == null || COMPUTER_USE_SEQUENCE_TARGET_FIELDS.some(
    (key) => parameters[key] != null
  )) {
    return parameters
  }

  return { ...parameters, target }
}

/**
 * Let the native file panel resolve the signed-in user's home on its own device.
 */
export function isFilePanelPath(value: unknown): value is string {
  return hasText(value) && (isAbsolute(value) || value.startsWith('~/')) &&
    !Array.from(value).some((character) => character.charCodeAt(0) < 32)
}

/**
 * Map the small window contracts to the same batches for execution and retry checks.
 */
export function getComputerUseWindowBatch(
  action: string,
  input: Record<string, unknown>
): Record<string, unknown> | null {
  const { pid, window_id, buttons, filename, directory } = input
  const target = { kind: 'window', pid, window_id }
  if (action === COMPUTER_USE_BUTTONS_NAME) return { target, buttons }
  if (action === COMPUTER_USE_SAVE_PANEL_NAME) return { target, file_panel: { filename, directory } }
  return null
}

/**
 * Expand one explicit keyboard input for execution, retry checks and save
 * evidence. Leave mixed or malformed forms intact for batch rejection.
 */
export function expandKeyboardStep(value: unknown): Record<string, unknown> | null {
  const step = asRecord(value)
  if (!step || 'action' in step || 'parameters' in step) {
    return step
  }

  const { wait_for, wait_for_title, expect, ...input } = step
  if (Object.keys(input).length !== 1 || (wait_for !== undefined && !hasText(wait_for)) ||
      (expect !== undefined && !hasText(expect))) {
    return step
  }

  const { key, keys, text } = input
  const action = hasText(key) ? 'press_key'
    : Array.isArray(keys) && keys.length >= 2 && keys.every(hasText) ? 'hotkey'
      : typeof text === 'string' && text.length ? 'type_text' : null
  return action ? { action, parameters: input, wait_for, wait_for_title, expect } : step
}

/**
 * Normalize compact inputs for both execution and retry checks.
 */
export function expandComputerUseSequenceSteps(
  steps: unknown,
  focus?: Record<string, unknown> | null,
  buttons?: unknown,
  filePanel?: unknown,
  openPath?: unknown,
  select?: unknown,
  points?: unknown
): unknown[] | null {
  if (!Array.isArray(steps)) {
    return null
  }

  // Keep pointer batches separate from navigation and typing. The same
  // expansion drives local execution and the agent's partial-retry checks.
  if (points != null) {
    if (focus || steps.length || buttons != null || filePanel != null || openPath != null || select != null ||
        !Array.isArray(points) || !points.length ||
        (points.length === 1 && (!Array.isArray(points[0]) || points[0].length !== 4)) ||
        !points.every((point) =>
          Array.isArray(point) && (point.length === 2 || point.length === 4 ||
            (point.length === 3 && point[2] === 2)) &&
          point.every((v) => Number.isSafeInteger(v) && v >= 0))) {
      return null
    }

    return points.map(([x, y, third, fourth]) => fourth === undefined
      ? { action: 'click', parameters: { x, y, ...(third ? { count: third } : {}) } }
      : { action: 'drag', parameters: { from_x: x, from_y: y, to_x: third, to_y: fourth } })
  }

  if (select != null) {
    if (focus || steps.length || filePanel != null || openPath != null || buttons != null ||
        !Array.isArray(select) || !select.length || !select.every(hasText) || new Set(select).size !== select.length) return null
    return select.map((name, index) => ({
      action: 'click', parameters: { name, ...(index ? { modifier: ['cmd'] } : {}) }
    }))
  }

  if (filePanel != null || openPath != null) {
    const panel = asRecord(filePanel)
    const filename = panel?.['filename']
    const path = openPath ?? panel?.['directory']
    if (focus || steps.length || buttons != null || !isFilePanelPath(path)) return null
    if (openPath != null && filePanel != null) return null
    if (openPath == null && (!panel || Object.keys(panel).length !== 2 || !hasText(filename) ||
        filename === '.' || filename === '..' || filename.includes('/') || filename.includes(':') ||
        Array.from(filename).some((character) => character.charCodeAt(0) < 32))) {
      return null
    }

    // Return dismisses only Go to Folder. Open and Save require a new decision.
    return [
      ...(openPath == null ? [{ action: 'type_text', parameters: { text: filename, mode: 'replace' } }] : []),
      { action: 'hotkey', parameters: { keys: MACOS_FOLDER_SHORTCUT } },
      { action: 'type_text', parameters: { text: path, mode: 'replace' }, wait_for_folder_sheet: true },
      { action: 'press_key', parameters: { key: 'return' } }
    ]
  }

  if (buttons != null) {
    if (focus || steps.length || !Array.isArray(buttons) ||
        !buttons.length || !buttons.every((name) => typeof name === 'string' && name.trim())) {
      return null
    }
    return buttons.map((name) => ({ action: 'click', parameters: { name } }))
  }

  if (!focus) {
    return steps
  }

  const { expect, ...parameters } = focus

  return [{ action: 'click', parameters, expect }, ...steps]
}
