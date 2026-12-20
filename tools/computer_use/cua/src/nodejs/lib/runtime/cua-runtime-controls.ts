import { setTimeout as delay } from 'node:timers/promises'

import {
  ComputerUseTextInputMethod,
  ComputerUseTextInputMode,
  type CuaExecutionContext as ToolExecutionContext,
  type ComputerUseDriver,
  type CuaToolResult,
  type ManagedComputerUseRuntime,
  type SheetFocus
} from '../types'
import { FOLDER_SHEET_ID, FOLDER_FIELD_ID } from '../cua/macos/automation/save-panel'
import type { GnomeClick } from '../cua/linux/gnome/controls'
import type { PopoverPicker } from '../cua/macos/automation/popover-time'
import { hasSequenceSelector } from '../computer-use-action-sequence'
import { supportsSelection } from '../native-batch'
import {
  COMPUTER_USE_DIALOG_POLL_INTERVAL_MS,
  COMPUTER_USE_WINDOW_CHANGE_TIMEOUT_MS,
  COMPUTER_USE_OBSERVATION_SETTLE_MAX_MS,
  COMPUTER_USE_SELECT_ALL_KEYS,
  CUA_BACKGROUND_DELIVERY_MODE,
  CUA_FOREGROUND_DELIVERY_MODE,
  CUA_POST_ACTION_WAIT_PARAMETER,
  CUA_SKIP_POST_ACTION_WAIT
} from '../constants'
import { getVisualTransformKey } from '../computer-use-coordinate-mapper'
import {
  asRecord,
  getFrontWindow,
  isVisibleWindow,
  hasCuaError,
  hasText,
  isWindowId,
  parseJsonRecord
} from '../utils'
import type { ActionObservationOptions, RuntimeContext } from './cua-runtime-context'
import { type PopoverTokens, getPopoverTokens } from './cua-runtime-observation-state'
import { readWindowInventory, applyObservationDefaults, callAction } from './cua-runtime-driver'

interface SequenceTextCheck {
  verification: Record<string, unknown>
  elements?: unknown[]
}

// GTK exposes click directly. Chromium exposes clickAncestor for a label
// whose containing control owns the default AT-SPI click.
const ATSPI_CLICK_ACTIONS = new Set(['click', 'clickancestor'])

function sameFrame(frame: Record<string, unknown> | SheetFocus | null, focus: SheetFocus): boolean {
  return frame?.['x'] === focus.x && frame['y'] === focus.y &&
    frame['w'] === focus.w && frame['h'] === focus.h
}

/**
 * Resolves one exact semantic target without reusing a previous snapshot token.
 */
export async function resolveSequenceTarget(
  context: RuntimeContext,
  input: ToolExecutionContext,
  action: string,
  parameters: Record<string, unknown>,
  elements?: unknown[],
  waitForName = false
): Promise<{ parameters: Record<string, unknown>, role: unknown, gnomeClick?: GnomeClick }> {
  // Only an immediately preceding same-window check can supply a snapshot.
  // Any intervening input invalidates its element tokens.
  // A filtered search can drop the selectable parent of a matching label.
  const includeRows = process.platform === 'darwin' && action === 'click' &&
    (parameters['action'] ?? 'press') === 'press' && (parameters['button'] ?? 'left') === 'left'
  const deadline = performance.now() + COMPUTER_USE_WINDOW_CHANGE_TIMEOUT_MS
  let current = elements ?? await readSequenceElements(context, input, parameters, { includeRows })
  // A click can return before its destination renders. Retry only a missing
  // name, never an ambiguous or disabled target, and never the input itself.
  const name = parameters['name']
  while (waitForName && hasText(name) && performance.now() < deadline &&
    !current.some((item) => asRecord(item)?.['label'] === name || asRecord(item)?.['value'] === name)) {
    await delay(COMPUTER_USE_DIALOG_POLL_INTERVAL_MS, undefined, { signal: input.signal })
    current = await readSequenceElements(context, input, parameters, { includeRows })
  }
  if (action === 'click' && hasText(parameters['name']) && !parameters['automation_id'] &&
      (parameters['button'] ?? 'left') === 'left' && (parameters['count'] ?? 1) === 1 &&
      (parameters['action'] ?? 'press') === 'press' && !parameters['modifier'] && !parameters['modifiers'] &&
      current.some((item) => hasText(asRecord(item)?.['gnome_frame_title']))) {
    const matches = current.map(asRecord).filter((item) =>
      item?.['label'] === parameters['name'] && (!parameters['role'] || item?.['role'] === parameters['role'])
    )
    const title = matches[0]?.['gnome_frame_title']
    if (matches.length !== 1 || !hasText(matches[0]?.['role']) || !hasText(title)) {
      throw new Error('I need one enabled control with that exact name in the focused window. No click was sent.')
    }
    const role = matches[0]['role']
    const dropdown = matches[0]['dropdown']
    const gnomeClick: GnomeClick = { name: parameters['name'], role, title }
    if (typeof dropdown === 'number') {
      gnomeClick.dropdown = dropdown
    }
    return { parameters, role, gnomeClick }
  }
  const element = selectSequenceElement(current, action, parameters, false)
  const resolved: Record<string, unknown> = { ...parameters, element_token: element['element_token'] }
  delete resolved['automation_id']
  delete resolved['name']
  delete resolved['role']
  return { parameters: resolved, role: element['role'] }
}

/**
 * An edit invalidates the old tokens. Match a unique button by native ID
 * and role in both popovers, even when the element indices have shifted.
 */
export async function refreshPopoverButton(
  context: RuntimeContext,
  input: ToolExecutionContext,
  parameters: Record<string, unknown>,
  previous: PopoverTokens
): Promise<string> {
  const token = parameters['element_token']
  const original = hasText(token) ? previous.pressable.get(token) : undefined
  const id = original?.['automation_id']
  const role = original?.['role']
  const unavailable = 'The edited popover control could not be verified. Inspect the parent window before continuing. No click was sent.'

  if (!original || !hasText(id) || role !== 'AXButton' || original['visible'] === false) {
    throw new Error(unavailable)
  }
  const selector = { automation_id: id, role }
  selectSequenceElement([...previous.pressable.values()], 'click', selector, false)

  const elements = await readSequenceElements(context, input, parameters, { fullList: true })
  const current = getPopoverTokens(elements)
  const binding = context.state.revisions.get(getVisualTransformKey(input, parameters))
  if (!binding || !current || elements.some((item) => asRecord(item)?.['role'] === 'AXSheet')) {
    throw new Error(unavailable)
  }
  const button = selectSequenceElement([...current.pressable.values()], 'click', selector, false)
  const fresh = button['element_token']
  if (!hasText(fresh) || !fresh.startsWith(binding.snapshot + ':') || fresh === token ||
      button['visible'] === false || button['label'] !== original['label'] || button['value'] !== original['value']) {
    throw new Error(unavailable)
  }

  binding.popoverTokens = current
  return fresh
}

/**
 * Get fresh handles scoped to the requested window, optionally filtered by name.
 */
export async function readSequenceElements(
  context: RuntimeContext,
  input: ToolExecutionContext,
  parameters: Record<string, unknown>,
  { dialogTitle, fullList, includeRows }: { dialogTitle?: string, fullList?: boolean, includeRows?: boolean } = {}
): Promise<unknown[]> {
  const target = asRecord(parameters['target'])
  const pid = target?.['pid'] ?? parameters['pid']
  const windowId = target?.['window_id'] ?? parameters['window_id']
  const runtime = await context.runtimeManager.get(input)
  const args = await context.runtimeManager.prepareParameters(runtime, input, 'get_window_state', {
    ...applyObservationDefaults('get_window_state', {}),
    pid, window_id: windowId, query: includeRows || parameters['automation_id'] ? undefined : parameters['name'],
    tree_format: 'elements', include_screenshot: false
  })
  const observed = await callAction(context, runtime.driver, input, 'get_window_state', args)
  context.state.forgetVisualState(input, parameters)
  const state = parseJsonRecord(observed.structuredJson) || parseJsonRecord(observed.rawJson)
  const byId = hasText(parameters['automation_id'])
  // macOS reports elements_complete=false even for an uncut AX walk. In
  // a verified dialog or list we only accept positive, exact matches from
  // the full actionable list. Never use this to infer absence.
  const positiveLookup = process.platform === 'darwin' && state &&
    (dialogTitle === undefined || state['window_title'] === dialogTitle) && hasText(state['snapshot_id']) &&
    state['truncated'] === false && !state['truncation_reason'] && !state['depth_truncated'] &&
    state['filtered_element_count'] === undefined && Array.isArray(state['elements']) &&
    state['elements'].length === state['total_element_count'] &&
    state['elements'].length === state['returned_element_count']
  if (hasCuaError(observed) || !Array.isArray(state?.['elements']) || state['truncated'] === true ||
      (!positiveLookup && (fullList || ((dialogTitle !== undefined || byId) && state['elements_complete'] === false))) ||
      ((!parameters['name'] || byId) && (observed.degraded || state['degraded'] || context.resultCompactor.getStructuredFailure(state))) ||
      state['pid'] !== pid || state['window_id'] !== windowId) {
    throw new Error('Fresh window observation failed or was incomplete. Observe the exact window before continuing.')
  }
  return state['elements']
}

/**
 * Applies the same uniqueness and action checks to both snapshot sources.
 */
export function selectSequenceElement(
  elements: unknown[],
  action: string,
  parameters: Record<string, unknown>,
  matchLabelOnly: boolean
): Record<string, unknown> {
  if (!hasSequenceSelector(parameters)) {
    throw new Error('An exact observed name or automation_id is required.')
  }
  // Accept the native macOS role with or without its AX prefix. Keep
  // dialog bindings exact and never infer a role from the control label.
  const role = parameters['role']
  const matchesRole = (native: unknown): boolean => {
    if (!hasText(role) || role === native) {
      return true
    }
    if (process.platform !== 'darwin' || matchLabelOnly || (action !== 'click' && action !== 'set_value') ||
        !hasText(native) || !native.startsWith('AX')) {
      return false
    }
    const requested = role.toLowerCase()
    return native.toLowerCase() === requested || native.toLowerCase() === 'ax' + requested
  }
  // Native identifiers can repeat in list rows. Intersect every supplied
  // constraint and require one live control before resolving its token.
  const namedMatches = elements.map(asRecord).filter((element) => element &&
    (!hasText(parameters['automation_id']) || element['automation_id'] === parameters['automation_id']) &&
    (!hasText(parameters['name']) || element['label'] === parameters['name'] ||
      !matchLabelOnly && element['value'] === parameters['name']) &&
    matchesRole(element['role']))
  // Structured AX names use AXPress/AXShowMenu; Markdown uses press/show_menu.
  const nativeAction = parameters['action'] ?? 'press'
  const intent = parameters['button'] === 'right' && nativeAction === 'press' ? 'show_menu' : nativeAction
  const requestedAction = String(intent).split('_').join('').toLowerCase()
  const supportsAction = (element: Record<string, unknown> | null): boolean =>
    Boolean(element && (
      (parameters['count'] === 2 && process.platform === 'darwin') ||
      (requestedAction === 'press' && (parameters['button'] ?? 'left') === 'left' && supportsSelection(elements, element)) ||
      (Array.isArray(element['custom_actions']) && element['custom_actions'].some((value) =>
        asRecord(value)?.['name'] === intent || asRecord(value)?.['raw'] === intent)) ||
      (Array.isArray(element['actions']) && element['actions'].some((value) => {
        const name = String(value).split('_').join('').toLowerCase()
        return name === requestedAction || name === `ax${requestedAction}` ||
          (process.platform === 'linux' && requestedAction === 'press' && ATSPI_CLICK_ACTIONS.has(name))
      }))
    ))
  // Text labels often repeat a control's name. They cannot satisfy a click;
  // ambiguity between multiple actionable controls must still stop the batch.
  const matches = action === 'click' && namedMatches.length > 1
    ? namedMatches.filter(supportsAction)
    : namedMatches
  if (matches.length !== 1 || !hasText(matches[0]?.['element_token']) || matches[0]?.['enabled'] === false) {
    throw new Error(`Exact named target matched ${matches.length} eligible elements or was disabled. Observe and choose a current token; no input was sent for this step.`)
  }
  const element = matches[0]!
  if (action === 'click' && !supportsAction(element)) {
    throw new Error('The named element does not advertise the requested click action. Observe and use a grounded alternative.')
  }
  return element
}

/**
 * Reuses native bounded checks without allowing hidden actions or target inheritance.
 */
export async function checkSequenceText(
  context: RuntimeContext,
  input: ToolExecutionContext,
  parameters: Record<string, unknown>,
  text: string
): Promise<SequenceTextCheck> {
  const target = asRecord(parameters['target'])
  const runtime = await context.runtimeManager.get(input)
  const pid = target?.['pid'] ?? parameters['pid']
  const windowId = target?.['window_id'] ?? parameters['window_id']
  // Native text search can omit editor values derived into display labels.
  // Inspect the actual AX values before waiting, and once after a timeout.
  const readText = async (): Promise<SequenceTextCheck | null> => {
    const observationArgs = await context.runtimeManager.prepareParameters(runtime, input, 'get_window_state', {
      ...applyObservationDefaults('get_window_state', {}),
      pid, window_id: windowId, tree_format: 'elements', include_screenshot: false
    })
    const observed = await callAction(context, runtime.driver, input, 'get_window_state', observationArgs)
    context.state.forgetVisualState(input, parameters)
    const state = parseJsonRecord(observed.structuredJson) || parseJsonRecord(observed.rawJson)
    if (hasCuaError(observed) || !state || state['pid'] !== pid || state['window_id'] !== windowId ||
        !Array.isArray(state['elements'])) {
      return null
    }
    const element = state['elements'].map(asRecord).find((element) => element &&
      ['label', 'value'].some((field) => typeof element[field] === 'string' && element[field].includes(text)))
    if (!element) {
      return null
    }
    return {
      verification: { ok: true, source: 'native_accessibility',
        snapshot_id: state['snapshot_id'], element_token: element['element_token'], expected_text: text },
      elements: !observed.degraded && !state['degraded'] && !context.resultCompactor.getStructuredFailure(state) &&
        state['elements_complete'] === true &&
        state['truncated'] !== true && hasText(state['snapshot_id']) ? state['elements'] : undefined
    }
  }
  const present = await readText()
  if (present) {
    return present
  }
  const args = await context.runtimeManager.prepareParameters(runtime, input, 'run_steps', {
    pid, window_id: windowId,
    foreground_fallback: false,
    steps: [{ wait_for: { text, timeout_ms: COMPUTER_USE_OBSERVATION_SETTLE_MAX_MS } }]
  })
  const checked = await callAction(context, runtime.driver, input, 'run_steps', args)
  context.state.forgetVisualState(input, parameters)
  const result = parseJsonRecord(checked.structuredJson) || parseJsonRecord(checked.rawJson)
  if (hasCuaError(checked) || result?.['ok'] !== true) {
    const settled = await readText()
    if (settled) {
      return settled
    }
    throw new Error(`Expected interface text was not established. Input may already have landed; inspect before retrying. ${checked.text}`)
  }
  return { verification: result }
}

/**
 * Foreground keystrokes can be rejected by a native sheet despite correct
 * focus. Bind just this edit to the focused field and verify it before any
 * subsequent input. A null result means no input has been attempted.
 */
export async function typeInFocusedSheet(
  context: RuntimeContext,
  runtime: ManagedComputerUseRuntime,
  input: ToolExecutionContext,
  action: 'type_text' | 'set_value',
  parameters: Record<string, unknown>,
  { namedTextTarget: namedTarget, requireSheet }: ActionObservationOptions
): Promise<CuaToolResult | null> {
  const { driver } = runtime
  if (!driver.readSheetFocus) {
    return null
  }
  const { method, target, session, element_token: token } = parameters
  const setter = action === 'set_value'
  const mode = setter ? ComputerUseTextInputMode.Replace : parameters['mode']
  const text = setter ? parameters['value'] : parameters['text']
  const window = asRecord(target) ?? parameters
  const pid = window['pid']
  const windowId = window['window_id']
  if (!isWindowId(pid) || !isWindowId(windowId) || typeof text !== 'string') {
    return null
  }

  const sheet = context.state.sheet?.window === getVisualTransformKey(input, window) ? context.state.sheet : undefined
  const observed = hasText(token) ? sheet?.fields.get(token) : undefined
  if (setter) {
    // set_value also operates on menus. Only intercept observed text fields.
    if (!namedTarget && observed === undefined) {
      return null
    }
  } else if (parameters['delivery_mode'] !== CUA_FOREGROUND_DELIVERY_MODE ||
      (method ?? ComputerUseTextInputMethod.Type) !== ComputerUseTextInputMethod.Type ||
      !Object.values(ComputerUseTextInputMode).includes((mode ?? ComputerUseTextInputMode.Insert) as ComputerUseTextInputMode)) {
           return null
         }

  const windowTarget = target ? { target } : { pid, window_id: windowId }
  // Only prepare_save may restore focus. Ordinary edits still require
  // the original focused field and must never target a different sheet.
  let savePanel: Record<string, unknown> | undefined
  if (requireSheet === 'observed') {
    const windows = await readWindowInventory(context, runtime, input, { on_screen_only: true })
    const panel = windows.find((item) => item['pid'] === pid && item['window_id'] === windowId && isVisibleWindow(item))
    if (!sheet || !panel) {
      throw new Error('Observe the active Save sheet and use its current window ID before preparing the file. No text was sent.')
    }
    // A tag suggestion popup may sit above the focused sheet. Match the
    // sheet bounds before refocusing, then recheck z-order before writing.
    savePanel = asRecord(panel['bounds']) ?? {}
  }
  const focus = await driver.readSheetFocus(pid, input.signal, savePanel)
  if (!focus && sheet) {
    throw new Error('Sheet focus was lost. Observe the window before editing.')
  }
  if (!focus) {
    return null
  }
  if (requireSheet === 'observed' &&
      !Array.from(sheet?.fields.values() ?? []).some((frame) => sameFrame(frame, focus))) {
    throw new Error('Observe the Save sheet with its filename field focused before using file_panel. No text was sent.')
  }
  // Never redirect an explicit selector to whichever field happens to have
  // focus. The next AX read mints new tokens, so check the old one first.
  if (parameters['x'] != null || parameters['y'] != null ||
      (token != null && !namedTarget && !sameFrame(observed ?? null, focus))) {
    throw new Error('The requested sheet field could not be verified. Observe the sheet and use its exact field name. No text was sent.')
  }

  const read = async (current: SheetFocus | null, checkName = false): Promise<Record<string, unknown>> => {
    if (!current || !sameFrame(current, focus)) {
      throw new Error('Sheet focus changed. Inspect the field before continuing.')
    }
    const elements = await readSequenceElements(context, input, window)
    const matches = elements.map(asRecord).filter((element) =>
      element?.['role'] === 'AXTextField' && sameFrame(asRecord(element['frame']), focus))
    const field = matches[0]
    if (asRecord(elements[0])?.['role'] !== 'AXSheet' || matches.length !== 1 ||
        !field || field['enabled'] !== true || field['subrole'] || !hasText(field['element_token'])) {
      throw new Error('Could not identify a unique editable sheet field. Observe the frontmost sheet and use its window target before continuing.')
    }
    if (requireSheet === 'new' && input.parameters['open_path'] != null &&
        (asRecord(elements[0])?.['automation_id'] !== FOLDER_SHEET_ID || field['automation_id'] !== FOLDER_FIELD_ID)) {
      throw new Error('The Go to Folder field could not be verified. Inspect the active sheet.')
    }
    if (checkName && namedTarget &&
        selectSequenceElement(elements, 'type_text', namedTarget, false) !== field) {
      throw new Error('The named field does not have focus. No text was sent.')
    }
    const windows = await readWindowInventory(context, runtime, input, { on_screen_only: true })
    const front = getFrontWindow(windows.filter(isVisibleWindow))
    if (front?.['pid'] !== pid || front['window_id'] !== windowId) {
      throw new Error('The sheet is no longer uniquely in front. Inspect the current window.')
    }
    return field
  }

  let field = await read(focus, true)
  const value = field['value'] ?? ''
  const { start, length } = focus
  if (typeof value !== 'string' || !Number.isSafeInteger(start) || !Number.isSafeInteger(length) ||
      start < 0 || length < 0 || start + length > value.length) {
    throw new Error('The sheet selection could not be verified. No input was sent.')
  }
  const replace = mode === ComputerUseTextInputMode.Replace
  const expected = replace ? text : value.slice(0, start) + text + value.slice(start + length)
  const direct = requireSheet && replace && driver.replaceSheetValue
  if (!direct && replace && length !== value.length) {
    const selected = await callAction(context, driver, input, 'hotkey', {
      ...windowTarget, session, keys: COMPUTER_USE_SELECT_ALL_KEYS, delivery_mode: CUA_FOREGROUND_DELIVERY_MODE
    })
    if (hasCuaError(selected) || context.resultCompactor.getStructuredFailure(
      parseJsonRecord(selected.structuredJson) || parseJsonRecord(selected.rawJson))) {
      return selected
    }
    const selection = await driver.readSheetFocus(pid, input.signal)
    const fresh = await read(selection, true)
    if (selection?.start !== 0 || selection.length !== value.length ||
        fresh['value'] !== value || fresh['label'] !== field['label']) {
      throw new Error('The sheet selection changed. No text was sent.')
    }
    field = fresh
  }
  input.signal?.throwIfAborted()
  let written: CuaToolResult | undefined
  if (direct) {
    // A failed write can still have changed the sheet. Never retry via keys.
    await direct(pid, focus, value, text, input.signal)
  } else {
    // Address only the verified field in the visible sheet. Global keys can hit the parent window.
    written = await driver.callTool('type_text', JSON.stringify({
      ...windowTarget, session, text, literal: parameters['literal'], delay_ms: parameters['delay_ms'],
      delivery_mode: CUA_BACKGROUND_DELIVERY_MODE, element_token: field['element_token'],
      [CUA_POST_ACTION_WAIT_PARAMETER]: CUA_SKIP_POST_ACTION_WAIT
    }))
    if (hasCuaError(written) || context.resultCompactor.getStructuredFailure(
      parseJsonRecord(written.structuredJson) || parseJsonRecord(written.rawJson))) {
      return written
    }
  }

  let verified: Record<string, unknown>
  try {
    verified = await read(await driver.readSheetFocus(pid, input.signal))
  } catch (error) {
    input.signal?.throwIfAborted()
    throw new Error('The edit may have landed. Inspect the sheet before continuing. Do not repeat the edit.', { cause: error })
  }
  // The driver may use the field value as its label when the sheet has no static label.
  const reflectedLabel = field['label'] === value && verified['label'] === expected
  if ((!reflectedLabel && verified['label'] !== field['label']) || verified['value'] !== expected) {
    throw new Error('The resulting sheet value was not verified. Inspect it before any further input. Do not repeat the edit.')
  }
  return written ?? {
    text: 'Verified the updated sheet field.', images: [], isError: false, degraded: false,
    rawJson: JSON.stringify({ success: true, effect: 'confirmed', route: 'accessibility' })
  }
}

/**
 * Never retry a native time edit as text or send keys if the picker changed.
 */
export async function setPopoverTime(
  driver: ComputerUseDriver,
  input: ToolExecutionContext,
  parameters: Record<string, unknown>,
  picker: PopoverPicker,
  foreground?: Record<string, unknown>[]
): Promise<CuaToolResult> {
  const pid = parameters['pid']
  const value = parameters['value']
  const front = foreground && getFrontWindow(foreground)

  if (!driver.popoverTimes || !isWindowId(pid) || typeof value !== 'string' || !front ||
      front['pid'] !== pid || front['window_id'] === parameters['window_id']) {
    throw new Error('The foreground time picker could not be verified. No input was sent.')
  }
  const [verified] = await driver.popoverTimes(pid, [picker], input.signal, value).catch(() => [])
  input.signal?.throwIfAborted()
  if (!verified || verified.time !== value) {
    throw new Error('Time change unverified. Inspect the time picker before continuing. Do not replay the edit.')
  }
  return {
    text: `Verified time ${verified.time}.`, images: [], isError: false, degraded: false,
    rawJson: JSON.stringify({ success: true, effect: 'confirmed', route: 'accessibility', value: verified.time })
  }
}
