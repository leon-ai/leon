import { expandComputerUseSequenceSteps, expandKeyboardStep, resolveComputerUseSequenceParameters } from './action-contract'
import { getVisualTransformKey } from './computer-use-coordinate-mapper'
import {
  COMPUTER_USE_ACTION_SEQUENCE_LIMIT,
  COMPUTER_USE_ACTION_SEQUENCE_PIXEL_CLICK_LIMIT,
  COMPUTER_USE_BUTTON_SEQUENCE_LIMIT,
  COMPUTER_USE_FOCUSED_SEQUENCE_LIMIT,
  COMPUTER_USE_OBSERVATION_SETTLE_MAX_MS,
  COMPUTER_USE_SELECT_ALL_KEYS,
  COMPUTER_USE_SEQUENCE_ACTIONS
} from './constants'
import type { CuaExecutionContext as ToolExecutionContext } from './types'
import { asRecord, hasText, isWindowId } from './utils'

export const DIALOG_OPENING_ACTIONS = new Set(['click', 'hotkey', 'press_key'])
const DIALOG_FIELD_PARAMETERS = new Set(['target', 'name', 'role', 'value', 'automation_id'])
const ACT_STEP_FIELDS = new Set([
  'action', 'parameters', 'wait_for_folder_sheet', 'wait_for_window', 'wait_for_title', 'wait_for', 'expect'
])
const PIXEL_CLICK_PARAMETERS = new Set(['x', 'y', 'count', 'button'])
const ACT_FOCUS_PARAMETERS = new Set([...PIXEL_CLICK_PARAMETERS, 'expect', 'settle_ms'])

/** Semantic targets need a fresh snapshot, even if an earlier token is still available. */
export function hasSequenceSelector(parameters: Record<string, unknown>): boolean {
  return hasText(parameters['name']) || hasText(parameters['automation_id'])
}

/** A rejected native action cannot be retried against the same snapshot. */
export class UnsupportedControlActionError extends Error {}

export interface ObservedControls {
  window: string
  openOnly: Set<string>
  withoutMenu: Set<string>
  disabled: Set<string>
  customActions: boolean
}

export type SequenceStep = Record<string, unknown> & {
  action: string
  parameters: Record<string, unknown>
}

export interface DialogContinuation {
  parent: Record<string, unknown>
  open: SequenceStep
  edits: SequenceStep[]
  title: string
}

/** Validate the entire handoff before any navigation or editing can run. */
export function prepareDialogContinuation(
  parent: Record<string, unknown> | null,
  steps: SequenceStep[],
  focused: boolean
): DialogContinuation | undefined {
  const index = steps.findIndex((step) => step['wait_for_window'] !== undefined)
  if (index < 0) return
  const open = steps[index - 1]
  const edits = steps.slice(index)
  const title = edits[0]?.['wait_for_window']
  // Only the focused contract binds earlier navigation to one window.
  // After navigation the opener must confirm the expected destination.
  if (!parent || parent['kind'] !== 'window' || !open || !hasText(title) ||
      (!focused && steps.length !== 2) || !DIALOG_OPENING_ACTIONS.has(open.action) ||
      (index > 1 && !hasText(open['wait_for_title'])) ||
      open['wait_for'] !== undefined || open['expect'] !== undefined ||
      edits.some((step) => {
        const field = step.parameters
        return step.action !== 'set_value' || step['wait_for_window'] !== title ||
          step['wait_for_title'] !== undefined || step['wait_for'] !== undefined || step['expect'] !== undefined ||
          field['target'] !== parent || !hasText(field['role']) || !hasText(field['name']) ||
          typeof field['value'] !== 'string' || Object.keys(field).some((key) => !DIALOG_FIELD_PARAMETERS.has(key))
      })) {
    throw new Error('Use a single dialog opener (wait_for_title after navigation), then set_value steps with the same wait_for_window, field name and role. No input was sent.')
  }
  const opener = open.parameters
  if (opener['target'] !== parent || opener['x'] != null || opener['y'] != null ||
      (open.action === 'click' && ((!hasSequenceSelector(opener) && !hasText(opener['element_token'])) ||
        (opener['count'] ?? 1) !== 1 || (opener['button'] ?? 'left') !== 'left'))) {
    throw new Error('Open the dialog with one semantic left-click or key action on the observed window. No input was sent.')
  }
  return { parent, open, edits, title }
}

/** Validate and bound the delay for both individual actions and batches. */
export function resolveSettleMs(value: unknown): number {
  const settleMs = value ?? 0
  if (!Number.isInteger(settleMs) || Number(settleMs) < 0) {
    throw new Error('settle_ms must be a nonnegative integer.')
  }

  // Settlement is a bounded observation delay, not a readiness guarantee.
  // An oversized request should not discard otherwise valid input.
  return Math.min(Number(settleMs), COMPUTER_USE_OBSERVATION_SETTLE_MAX_MS)
}

// Only the two complete native identifiers imply a window. Live views,
// desktop targets and step overrides must retain their explicit contracts.
function focusedTarget(value: unknown): Record<string, unknown> | null {
  const target = asRecord(value)
  if (target && Object.keys(target).length === 2 &&
      isWindowId(target['pid']) && isWindowId(target['window_id'])) {
    return { kind: 'window', ...target }
  }

  return target
}

function isBatchTarget(target: Record<string, unknown> | null): boolean {
  if (target?.['kind'] === 'desktop') {
    return hasText(target['display_id']) && target['live_view'] == null &&
      target['pid'] == null && target['window_id'] == null
  }
  return target?.['kind'] === 'window' && target['display_id'] == null &&
    isWindowId(target['pid']) && isWindowId(target['window_id'])
}

/** Check token actions before dispatch, including the first step of a batch. */
export function checkControlAction(parameters: Record<string, unknown>, controls?: ObservedControls): void {
  const token = parameters['element_token']
  if (hasText(token) && controls?.disabled.has(token)) {
    throw new UnsupportedControlActionError('This control was disabled in the last snapshot. Inspect its enabled siblings and listed custom actions or observe again after the prerequisite changes. No input was sent.')
  }
  if (hasText(token) && controls?.withoutMenu.has(token) &&
      (parameters['button'] === 'right' || parameters['action'] === 'show_menu')) {
    throw new UnsupportedControlActionError('This element does not advertise show_menu. For an intended custom action use its exact listed name as parameters.action. To drag, observe this window with live=false and include_screenshot=true, then use drag_elements with fresh tokens. No input was sent.')
  }
}

/**
 * Check the focused input contract before dispatch and again on the device.
 * Only the device has the current window's native control capabilities.
 */
export function expandFocusedSteps(
  parameters: Record<string, unknown>,
  controls?: ObservedControls
): unknown[] {
  const target = focusedTarget(parameters['target'])
  let focus = asRecord(parameters['focus'])
  const steps = parameters['steps'] ?? []
  if (!target || !isBatchTarget(target) || !Array.isArray(steps)) {
    throw new Error('Copy the exact capture_target with window pid and window_id or desktop display_id. Use an array for steps. No input was sent.')
  }
  if (parameters['focus'] != null &&
      (!focus || !Number.isFinite(focus['x']) || !Number.isFinite(focus['y']) ||
        Object.keys(focus).some((key) => !ACT_FOCUS_PARAMETERS.has(key)) ||
        (focus['expect'] !== undefined && !hasText(focus['expect'])))) {
    throw new Error('Use one focus with screenshot x and y, optional button, count, expect or settle_ms. No input was sent.')
  }
  if (parameters['points'] != null) {
    const points = expandComputerUseSequenceSteps(
      steps, focus, parameters['buttons'], parameters['file_panel'], parameters['open_path'],
      parameters['select'], parameters['points']
    )
    if (!points || points.length > COMPUTER_USE_FOCUSED_SEQUENCE_LIMIT ||
        target['kind'] !== 'window' || target['live_view'] != null ||
        parameters['follow_new_window'] || parameters['finish_if_verified'] || parameters['capture_after'] === false) {
      throw new Error('Use points alone with a full window screenshot (observe with live=false and include_screenshot=true). Supply [x,y], [x,y,2] or [x1,y1,x2,y2] for each input. No input was sent.')
    }
    return points
  }

  const expanded = steps.map(expandKeyboardStep)

  // A leading point can be expressed as focus without moving any input.
  // Keep the live handle and require plain text at the resulting focus.
  const [first, ...rest] = expanded
  const point = asRecord(first?.['parameters'])
  const next = rest[0]
  const text = asRecord(next?.['parameters'])
  const plainTyping = rest.length === 1 && next?.['action'] === 'type_text' &&
    text && Object.keys(text).length === 1 && hasText(text['text']) &&
    Object.entries(next).every(([key, value]) => key === 'action' || key === 'parameters' || value === undefined)
  const keysOnly = rest.every((step) => step?.['action'] === 'press_key')
  if (!focus && first?.['action'] === 'click' && Object.keys(first).length === 2 && point &&
      Number.isFinite(point['x']) && Number.isFinite(point['y']) &&
      Object.keys(point).every((key) => PIXEL_CLICK_PARAMETERS.has(key)) &&
      ((target['live_view'] == null && keysOnly) ||
        (Object.keys(point).length === 2 && (!rest.length || plainTyping)))) {
    focus = point
    expanded.shift()
  }

  // A menu changes the input surface. Inspect it before sending another action.
  const button = focus?.['button']
  if (button !== undefined && button !== 'left' && !(button === 'right' &&
      target['live_view'] == null && !expanded.length && focus?.['count'] === undefined &&
      focus?.['expect'] === undefined && parameters['capture_after'] !== false)) {
    throw new Error('Use button="right" alone in focus on a non-live screenshot, without count, expect or steps. Inspect the menu before continuing. No input was sent.')
  }
  const count = focus?.['count']
  if (count !== undefined && (target['live_view'] != null ||
      (count !== 1 && !(count === 2 && expanded.length === 0)))) {
    throw new Error('Use count=2 only for a standalone double-click outside live views. No input was sent.')
  }

  for (const [index, step] of expanded.entries()) {
    const stepParameters = asRecord(step?.['parameters'])
    if (!stepParameters || typeof step?.['action'] !== 'string' ||
        !COMPUTER_USE_SEQUENCE_ACTIONS.has(step['action']) ||
        Object.keys(step).some((key) => !ACT_STEP_FIELDS.has(key))) {
      throw new Error(`Step ${index + 1} requires one key, keys or text field, or {action, parameters}. Put action arguments inside parameters. For repeated labeled clicks use buttons alone. For a focused Save sheet use file_panel alone. No input was sent.`)
    }
    // A default press can report delivery without ever opening the cell.
    // Opening can have different side effects, so never infer that intent.
    const token = stepParameters['element_token']
    if (step['action'] === 'click' && hasText(token) &&
        (stepParameters['action'] ?? 'press') === 'press' && (stepParameters['button'] ?? 'left') === 'left' &&
        (stepParameters['count'] ?? 1) === 1 &&
        controls?.openOnly.has(token)) {
      throw new Error('This control advertises only open. No input was sent. For navigation prefer invoke_menu with wait_for_title. If opening the control is intended, use {action:"click", parameters:{action:"open", element_token}}.')
    }
    if (step['action'] === 'click') {
      checkControlAction(stepParameters, controls)
    }
    if (stepParameters['x'] != null || stepParameters['y'] != null) {
      throw new Error('Put the first click in focus={x,y} and omit it from steps. For typing use steps=[{text:"…"}]. Observe again before another pixel click. No input was sent.')
    }
    if (resolveComputerUseSequenceParameters(stepParameters, target) === stepParameters) {
      throw new Error('Use the shared target on act. Omit target and window or display IDs inside steps. No input was sent.')
    }
  }

  const inputs = expandComputerUseSequenceSteps(
    expanded, focus, parameters['buttons'], parameters['file_panel'], parameters['open_path'], parameters['select']
  )
  if (!inputs) {
    throw new Error('Use select, buttons, open_path or file_panel (absolute or ~/ path) alone, without focus or steps. No input was sent.')
  }
  return inputs
}

/** Normalize the shared action schema before any part of a batch runs. */
export function normalizeActionArguments(action: string, args: Record<string, unknown>): void {
  const click = action === 'click'
  if (!click && action !== 'press_key') return
  const field = click ? 'modifier' : 'modifiers'
  const alias = click ? 'modifiers' : 'modifier'
  if (args[alias] != null) {
    if (args[field] != null && JSON.stringify(args[field]) !== JSON.stringify(args[alias])) {
      throw new Error('Conflicting modifier lists.')
    }
    args[field] = args[alias]
    delete args[alias]
  }
  // The driver only honors count on pixels. Its semantic double_click
  // has no modifier, custom-action or non-left-button equivalent.
  if (click && (hasSequenceSelector(args) || hasText(args['element_token'])) && (args['count'] ?? 1) !== 1 &&
      (args['count'] !== 2 || (args['button'] ?? 'left') !== 'left' ||
        (args['action'] ?? 'press') !== 'press' || (args[field] as unknown[] | undefined)?.length)) {
    throw new Error('Use a single action or an unmodified left double-click for an element.')
  }
}

/** Validate the entire batch before any step can cause a partial edit. */
export function prepareActionSequence(
  input: ToolExecutionContext,
  parameters: Record<string, unknown>,
  focused: boolean,
  controls?: ObservedControls
): { batchTarget: Record<string, unknown> | null, steps: SequenceStep[] } {
  const batchTarget = focused ? focusedTarget(parameters['target']) : asRecord(parameters['target'])
  const observed = batchTarget && controls?.window === getVisualTransformKey(input, batchTarget)
    ? controls : undefined
  const steps = focused ? expandFocusedSteps(parameters, observed) : parameters['steps']
  const pointerBatch = focused && parameters['points'] != null
  const limit = focused && Array.isArray(parameters['buttons'])
    ? COMPUTER_USE_BUTTON_SEQUENCE_LIMIT
    : focused && parameters['select'] == null ? COMPUTER_USE_FOCUSED_SEQUENCE_LIMIT : COMPUTER_USE_ACTION_SEQUENCE_LIMIT
  if (!Array.isArray(steps) || steps.length === 0 || steps.length > limit) {
    throw new Error(
      `A sequence requires between 1 and ${limit} inputs including any focus click. No input was sent.`
    )
  }

  if (!focused && parameters['target'] != null && !isBatchTarget(batchTarget)) {
    throw new Error('A batch target must identify an exact observed window or desktop display.')
  }

  // Reject unsupported actions before setup or input. Their position in a
  // sequence must not cause an avoidable partial edit.
  const normalizedSteps: SequenceStep[] = []
  let refreshed = false
  for (const [index, value] of steps.entries()) {
    const step = asRecord(value)
    const rawParameters = asRecord(step?.['parameters'])
    const stepParameters = rawParameters
      ? resolveComputerUseSequenceParameters({ ...rawParameters }, batchTarget)
      : null
    if (typeof step?.['action'] !== 'string' ||
        !(pointerBatch && step['action'] === 'drag') && !COMPUTER_USE_SEQUENCE_ACTIONS.has(step['action']) ||
        !stepParameters) {
      throw new Error(`Step ${index + 1} must use a supported mechanical action with parameters.`)
    }

    try {
      normalizeActionArguments(step['action'], stepParameters)
      resolveSettleMs(stepParameters['settle_ms'])
      if (stepParameters['automation_id'] != null && !hasText(stepParameters['automation_id'])) {
        throw new Error('Use a nonempty observed automation_id.')
      }
      // The mixed step schema accepts arguments from several actions.
      // Reject incomplete keyboard input before the first step can run.
      const keys = stepParameters['keys']
      if ((step['action'] === 'press_key' && (!hasText(stepParameters['key']) || stepParameters['count'] != null)) ||
          (step['action'] === 'hotkey' && (!Array.isArray(keys) || keys.length < 2 || !keys.every(hasText))) ||
          (step['action'] === 'type_text' && typeof stepParameters['text'] !== 'string')) {
        throw new Error('Use one key per press_key, modifiers and a key for hotkey, or text for type_text.')
      }
      const named = hasSequenceSelector(stepParameters)
      const row = stepParameters['row']
      if (row != null && (!focused || !hasText(batchTarget?.['live_view']) ||
          !Number.isSafeInteger(row) || Number(row) < 0 || named || stepParameters['element_token'] != null)) {
        throw new Error('A row requires its live view and cannot be combined with other selectors.')
      }
      const title = step['wait_for_title']
      if (title !== undefined && (!focused || !hasText(title) || batchTarget?.['kind'] !== 'window')) {
        throw new Error('wait_for_title requires act with an exact window and a nonempty title.')
      }
      const readsState = named || hasText(step['wait_for']) || title !== undefined
      const target = asRecord(stepParameters['target'])
      const pid = target?.['pid'] ?? stepParameters['pid']
      const windowId = target?.['window_id'] ?? stepParameters['window_id']
      // An override cannot borrow missing identifiers from the shared target.
      // Validate all overrides before an earlier step can edit another window.
      if (batchTarget) {
        const desktop = target?.['kind'] === 'desktop' || stepParameters['scope'] === 'desktop'
        const complete = desktop
          ? hasText(target?.['display_id'] ?? stepParameters['display_id'])
          : Number.isSafeInteger(pid) && Number(pid) > 0 &&
            Number.isSafeInteger(windowId) && Number(windowId) > 0 &&
            (!target || target['kind'] === 'window')
        if (!complete) {
          throw new Error('A batch step override must identify its complete window or desktop target.')
        }
      }
      if (stepParameters['role'] != null && !named) {
        throw new Error('A named lookup role requires an exact name.')
      }
      if ((readsState || hasText(step['expect']) || step['action'] === 'set_value') &&
          (!Number.isSafeInteger(pid) || Number(pid) <= 0 ||
            !Number.isSafeInteger(windowId) || Number(windowId) <= 0 ||
            (target && target['kind'] !== 'window'))) {
        throw new Error('Named targets, checks and set_value require an explicit window pid/window_id.')
      }
      if ((named || readsState || refreshed) &&
          (stepParameters['element_token'] != null || stepParameters['x'] != null || stepParameters['y'] != null)) {
        throw new Error('A fresh named lookup or check invalidates earlier tokens and pixels. Use exact names or focused keyboard input after it.')
      }
      if (step['action'] === 'set_value' &&
          (typeof stepParameters['value'] !== 'string' || (!named && row == null && !hasText(stepParameters['element_token'])))) {
        throw new Error('set_value requires value and a current element_token or exact name.')
      }
      refreshed ||= readsState || hasText(step['expect'])
      normalizedSteps.push({ ...step, action: step['action'], parameters: { ...stepParameters } })
    } catch (error) {
      throw new Error(`Step ${index + 1}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // Reuse one established field through select-all and typing. Repeated
  // coordinates for that same field must not click again and clear selection.
  let focusedField: Record<string, unknown> | undefined
  for (const { action, parameters } of normalizedSteps) {
    const hasPixels = typeof parameters['x'] === 'number' && typeof parameters['y'] === 'number'
    const sameWindow = focusedField &&
      getVisualTransformKey(input, parameters) === getVisualTransformKey(input, focusedField) &&
      asRecord(parameters['target'])?.['display_id'] === asRecord(focusedField['target'])?.['display_id']
    const sameField = sameWindow && focusedField && parameters['x'] === focusedField['x'] &&
      parameters['y'] === focusedField['y'] &&
      parameters['element_token'] == null
    if (action === 'type_text' && hasPixels && sameField) {
      delete parameters['x']
      delete parameters['y']
    } else if (action === 'click' && hasPixels) {
      focusedField = parameters
    } else if (!(action === 'hotkey' && sameWindow &&
        (!hasPixels || sameField) &&
        JSON.stringify(parameters['keys']) === JSON.stringify(COMPUTER_USE_SELECT_ALL_KEYS))) {
      // Tab, Enter, scrolling or another target can change focus or layout.
      focusedField = undefined
    }
  }
  const pixelClickCount = normalizedSteps.filter(({ action, parameters }) =>
    (action === 'click' || action === 'type_text') &&
    typeof parameters['x'] === 'number' && typeof parameters['y'] === 'number'
  ).length
  if (!pointerBatch && pixelClickCount > COMPUTER_USE_ACTION_SEQUENCE_PIXEL_CLICK_LIMIT) {
    throw new Error(
      'perform_actions accepts at most one pixel-targeted click, including type_text with x/y. No input was sent. For another observed control use a current element_token or exact name; observe again for another pixel target. For one field, batch click, select-all and type_text without repeating coordinates.'
    )
  }
  return { batchTarget, steps: normalizedSteps }
}
