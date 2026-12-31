import { createHash } from 'node:crypto'

import type {
  CuaExecutionContext as ToolExecutionContext,
  ComputerUseDriver,
  ComputerUseImageTransform,
  ManagedComputerUseRuntime
} from '../types'
import type { CuaLive } from '../cua/cua-live'
import type { PopoverPicker } from '../cua/macos/automation/popover-time'
import { COMPUTER_USE_DRAG_ELEMENTS_NAME } from '../action-contract'
import type { ObservedControls } from '../computer-use-action-sequence'
import { supportsSelection } from '../native-batch'
import { COMPUTER_USE_COORDINATE_FIELDS, COMPUTER_USE_VISUAL_STATE_LIMIT } from '../constants'
import { getVisualTransformKey, mapComputerUseCoordinateToSource } from '../computer-use-coordinate-mapper'
import { MACOS_ACCESSIBILITY, runAutomationScript } from '../cua/macos/automation/automation'
import { SAVE_NAME_ID, SAVE_PANEL_ID, OPEN_PANEL_ID, FOLDER_SHEET_ID } from '../cua/macos/automation/save-panel'
import { CuaDesktopSetupState } from '../cua/cua-desktop-setup'
import { asRecord, hasText, hasWindowTree, isWindowId } from '../utils'
import { hasOnlyWindowChrome } from './cua-runtime-observation-output'

const LATEST_SNAPSHOT = 'latest'
const MAX_ROW_BUTTON_HINTS = 8

// Some macOS snapshots omit AXFocused. Verify the foreground document
// independently without activating a window or reading a protected field.
const MAX_EDITOR_CHARACTERS = 8_192
const FOCUSED_EDITOR = `${MACOS_ACCESSIBILITY}
function run([processId, windowId, title]) {
  const pid = Number(processId)
  if ($.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier !== pid) {
    return
  }
  const app = $.AXUIElementCreateApplication(pid)
  const window = read(app, 'AXFocusedWindow')
  const field = read(app, 'AXFocusedUIElement')
  if (!window || !field || ObjC.unwrap(read(window, 'AXTitle')) !== title ||
      ObjC.unwrap(read(field, 'AXRole')) !== 'AXTextArea' ||
      ObjC.unwrap(read(field, 'AXProtectedContent')) ||
      ObjC.unwrap(read(field, 'AXEnabled')) === false) {
    return
  }
  const owner = read(field, 'AXWindow')
  if (!owner || !$.CFEqual(owner, window)) {
    return
  }
  const list = $.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements, 0)
  const front = ObjC.deepUnwrap(ObjC.castRefToObject(list)).find(item =>
    item.kCGWindowOwnerPID === pid && item.kCGWindowLayer === 0)
  if (!front || front.kCGWindowNumber !== Number(windowId)) {
    return
  }
  const count = ObjC.unwrap(read(field, 'AXNumberOfCharacters'))
  if (!Number.isInteger(count) || count > ${MAX_EDITOR_CHARACTERS}) {
    return
  }
  const value = ObjC.unwrap(read(field, 'AXValue'))
  if (typeof value === 'string' && value.length === count) {
    return JSON.stringify({ role: 'AXTextArea', label: ObjC.unwrap(read(field, 'AXIdentifier')), value })
  }
}
`

const DISPLAY_FORMAT = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 21 })
const DISPLAY_PARTS = DISPLAY_FORMAT.formatToParts(1_234.5)
const DISPLAY_GROUP = DISPLAY_PARTS.find((part) => part.type === 'group')?.value
const DISPLAY_DECIMAL = DISPLAY_PARTS.find((part) => part.type === 'decimal')?.value

// Read an unambiguous, non-editable numeric display from the original AX
// snapshot. Never infer a value from button labels or a rendered expression.
function numericDisplay(elements: unknown[], observations: unknown): { label: string, value: number } | undefined {
  if (!Array.isArray(observations)) {
    return
  }
  const fields = elements.map(asRecord).filter((item) => item?.['role'] === 'AXScrollArea')
  const text = observations.map(asRecord).filter((item) => item?.['role'] === 'AXStaticText')
  let display: { label: string, value: number } | undefined
  for (const field of fields) {
    const label = field?.['label']
    if (!hasText(label) || typeof field?.['element_index'] !== 'number') {
      continue
    }
    const children = text.filter((item) => item?.['parent_index'] === field['element_index'])
    const raw = children[0]?.['value']
    if (children.length !== 1 || !hasText(raw)) {
      continue
    }

    // Ignore direction marks while parsing. A round trip rejects units,
    // partial expressions, ambiguous grouping and loss of precision.
    let digits = Array.from(raw).filter((char) => char.localeCompare('') !== 0).join('')
    if (DISPLAY_GROUP) {
      digits = digits.replaceAll(DISPLAY_GROUP, '')
    }
    if (DISPLAY_DECIMAL) {
      digits = digits.replace(DISPLAY_DECIMAL, '.')
    }
    const value = Number(digits)
    if (!Number.isFinite(value) || DISPLAY_FORMAT.format(value).localeCompare(raw) !== 0) {
      continue
    }
    if (display || fields.some((other) => other !== field && other?.['label'] === label)) {
      return
    }
    display = { label, value }
  }
  return display
}

export interface PopoverTokens {
  cancel?: string
  pressable: Map<string, Record<string, unknown>>
  textFields: Set<string>
  pickers: Map<string, PopoverPicker>
}

/**
 * Keep each action bound to its own controls in a single popover.
 * Multiple popovers leave the foreground control ambiguous.
 */
export function getPopoverTokens(elements: unknown[]): PopoverTokens | undefined {
  let cancel: string | undefined
  const descendants = new Set<number>()
  const pressable = new Map<string, Record<string, unknown>>()
  const textFields = new Set<string>()
  const pickers = new Map<string, PopoverPicker>()
  for (const item of elements) {
    const element = asRecord(item)
    if (!element || typeof element['element_index'] !== 'number') {
      continue
    }
    if (element['role'] === 'AXPopover') {
      if (descendants.size) {
        return
      }
      const actions = element['actions']
      if (element['enabled'] !== false && element['visible'] !== false &&
          Array.isArray(actions) && actions.includes('AXCancel') && hasText(element['element_token'])) {
        cancel = element['element_token']
      }
    } else {
      const parent = element['parent_index']
      if (typeof parent !== 'number' || !descendants.has(parent)) {
        continue
      }
      const actions = element['actions']
      const token = element['element_token']

      if (hasText(token)) {
        if (element['enabled'] !== false && Array.isArray(actions) && actions.includes('AXPress')) {
          pressable.set(token, element)
        }
        if (element['role'] === 'AXDateTimeArea' && element['enabled'] === true &&
            element['visible'] !== false && hasText(element['automation_id'])) {
          const frame = asRecord(element['frame'])

          if (frame && [frame['x'], frame['y'], frame['w'], frame['h']].every(Number.isFinite)) {
            pickers.set(token, { id: element['automation_id'], frame })
          }
        }
        // A text field can expose AXConfirm without supporting AXPress.
        if (element['role'] === 'AXTextField' && element['enabled'] === true &&
            element['visible'] !== false && !element['subrole']) {
          textFields.add(token)
        }
      }
    }
    descendants.add(element['element_index'])
  }
  return { cancel, pressable, textFields, pickers }
}

type PopupChoices = Map<string, { element_token: string, value: string }>

// Web controls can expose the same open popup twice, under the field and
// under the window. Only pair complete, identical lists with unique labels.
function getPopupChoices(elements: unknown[]): PopupChoices | undefined {
  const rows = elements.map(asRecord).filter((row) => row !== null)
  const menus = rows.filter((row) => row['role'] === 'AXMenu')
  if (menus.length !== 2 || menus.some((menu) => menu['enabled'] !== true || menu['visible'] === false)) return

  const owner = (menu: Record<string, unknown>): Record<string, unknown> | undefined =>
    rows.find((row) => row['element_index'] === menu['parent_index'])
  const nested = menus.find((menu) => owner(menu)?.['role'] === 'AXPopUpButton')
  const detached = menus.find((menu) => owner(menu)?.['role'] === 'AXWindow')
  if (!nested || !detached) return
  const field = owner(nested)!
  const token = field['element_token']
  if (!hasText(token) || field['enabled'] !== true || field['visible'] === false) return

  const children = (menu: Record<string, unknown>): Record<string, unknown>[] =>
    rows.filter((row) => row['parent_index'] === menu['element_index'])
  const options = children(nested)
  const copies = children(detached)
  if (!options.length || options.length !== copies.length) return
  const labels = new Set<string>()
  const choices: PopupChoices = new Map()
  for (const [index, option] of options.entries()) {
    const copy = copies[index]!
    const value = option['value']
    if (option['role'] !== 'AXMenuItem' || copy['role'] !== 'AXMenuItem' || !hasText(value) ||
        option['label'] !== value || copy['label'] !== value || labels.has(value)) return
    labels.add(value)
    // The detached menu marks the hovered row as selected, even before a click.
    if (value === field['value'] || option['selected'] === true || [option, copy].some((item) =>
      item['enabled'] !== true || item['visible'] === false)) continue
    for (const item of [option, copy]) {
      const key = item['element_token']
      if (hasText(key)) choices.set(key, { element_token: token, value })
    }
  }
  return choices
}

export interface SnapshotRevision {
  snapshot: string
  revision: number
  menuItems?: Set<string>
  popupChoices?: PopupChoices
  popoverTokens?: PopoverTokens
  dragPoints?: Map<string, { x: number, y: number, openCellCapture?: string }>
}

interface InteractionWindow {
  pid: number
  passive?: { windowId: number, front: string, hasPopover: boolean }
}

// Keep only the most recent entry for a key and cap every cache independently.
class ObservationCache<T> extends Map<string, T> {
  /**
   * Refresh insertion order even when the target has been observed before.
   */
  public override set(key: string, value: T): this {
    this.delete(key)
    super.set(key, value)

    if (this.size > COMPUTER_USE_VISUAL_STATE_LIMIT) {
      const oldest = this.keys().next().value
      if (oldest !== undefined) {
        this.delete(oldest)
      }
    }
    return this
  }
}

/**
 * Capture and control identities retained across calls on one executing device.
 */
export class ObservationState {
  public readonly visualTransforms = new ObservationCache<ComputerUseImageTransform>()
  public readonly visualStateIds = new ObservationCache<string>()
  public readonly revisions = new ObservationCache<SnapshotRevision>()
  private readonly snapshotViews = new ObservationCache<string>()
  private readonly interactionWindows = new ObservationCache<InteractionWindow>()
  public observedControls?: ObservedControls
  public gnomeChooser: { key: string, pid: number, window_id: number } | undefined
  public gnomeTree: { view: string, digest: string } | undefined
  public sheet?: { window: string, savePanel: boolean, openPanel: boolean, outputPath?: string, fields: Map<string, Record<string, unknown> | null> }
  public live: CuaLive | undefined
  public lastLiveFrame?: CuaLive['frame']

  /**
   * Passive window targeting belongs to the conversation's desktop, even when
   * a later action addresses another window of the same application.
   */
  public getInteractionWindow(input: ToolExecutionContext): InteractionWindow | undefined {
    return this.interactionWindows.get(getVisualTransformKey(input, { scope: 'desktop' }))
  }

  /**
   * Record the window established by the latest explicit observation.
   */
  public rememberInteractionWindow(input: ToolExecutionContext, window: InteractionWindow): void {
    this.interactionWindows.set(getVisualTransformKey(input, { scope: 'desktop' }), window)
  }

  /**
   * Drop all observation data after the Live connection has closed.
   */
  public clear(): void {
    this.lastLiveFrame = undefined
    this.visualTransforms.clear()
    this.visualStateIds.clear()
    this.gnomeChooser = undefined
    this.gnomeTree = undefined
    this.snapshotViews.clear()
    this.interactionWindows.clear()
    this.revisions.clear()
    this.observedControls = undefined
    this.sheet = undefined
  }

  /**
   * Only compare against a snapshot returned for this conversation and view.
   * The driver shares history across sessions, including its "latest" alias.
   */
  public resolveSnapshotBaseline(
    input: ToolExecutionContext,
    parameters: Record<string, unknown>,
    since: string
  ): void {
    const view = this.getSnapshotView(input, parameters)
    const baseline = since === LATEST_SNAPSHOT
      ? [...this.snapshotViews].findLast(([, key]) => key === view)?.[0]
      : since

    if (baseline && this.snapshotViews.get(baseline) === view) {
      parameters['since'] = baseline
    } else {
      delete parameters['since']
    }
  }

  /**
   * Retire the view and retain the image size for an exact native follow-up.
   */
  public async closeLive(): Promise<void> {
    const live = this.live
    this.live = undefined
    if (live) {
      this.lastLiveFrame = live.frame
      await live.close()
    }
  }

  /**
   * Translate model coordinates and observed drag handles to the original capture.
   */
  public mapCoordinatesToSource(
    input: ToolExecutionContext,
    action: string,
    parameters: Record<string, unknown>,
    runtime: ManagedComputerUseRuntime
  ): Record<string, unknown> {
    const fields = COMPUTER_USE_COORDINATE_FIELDS[action]
    if (!fields) {
      return parameters
    }

    const key = getVisualTransformKey(input, parameters)
    const transform = this.visualTransforms.get(key)
    if (input.functionName === COMPUTER_USE_DRAG_ELEMENTS_NAME && action === 'drag') {
      const { pid, window_id, from_element_token: from, to_element_token: to, ...extra } = parameters
      const points = this.revisions.get(key)?.dragPoints
      const source = hasText(from) && points?.get(from)
      const destination = hasText(to) && points?.get(to)
      if (!source || !destination || from === to || Object.keys(extra).length ||
          !runtime.revisionActions.has(action) || !transform || transform.sourceOffset) {
        throw new Error('No drag was sent. Observe this exact window with live=false, include_screenshot=true and no query. Use two distinct tokens from that full capture.')
      }
      // The normal dispatch path attaches this snapshot's UI revision.
      return { pid, window_id, from_x: source.x, from_y: source.y, to_x: destination.x, to_y: destination.y }
    }
    if (!transform) {
      if (fields.some((field) => typeof parameters[field] === 'number')) {
        throw new Error('These window coordinates have no matching screenshot. If you observed a desktop image, locate the control in that image and use its desktop pixels with target={kind:"desktop",display_id:"primary"}, without pid/window_id. Otherwise capture the window or use a current element token. A failed window capture does not prevent copying through the visible desktop; do not convert desktop pixels into guessed window coordinates.')
      }
      return parameters
    }

    // An open-only outline cell can acknowledge AX input without selecting
    // the row. Use its original pixels once, never a second click on retry.
    const token = parameters['element_token']
    if (action === 'click' && hasText(token) && transform.captureId && runtime.supportsCaptureId &&
        !transform.sourceOffset && parameters['action'] == null &&
        parameters['modifier'] == null && parameters['modifiers'] == null && (parameters['count'] ?? 1) === 1 &&
        (parameters['button'] ?? 'left') === 'left' && parameters['x'] == null && parameters['y'] == null) {
      const point = this.revisions.get(key)?.dragPoints?.get(token)
      if (point?.openCellCapture === transform.captureId) {
        const click = { ...parameters }
        delete click['element_token']
        return { ...click, x: point.x, y: point.y, capture_id: transform.captureId }
      }
    }
    const mappedParameters = { ...parameters }
    const hasPixels = fields.some((field) => typeof parameters[field] === 'number')
    // A capture is consumed atomically on pixel delivery. Keeping its ID
    // until the next observation lets the driver refuse a repeated stale click.
    if (hasPixels && (action === 'click' || action === 'type_text') && runtime.supportsCaptureId &&
        transform.captureId) {
      mappedParameters['capture_id'] = transform.captureId
    }
    for (const field of fields) {
      const value = mappedParameters[field]
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        continue
      }

      const axis = field.includes('x') ? 'x' : 'y'
      const size = transform.model[axis === 'x' ? 'width' : 'height']
      // Clamping a point outside the observed image can click a different
      // control. Menu-bar actions, for example, need a desktop observation.
      if (value < 0 || value >= size) {
        throw new Error(`Coordinate ${field}=${value} is outside this screenshot (0..${size - 1}). Observe the intended target; use a desktop screenshot and desktop target for controls outside the window.`)
      }

      mappedParameters[field] = mapComputerUseCoordinateToSource(
        value,
        field.includes('x') ? 'x' : 'y',
        transform
      ) + (transform.sourceOffset?.[axis] ?? 0)
    }

    return mappedParameters
  }

  /**
   * Bind the model image to its original capture and screen geometry.
   */
  public rememberVisualTransform(
    input: ToolExecutionContext,
    action: string,
    parameters: Record<string, unknown>,
    transform: ComputerUseImageTransform | null,
    state: Record<string, unknown> | null,
    compacted?: Record<string, unknown>
  ): void {
    if (action !== 'get_window_state' && action !== 'get_desktop_state') {
      return
    }
    if (!transform) {
      // A new tree without an image cannot validate an older image's geometry.
      this.visualTransforms.delete(getVisualTransformKey(input, parameters))
      return
    }

    if (hasText(state?.['capture_id'])) {
      transform.captureId = state['capture_id']
    }
    if (action === 'get_window_state') {
      transform.windowBounds = asRecord(state?.['window_bounds'] ?? compacted?.['window_bounds']) ?? undefined
    }
    this.visualTransforms.set(getVisualTransformKey(input, parameters), transform)
  }

  /**
   * Track the image used for exact post-action comparisons.
   */
  public rememberVisualStateId(
    input: ToolExecutionContext,
    action: string,
    parameters: Record<string, unknown>,
    visualStateId: string | null
  ): void {
    if (
      !visualStateId ||
      (action !== 'get_window_state' && action !== 'get_desktop_state')
    ) {
      return
    }
    this.visualStateIds.set(getVisualTransformKey(input, parameters), visualStateId)
  }

  /**
   * Accessibility rows are comparable only for the same window and walk limits.
   */
  public getSnapshotView(
    input: ToolExecutionContext,
    parameters: Record<string, unknown>
  ): string {
    return JSON.stringify([
      getVisualTransformKey(input, parameters),
      parameters['query'],
      parameters['max_elements'],
      parameters['max_depth']
    ])
  }

  /**
   * Keep only field geometry for the latest observation, never its text.
   */
  private rememberTextFields(
    input: ToolExecutionContext,
    parameters: Record<string, unknown>,
    elements: unknown[]
  ): void {
    const fields = new Map<string, Record<string, unknown> | null>()
    for (const item of elements) {
      const field = asRecord(item)
      if (field?.['role'] !== 'AXTextField' || !hasText(field['element_token'])) {
        continue
      }
      fields.set(field['element_token'], asRecord(field['frame']))
    }
    this.sheet = {
      window: getVisualTransformKey(input, parameters),
      savePanel: asRecord(elements[0])?.['automation_id'] === SAVE_PANEL_ID,
      openPanel: asRecord(elements[0])?.['automation_id'] === OPEN_PANEL_ID,
      fields
    }
  }

  /**
   * Keep the scope of each snapshot. Cua owns the rows and their expiry.
   */
  public async rememberSnapshot(
    input: ToolExecutionContext,
    parameters: Record<string, unknown>,
    state: Record<string, unknown>,
    driver: ComputerUseDriver
  ): Promise<Set<string> | undefined> {
    let destinations: Set<string> | undefined
    const id = state['snapshot_id']

    if (driver.desktopSetup === CuaDesktopSetupState.GnomeWindows && hasText(state['tree_markdown'])) {
      this.gnomeTree = {
        view: this.getSnapshotView(input, parameters),
        digest: createHash('sha256').update(state['tree_markdown']).digest('hex')
      }
    }

    // Markdown omits keyboard focus. Bind a unique focused control to
    // this snapshot before dropping the geometry and structured rows.
    if (Array.isArray(state['elements']) && !state['focused_element']) {
      const focused = state['elements'].filter(element => element?.focused === true)
      if (focused.length === 1) {
        const { element_token, label, role, value, enabled } = focused[0]
        state['focused_element'] = { element_token, label, role, value, enabled }
      } else if (!focused.length && process.platform === 'darwin' && !parameters['query'] &&
          isWindowId(state['pid']) && isWindowId(state['window_id']) && hasText(state['window_title']) &&
          state['elements'].some(element => element?.role === 'AXTextArea')) {
        const editor = await runAutomationScript(FOCUSED_EDITOR, [
          String(state['pid']), String(state['window_id']), state['window_title']
        ], input.signal).catch(() => '')
        input.signal?.throwIfAborted()
        if (editor) {
          state['focused_element'] = JSON.parse(editor)
        }
      }
    }
    if (Array.isArray(state['elements']) && hasText(state['tree_markdown']) && parameters['tree_format'] === 'markdown') {
      if (process.platform === 'darwin' && hasWindowTree(state, parameters)) {
        // Surface the matching batch at the point of use, before the long tree.
        // A sheet alone does not establish that saving is intended or authorized.
        const roles = new Set<unknown>()
        const tokens = new Set<string>()
        const withoutMenu = new Set<string>()
        const disabled = new Set<string>()
        let customActions = false
        const sheets = new Set<unknown>()
        const dropdowns: string[] = []
        const rowOwners = new Map<number, number>()
        const rowButtons: string[] = []
        for (const item of state['elements']) {
          const element = asRecord(item)
          roles.add(element?.['role'])
          // Hover-only buttons can appear on a different row from the requested item.
          // Carry the nearest row or cell through intermediate accessibility groups.
          const index = element?.['element_index']
          const parent = element?.['parent_index']
          if (typeof index === 'number' && rowButtons.length < MAX_ROW_BUTTON_HINTS) {
            if (element?.['role'] === 'AXRow' || element?.['role'] === 'AXCell') {
              rowOwners.set(index, index)
            } else if (typeof parent === 'number' && rowOwners.has(parent)) {
              const owner = rowOwners.get(parent)!
              rowOwners.set(index, owner)
              if (element?.['role'] === 'AXButton') {
                rowButtons.push(`[${index}] belongs to [${owner}]`)
              }
            }
          }
          // AX lists press, but the driver also accepts an exact option on the parent.
          if (element?.['role'] === 'AXPopUpButton' && element['enabled'] !== false &&
              hasText(element['element_token'])) {
            dropdowns.push(element['element_token'])
          }
          if (element?.['role'] === 'AXSheet') {
            sheets.add(element['automation_id'])
          }
          const actions = element?.['actions']
          if (element?.['enabled'] === false && hasText(element['element_token'])) {
            disabled.add(element['element_token'])
          }
          if (element?.['enabled'] !== false && Array.isArray(element?.['custom_actions']) &&
              element['custom_actions'].length && hasText(element['element_token'])) {
            customActions = true
          }
          if (hasText(element?.['element_token']) && Array.isArray(actions) &&
              !actions.some((action) => action === 'AXShowMenu' || action === 'show_menu')) {
            withoutMenu.add(element['element_token'])
          }
          if (hasText(element?.['element_token']) && Array.isArray(actions) && actions.length === 1 &&
              (actions[0] === 'AXOpen' || actions[0] === 'open') && !supportsSelection(state['elements'], element)) {
            tokens.add(element['element_token'])
          }
        }
        if (roles.has('AXMenu') && dropdowns.length && !sheets.size && !roles.has('AXPopover') &&
            state['truncated'] === false && !parameters['query'] && !state['tree_diff']) {
          const binding = this.revisions.get(getVisualTransformKey(input, parameters))
          if (binding && binding.snapshot === id) binding.popupChoices = getPopupChoices(state['elements'])
        }
        let popover: PopoverTokens | undefined
        if (roles.has('AXPopover') && !sheets.size && !state['truncated'] && !parameters['query']) {
          const binding = this.revisions.get(getVisualTransformKey(input, parameters))

          if (binding && binding.snapshot === id) {
            popover = getPopoverTokens(state['elements'])
            binding.popoverTokens = popover
            if (popover?.textFields.size) {
              state['popover_text_fields'] = [...popover.textFields]
            }
          }
        }
        this.observedControls = {
          window: getVisualTransformKey(input, parameters), openOnly: tokens, withoutMenu, disabled, customActions
        }
        if (asRecord(state['elements'][0])?.['role'] === 'AXSheet') {
          this.rememberTextFields(input, parameters, state['elements'])
          const name = state['elements'].map(asRecord).find((item) =>
            item?.['automation_id'] === SAVE_NAME_ID && item['role'] === 'AXTextField')
          if (name && this.sheet?.savePanel && hasText(name['value'])) {
            state['save_panel_filename'] = name['value']
          }
        }
        // A modal owns input even when the parent tree still exposes web controls.
        if (sheets.has(FOLDER_SHEET_ID)) {
          state['input_hint'] = 'Go to Folder is already open. Use its own frontmost sheet target and verify the path before Return.'
        } else if (sheets.has(OPEN_PANEL_ID)) {
          state['input_hint'] = 'For an authorized file choice, use act with this window target and open_path set to the full file path. Check the selected file before confirming Open separately.'
        } else if (asRecord(state['elements'][0])?.['automation_id'] === SAVE_PANEL_ID && roles.has('AXTextField')) {
          state['input_hint'] = `For an authorized Save or Export on the system file panel, call prepare_save(pid=${state['pid']}, window_id=${state['window_id']}, filename, directory) directly. It navigates to the folder for you, including ~/ paths. Verify the result before a separate authorized Save.`
        } else if (sheets.size) {
          state['input_hint'] = 'Inspect the frontmost sheet before interacting with its controls.'
        } else if (popover) {
          const fields = [...popover.pickers.values()]
          const times: string[] = []

          if (fields.length && driver.popoverTimes && isWindowId(state['pid'])) {
            const values = await driver.popoverTimes(state['pid'], fields, input.signal).catch(() => [])
            input.signal?.throwIfAborted()
            for (const [index, [token, picker]] of [...popover.pickers].entries()) {
              const value = values[index]

              if (value?.value && Number.isFinite(value.timestamp)) {
                Object.assign(picker, value)
                times.push(`${token}=${value.value}`)
              }
            }
          }
          state['input_hint'] = 'Check the item shown in the popover before editing. Use this window target for its controls.' +
            (popover.cancel ? ` To dismiss an unintended popover, use click with element_token="${popover.cancel}" and action="cancel" alone. Observe the result before continuing.` : '') +
            (popover.textFields.size ? ' Replace an AXTextField directly with set_value and its element_token.' : '') +
            (times.length ? ` Local picker values: ${times.join(', ')}. Use set_value with YYYY-MM-DD or HH:mm on one matching token per act. Recheck related fields after each change, use fresh tokens and verify all requested values including any alerts.` : '')
        } else if (roles.has('AXWebArea') && asRecord(state['capture_coverage'])?.['browser_chrome']) {
          state['input_hint'] = 'For web page controls use browser inspect directly when available. Match the intended tab. Use native input for browser chrome and system dialogs.'
        } else if (roles.has('AXOutline') || roles.has('AXTable')) {
          // An open-only cell may expose its title through a static child.
          if (tokens.size) {
            destinations = new Set(state['elements'].map(asRecord).filter((item) =>
              tokens.has(String(item?.['element_token'])) || item?.['role'] === 'AXStaticText'
            ).flatMap((item) => [item?.['label'], item?.['value']]).filter(hasText))
          }
          const rowHint = rowButtons.length
            ? `For buttons, ${rowButtons.join(', ')}. For another item, use its own token and a listed custom_actions name as the click action. `
            : ''
          // A fresh capture replaces every token. Do not ask for another once
          // the driver has supplied drag points for this snapshot.
          const capture = this.revisions.get(getVisualTransformKey(input, parameters))
          const dragHint = capture && capture.snapshot === id && (capture.dragPoints?.size ?? 0) >= 2
            ? 'For a move, use drag_elements now with both visible items from this snapshot. '
            : 'For a move, observe this window with live=false, include_screenshot=true and no query, then use drag_elements with both fresh tokens. '
          state['input_hint'] = dragHint + rowHint + 'For navigation prefer invoke_menu with the matching path from menu_paths, this pid and window_id, and wait_for_title set to the destination. Check the destination title before reading its contents. Open-only cells do not support press.'
        } else if (customActions && !roles.has('AXTextArea') && !roles.has('AXPopUpButton')) {
          state['input_hint'] = 'Check existing values before adding another item. Skip enabled=false controls. For a requested custom_actions operation, use click with the enabled item’s current element_token and parameters.action set to the exact listed name. A right-click requests a menu instead.'
        } else if (roles.has('AXTextArea')) {
          state['input_hint'] = 'For an authorized edit and save in this focused editor, use one act with two steps (type_text then the Save hotkey) if no check is needed between them. Inspect the resulting dialog before further input.'
        } else if (hasOnlyWindowChrome(state)) {
          state['input_hint'] = 'Only window controls and menus are accessible. Use a known shortcut or locate the control in the current screenshot. For a visible text field use focus={x,y} with steps=[{text:"…"}]. If content is still loading, observe again before acting.'
        } else if (roles.has('AXButton') || roles.has('AXPopUpButton')) {
          const display = roles.has('AXButton') && state['truncated'] === false && !parameters['query'] && !state['tree_diff']
            ? numericDisplay(state['elements'], state['observations']) : undefined
          if (display) {
            state['numeric_display'] = display
            state['input_hint'] = 'Use press_buttons with all labels in order. For a number-only answer, set finish_if_number to the expected result. The device will check it against the changed display.'
          } else if (roles.has('AXPopUpButton')) {
            const target = dropdowns.length === 1 ? dropdowns[0] : 'the matching AXPopUpButton token'
            state['input_hint'] = `For a known dropdown option, use act with set_value on ${target} directly, even when only press is listed. Open the menu only to discover unknown options. A matching returned value confirms the change.`
          } else {
            state['input_hint'] = 'Use press_buttons for a known sequence of button labels. Include repeated labels in order and verify the final result.'
          }
        }
      }
      // The extra geometry is local evidence. Preserve the compact model view.
      delete state['elements']
      delete state['observations']
      state['tree_format'] = 'markdown'
    }
    if (hasText(id) && hasWindowTree(state, parameters)) {
      this.snapshotViews.set(id, this.getSnapshotView(input, parameters))
    }
    return destinations
  }

  /**
   * A rejected capture cannot justify reusing older coordinates or hashes.
   */
  public forgetVisualState(
    input: ToolExecutionContext,
    parameters: Record<string, unknown>
  ): void {
    const key = getVisualTransformKey(input, parameters)
    this.visualTransforms.delete(key)
    this.visualStateIds.delete(key)
  }
}
