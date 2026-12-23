import {
  ComputerUseTextInputMethod,
  ComputerUseTextInputMode,
  type CuaExecutionContext as ToolExecutionContext,
  type ComputerUseDriver,
  type CuaToolResult,
  type ManagedComputerUseRuntime
} from '../types'
import {
  COMPUTER_USE_SELECT_ALL_KEYS,
  COMPUTER_USE_WINDOW_MAX_ELEMENTS,
  COMPUTER_USE_WINDOW_MAX_DEPTH,
  CUA_SESSION_ENDED_ERROR_CODE
} from '../constants'
import { getVisualTransformKey } from '../computer-use-coordinate-mapper'
import { verifyWindowsFrame } from '../cua/windows/capture'
import { startCuaSession } from '../cua/cua-cursor-theme'
import { CuaDesktopSetupState } from '../cua/cua-desktop-setup'
import { asRecord, getApplicationWindows, hasCuaError, hasText, parseJsonRecord } from '../utils'
import type { SnapshotRevision } from './cua-runtime-observation-state'
import type { RuntimeContext } from './cua-runtime-context'
import { ClipboardWriteError } from './cua-runtime-recovery'

/**
 * Reads registered applications with their current native process identities.
 */
export async function readApplicationInventory(
  context: RuntimeContext,
  runtime: ManagedComputerUseRuntime,
  input: ToolExecutionContext
): Promise<Record<string, unknown>[]> {
  const result = await callAction(context, runtime.driver, input, 'list_apps', {})
  const state = parseJsonRecord(result.structuredJson) || parseJsonRecord(result.rawJson)
  if (hasCuaError(result) || result.degraded || !Array.isArray(state?.['apps'])) {
    throw new Error(result.text || 'Application identity could not be established.')
  }
  return state['apps'].map(asRecord).filter((app): app is Record<string, unknown> => app !== null)
}

/**
 * Reads native window identities before any model-facing result trimming.
 */
export async function readWindowInventory(
  context: RuntimeContext,
  runtime: ManagedComputerUseRuntime,
  input: ToolExecutionContext,
  parameters: Record<string, unknown> = {}
): Promise<Record<string, unknown>[]> {
  const result = await callAction(context, runtime.driver, input, 'list_windows', { on_screen_only: false, ...parameters })
  const state = parseJsonRecord(result.structuredJson) || parseJsonRecord(result.rawJson)
  if (hasCuaError(result) || result.degraded || !Array.isArray(state?.['windows'])) {
    throw new Error('Window identity could not be established. Use list_windows and inspect an explicit target.')
  }
  const windows = getApplicationWindows(state['windows'])
  // When Shell is temporarily unavailable, Cua may substitute AT-SPI
  // handles. Only the window helper supplies compositor stacking order.
  return runtime.driver.desktopSetup === CuaDesktopSetupState.GnomeWindows
    ? windows.filter((window) => Number.isSafeInteger(window['z_index']))
    : windows
}

/**
 * Bound window reads and pair each fresh tree with its own image by default.
 */
export function applyObservationDefaults(
  action: string,
  parameters: Record<string, unknown>
): Record<string, unknown> {
  if (action !== 'get_window_state') {
    return parameters
  }

  // Bound the driver walk itself, not just the text sent to the model. Leave
  // its timeout default to the driver so cold windows get platform grace.
  // Callers can request deeper observations when a needed control is omitted.
  // A filtered tree is still a new observation. Return its matching image
  // by default so the next pixel action never loses its coordinate frame.
  return {
    max_elements: COMPUTER_USE_WINDOW_MAX_ELEMENTS,
    max_depth: COMPUTER_USE_WINDOW_MAX_DEPTH,
    // Keep full semantic values compact; native element arrays carry enough
    // geometry to crowd controls out of the model-facing observation budget.
    tree_format: 'markdown',
    include_screenshot: true,
    ...parameters
  }
}

/**
 * Dispatch through the session and retain only verified window revisions.
 */
export async function callAction(
  context: RuntimeContext,
  driver: ComputerUseDriver,
  input: ToolExecutionContext,
  action: string,
  parameters: Record<string, unknown>
): Promise<CuaToolResult> {
  input.signal?.throwIfAborted()
  if (action === 'get_window_state') {
    // Match the last live image on this exact surface. Let the driver
    // scale its own capture so clicks and accessibility geometry agree.
    if (context.state.lastLiveFrame?.key === getVisualTransformKey(input, parameters) &&
        parameters['include_screenshot'] !== false && parameters['max_image_dimension'] === undefined) {
      parameters = { ...parameters, max_image_dimension: context.state.lastLiveFrame.longEdge }
    }
    // Token drags need geometry on every OS. Fetch it in the same snapshot
    // as the Markdown so a second tree walk cannot invalidate the tokens.
    context.state.sheet = undefined
    context.state.observedControls = undefined
    if (parameters['tree_format'] === 'markdown' && parameters['include_accessibility_tree'] !== false &&
        (driver.readSheetFocus || parameters['include_screenshot'] !== false)) {
      parameters = { ...parameters, tree_format: 'both' }
    }
  }
  let result = await callDriverAction(context, driver, action, parameters, input.signal)

  input.signal?.throwIfAborted()
  if (shouldRestoreSession(result)) {
    input.onProgress?.({
      source: 'log',
      message: 'Restoring the computer-use session.'
    })
    const session = parameters['session']
    // Catalog-only actions use Cua's implicit transport session. They can
    // expire while named-session actions continue, and cannot accept a label.
    const sessionResult = await startCuaSession(driver, typeof session === 'string' ? session : undefined)
    if (hasCuaError(sessionResult) || context.resultCompactor.getStructuredFailure(
      parseJsonRecord(sessionResult.structuredJson) || parseJsonRecord(sessionResult.rawJson)
    )) {
      return sessionResult
    }
    if (typeof session === 'string') {
      await context.runtimeManager.restoreActivityOverlay(driver, input, session)
    }
    result = await callDriverAction(context, driver, action, parameters, input.signal)
  }

  if (action === 'get_window_state') {
    const key = getVisualTransformKey(input, parameters)
    context.state.revisions.delete(key)
    const state = parseJsonRecord(result.structuredJson) ?? parseJsonRecord(result.rawJson)
    if (hasCuaError(result) || !state || state['pid'] !== parameters['pid'] || state['window_id'] !== parameters['window_id']) {
      return result
    }
    if (process.platform === 'win32' && !context.resultCompactor.getStructuredFailure(state)) {
      verifyWindowsFrame(state, result)
    }
    if (hasText(state['snapshot_id']) && Number.isSafeInteger(state['ui_tree_revision'])) {
      // A menu choice can be acknowledged before AppKit closes its popup.
      const menuItems = process.platform === 'darwin' && Array.isArray(state['elements'])
        ? state['elements'].flatMap((item) => {
            const row = asRecord(item)
            return row?.['role'] === 'AXMenuItem' && hasText(row['element_token']) ? [row['element_token']] : []
          })
        : []
      context.state.revisions.set(key, {
        ...(menuItems.length ? { menuItems: new Set(menuItems) } : {}),
        snapshot: state['snapshot_id'], revision: Number(state['ui_tree_revision']),
        dragPoints: result.degraded || !result.images.at(-1)?.dataBase64 ? undefined : getDragPoints(state)
      })
    }
  }
  return result
}

/**
 * Makes pixel-targeted typing honor the same focus contract on every driver.
 */
export async function callDriverAction(
  context: RuntimeContext,
  driver: ComputerUseDriver,
  action: string,
  parameters: Record<string, unknown>,
  signal?: AbortSignal
): Promise<CuaToolResult> {
  signal?.throwIfAborted()
  if (action === 'click' && parameters['count'] === 2 && hasText(parameters['element_token'])) {
    const { target, ...args } = parameters
    for (const key of ['button', 'count', 'action', 'modifier']) {
      delete args[key]
    }
    const window = asRecord(target)
    if (window) {
      Object.assign(args, { pid: window['pid'], window_id: window['window_id'] })
    }
    return driver.callTool('double_click', JSON.stringify(args))
  }
  if (action !== 'type_text') {
    return driver.callTool(action, JSON.stringify(parameters))
  }
  // The companion click and hotkeys take only targeting options.
  const {
    mode: inputMode, method: inputMethod, text, literal, delay_ms, ...targetParameters
  } = parameters
  const mode = inputMode ?? ComputerUseTextInputMode.Insert
  const method = inputMethod ?? ComputerUseTextInputMethod.Type

  if (!Object.values(ComputerUseTextInputMode).includes(mode as ComputerUseTextInputMode)) {
    throw new Error('type_text mode must be insert or replace.')
  }
  if (!Object.values(ComputerUseTextInputMethod).includes(method as ComputerUseTextInputMethod)) {
    throw new Error('type_text method must be type or paste.')
  }
  const hasPixelTarget = typeof parameters['x'] === 'number' && typeof parameters['y'] === 'number'
  const hasElementTarget = parameters['element_token'] != null
  if (hasPixelTarget || ((mode === ComputerUseTextInputMode.Replace || method === ComputerUseTextInputMethod.Paste) && hasElementTarget)) {
    // Focus once before selection. Clicking again after select-all would
    // collapse the selection and append instead of replacing the value.
    const clickResult = await driver.callTool('click', JSON.stringify(targetParameters))
    const clickOutput = parseJsonRecord(clickResult.structuredJson) || parseJsonRecord(clickResult.rawJson)
    if (hasCuaError(clickResult) || context.resultCompactor.getStructuredFailure(clickOutput)) {
      return clickResult
    }
    for (const key of ['x', 'y', 'element_token', 'from_zoom', 'capture_id', 'ui_tree_revision']) {
      delete targetParameters[key]
    }
  }
  if (mode === ComputerUseTextInputMode.Replace) {
    signal?.throwIfAborted()
    const selectionParameters = { ...targetParameters, keys: COMPUTER_USE_SELECT_ALL_KEYS }
    const selected = await driver.callTool('hotkey', JSON.stringify(selectionParameters))
    const selectionOutput = parseJsonRecord(selected.structuredJson) || parseJsonRecord(selected.rawJson)
    if (hasCuaError(selected) || context.resultCompactor.getStructuredFailure(selectionOutput)) {
      return selected
    }
  }
  signal?.throwIfAborted()
  if (method === ComputerUseTextInputMethod.Paste) {
    // Cua owns clipboard lifetime, including Wayland selection ownership.
    // Do not restore immediately: the app may consume the paste asynchronously.
    let written: CuaToolResult
    try {
      written = await driver.callTool('clipboard_write', JSON.stringify({ text }))
    } catch (error) {
      signal?.throwIfAborted()
      throw new ClipboardWriteError(error instanceof Error ? error.message : String(error), { cause: error })
    }
    const writtenOutput = parseJsonRecord(written.structuredJson) || parseJsonRecord(written.rawJson)
    const refusal = context.resultCompactor.getStructuredFailure(writtenOutput)
    if (hasCuaError(written) || refusal) {
      throw new ClipboardWriteError(refusal?.message || written.text || written.errorCode || 'Clipboard write failed.')
    }
    signal?.throwIfAborted()
    const pasteParameters = { ...targetParameters, keys: [COMPUTER_USE_SELECT_ALL_KEYS[0], 'v'] }
    return driver.callTool('hotkey', JSON.stringify(pasteParameters))
  }
  return driver.callTool('type_text', JSON.stringify({ ...targetParameters, text, literal, delay_ms }))
}

function shouldRestoreSession(
  result: CuaToolResult
): boolean {
  const structuredResult =
    parseJsonRecord(result.structuredJson) || parseJsonRecord(result.rawJson)
  const refusal = asRecord(structuredResult?.['refusal'])
  return (
    result.errorCode === CUA_SESSION_ENDED_ERROR_CODE ||
    refusal?.['code'] === CUA_SESSION_ENDED_ERROR_CODE ||
    structuredResult?.['code'] === CUA_SESSION_ENDED_ERROR_CODE
  )
}

// Driver frames already use full-resolution window pixels. Keeping only
// their centers avoids retaining the accessibility tree between calls.
function getDragPoints(state: Record<string, unknown>): SnapshotRevision['dragPoints'] {
  const elements = state['elements']
  const width = state['screenshot_width']
  const height = state['screenshot_height']
  if (state['screenshot_frame_valid'] !== true || state['degraded'] || !Array.isArray(elements) ||
      typeof width !== 'number' || typeof height !== 'number') {
    return undefined
  }

  const points: NonNullable<SnapshotRevision['dragPoints']> = new Map()
  for (const item of elements) {
    const element = asRecord(item)
    const token = element?.['element_token']
    const frame = asRecord(element?.['screenshot_frame'])
    if (!hasText(token) || !frame || element?.['enabled'] === false) {
      continue
    }
    const { x, y, w, h } = frame
    if (typeof x !== 'number' || typeof y !== 'number' || typeof w !== 'number' || typeof h !== 'number' ||
        !(w > 0 && h > 0 && x >= 0 && y >= 0 && x + w <= width && y + h <= height)) {
      continue
    }
    const center = { x: Math.floor(x + w / 2), y: Math.floor(y + h / 2) }
    points.set(token, center)
    if (process.platform === 'darwin' && element?.['role'] === 'AXCell' && !element['selected'] &&
        hasText(state['capture_id']) && Array.isArray(element['actions']) &&
        element['actions'].length === 1 && element['actions'][0] === 'AXOpen') {
      const row = asRecord(elements[Number(element['parent_index'])])
      const outline = asRecord(elements[Number(row?.['parent_index'])])
      if (row?.['role'] === 'AXRow' && row['element_index'] === element['parent_index'] &&
          outline?.['role'] === 'AXOutline' && outline['element_index'] === row['parent_index']) {
        points.set(token, { ...center, openCellCapture: state['capture_id'] })
      }
    }
  }
  return points
}
