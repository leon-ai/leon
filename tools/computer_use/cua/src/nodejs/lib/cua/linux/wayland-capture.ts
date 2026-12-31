import { inflateSync } from 'node:zlib'

import { execa } from 'execa'

import {
  COMPUTER_USE_CAPTURE_ACTIONS, COMPUTER_USE_COORDINATE_FIELDS, COMPUTER_USE_VISUAL_STATE_LIMIT,
  COMPUTER_USE_SCREEN_CAPTURE_ACTIONS, CUA_BACKGROUND_DELIVERY_MODE, CUA_GNOME_CAPTURE_UNAVAILABLE,
  CUA_SURFACE_IDENTITY_UNPROVEN, CUA_WINDOW_CAPTURE_OCCLUDED_ERROR_CODE
} from '../../constants'
import { gnomeControls } from './gnome/controls'
import { CuaDesktopSetupState } from './desktop-setup'
import { TextFocusError } from '../../runtime/cua-runtime-recovery'
import { getFfmpegBinaryPath } from '../../ffmpeg'
import type { ComputerUseDriver, CuaToolResult } from '../../types'
import { asRecord, hasCuaError, hasText, hasWindowTree, parseJsonRecord, readPngDimensions } from '../../utils'

const DISPLAY_SERVICE = 'org.gnome.Mutter.DisplayConfig'
const DISPLAY_PATH = '/org/gnome/Mutter/DisplayConfig'
const COMMAND_TIMEOUT_MS = 5_000
const IMAGE_BUFFER_LIMIT = 32 * 1_024 * 1_024
const PNG_CHUNK_START = 8
const PNG_CHUNK_OVERHEAD = 12
const PNG_RGBA = 6
const PNG_RGBA_BYTES = 4
const FOCUS_RESTORE_FAILURE = 'the input was sent, but the prior focus could not be restored'
const WINDOW_IDENTITY_UNPROVEN = 'accessibility_window_identity_unproven'
const WINDOW_INPUT_HINT = 'No element tokens are available. Never use visual_state_id or a previous row as a token.'
const MENU_INPUT_HINT = 'The dropdown is open. A highlight or preview is not a selection. Use act with one click by exact name and role "menu item". Verify the closed dropdown value before reporting completion.'
const LOGICAL_LAYOUT_MODE = 1
const X11_WINDOWS_ONLY = 'x11_windows_only'
// Only activation actions can take the SDK's AT-SPI click route. A passive
// row can otherwise fall through to X11, which cannot address a Wayland window.
const ACTIVATION_ACTIONS = new Set([
  'click', 'clickancestor', 'activate', 'press', 'invoke', 'toggle', 'open', 'jump', 'dodefault'
])
const TEXT_ROLES = new Set([
  'entry', 'text', 'text box', 'document text', 'paragraph', 'editable text', 'combo box'
])
const CHECKABLE_ROLES = new Set(['check box', 'checkbox', 'radio button', 'toggle button'])
const ACCESSIBILITY_ACTIONS = new Set([
  'start_session', 'end_session', 'list_apps', 'list_windows', 'launch_app'
])
const ACCESSIBILITY_ONLY = 'I can only inspect accessibility controls or use a current control token on this GNOME session.'
const UNAVAILABLE_TREE = 'I could not verify accessibility controls for this window. Check whether the app exposes its interface to assistive technology.'

interface Rectangle { x: number, y: number, width: number, height: number }

interface TextField {
  identity: string
  frame: Rectangle | null
}

/**
 * GNOME can supply only a screen-space accessibility frame. Map it to the
 * window capture before matching clicks, including downsized screenshots.
 */
function textFieldFrame(
  element: Record<string, unknown>,
  state: Record<string, unknown>
): Rectangle | null {
  const pixels = asRecord(element['screenshot_frame'])
  const frame = pixels ?? asRecord(element['frame'])
  const bounds = asRecord(state['window_bounds'])
  const originX = pixels ? 0 : bounds?.['x']
  const originY = pixels ? 0 : bounds?.['y']
  const scale = pixels ? 1 : state['frame_scale'] ?? 1

  if (!frame || typeof originX !== 'number' || typeof originY !== 'number' ||
      typeof scale !== 'number' || scale <= 0) {
    return null
  }

  const { x, y, w, h } = frame
  if (typeof x !== 'number' || typeof y !== 'number' ||
      typeof w !== 'number' || typeof h !== 'number') {
    return null
  }

  return {
    x: (x - originX) * scale,
    y: (y - originY) * scale,
    width: w * scale,
    height: h * scale
  }
}

/**
 * Clicks use the original screenshot pixels, even after a model preview or crop.
 * Overlapping fields cannot establish a unique keyboard destination.
 */
function clickedTextField(
  fields: Map<string, TextField>,
  args: Record<string, unknown>
): string | null {
  const { element_token, x, y } = args
  if (hasText(element_token)) {
    return fields.get(element_token)?.identity ?? null
  }
  if (typeof x !== 'number' || typeof y !== 'number') {
    return null
  }

  let match: string | null = null
  for (const { identity, frame } of fields.values()) {
    if (!frame || x < frame.x || y < frame.y ||
        x >= frame.x + frame.width || y >= frame.y + frame.height) {
      continue
    }
    if (match !== null) {
      return null
    }
    match = identity
  }

  return match
}

/**
 * Match the driver's activation verbs, including GTK's namespaced actions.
 */
function canActivate(element: Record<string, unknown>): boolean {
  const actions = element['actions']
  const role = element['role']

  return element['enabled'] !== false && Array.isArray(actions) && actions.some((action) => {
    const verb = hasText(action) ? action.split('.').at(-1)?.toLowerCase() : undefined

    return !!verb && (ACTIVATION_ACTIONS.has(verb) ||
      ((verb === 'check' || verb === 'uncheck') && hasText(role) && CHECKABLE_ROLES.has(role)))
  })
}

/**
 * Cua returns non-interlaced 8-bit PNGs. For a fully transparent RGBA
 * frame every filtered alpha byte is zero, since all PNG predictors
 * use only preceding values of the same channel. Opaque black is valid.
 */
export function isTransparentWindow(image: Buffer): boolean {
  const { width, height } = readPngDimensions(image)
  if (image[25] !== PNG_RGBA) {
    return false
  }

  const stride = width * PNG_RGBA_BYTES + 1
  const size = stride * height
  if (image[24] !== 8 || image[28] !== 0 || !width || !height || size > IMAGE_BUFFER_LIMIT) {
    throw new Error('Unsupported GNOME window image.')
  }

  const chunks: Buffer[] = []
  let offset = PNG_CHUNK_START
  while (offset + PNG_CHUNK_OVERHEAD <= image.length) {
    const length = image.readUInt32BE(offset)
    if (image.toString('ascii', offset + 4, offset + 8) === 'IDAT') {
      chunks.push(image.subarray(offset + 8, offset + 8 + length))
    }
    offset += length + PNG_CHUNK_OVERHEAD
  }
  const pixels = inflateSync(Buffer.concat(chunks), { maxOutputLength: size })
  if (pixels.length !== size) {
    throw new Error('Incomplete GNOME window image.')
  }

  for (let row = 0; row < size; row += stride) {
    for (let alpha = row + PNG_RGBA_BYTES; alpha < row + stride; alpha += PNG_RGBA_BYTES) {
      if (pixels[alpha] !== 0) {
        return false
      }
    }
  }
  return true
}

export interface GnomeCaptureLayout {
  width: number
  height: number
  serial: number
  unscaledSingleMonitor: boolean
}

/**
 * Reads logical stage dimensions from Mutter's typed D-Bus response.
 */
export function parseGnomeCaptureLayout(response: unknown): GnomeCaptureLayout {
  const data = asRecord(response)?.['data'] as unknown[] | undefined
  const monitors = data?.[1] as unknown[][] | undefined
  const logicalMonitors = data?.[2] as unknown[][] | undefined
  const properties = asRecord(data?.[3])
  if (!monitors?.length || !logicalMonitors?.length ||
      asRecord(properties?.['layout-mode'])?.['data'] !== LOGICAL_LAYOUT_MODE) {
    throw new Error('Cannot establish GNOME logical display coordinates.')
  }
  let width = 0
  let height = 0
  for (const logical of logicalMonitors) {
    const [x, y, scale, rotation, , outputs] = logical as [number, number, number, number, boolean, string[][]]
    const monitor = monitors.find((entry) => JSON.stringify(entry[0]) === JSON.stringify(outputs?.[0]))
    const modes = monitor?.[1] as unknown[][] | undefined
    const mode = modes?.find((entry) => asRecord(asRecord(entry.at(-1))?.['is-current'])?.['data'] === true)
    const physicalWidth = Number(mode?.[1])
    const physicalHeight = Number(mode?.[2])
    if (![x, y, scale, physicalWidth, physicalHeight, rotation].every(Number.isFinite) ||
        x < 0 || y < 0 || scale <= 0 || physicalWidth <= 0 || physicalHeight <= 0) {
      throw new Error('GNOME returned invalid display geometry.')
    }
    // Odd Mutter transforms rotate the output through 90 or 270 degrees.
    width = Math.max(width, x + Math.round((rotation % 2 ? physicalHeight : physicalWidth) / scale))
    height = Math.max(height, y + Math.round((rotation % 2 ? physicalWidth : physicalHeight) / scale))
  }
  const [x, y, scale, rotation, , outputs] = logicalMonitors[0]!

  return {
    width, height, serial: Number(data?.[0]),
    unscaledSingleMonitor: logicalMonitors.length === 1 && Array.isArray(outputs) && outputs.length === 1 &&
      x === 0 && y === 0 && scale === 1 && rotation === 0
  }
}

async function readLayout(): Promise<GnomeCaptureLayout> {
  const result = await execa('busctl', [
    '--user', '--json=short', 'call', DISPLAY_SERVICE, DISPLAY_PATH,
    DISPLAY_SERVICE, 'GetCurrentState'
  ], { timeout: COMMAND_TIMEOUT_MS })
  return parseGnomeCaptureLayout(JSON.parse(result.stdout))
}

/**
 * Keeps desktop screenshot pixels in the compositor's input coordinate space.
 */
export async function normalizeGnomeCapture(
  image: Buffer,
  layout: GnomeCaptureLayout,
  crop?: Rectangle,
  output?: Pick<Rectangle, 'width' | 'height'>
): Promise<Buffer> {
  const { width, height } = readPngDimensions(image)

  // A non-uniform stage cannot be safely interpreted as one coordinate plane.
  if (Math.abs(width / layout.width - height / layout.height) > 1 / Math.min(layout.width, layout.height)) {
    throw new Error('GNOME capture does not match the current display layout. Observe again.')
  }
  const needsScale = width !== layout.width || height !== layout.height
  if (!needsScale && !crop && !output) {
    return image
  }

  const binary = await getFfmpegBinaryPath()
  const filters = [
    ...(needsScale ? [`scale=${layout.width}:${layout.height}:flags=lanczos`] : []),
    ...(crop ? [`crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}:exact=1`] : []),
    ...(output && (output.width !== crop?.width || output.height !== crop?.height)
      ? [`scale=${output.width}:${output.height}:flags=lanczos`] : [])
  ]
  const result = await execa(binary, [
    '-hide_banner', '-loglevel', 'error', '-i', 'pipe:0',
    '-vf', filters.join(','),
    '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'png', 'pipe:1'
  ], {
    input: image,
    encoding: 'buffer',
    maxBuffer: IMAGE_BUFFER_LIMIT,
    timeout: COMMAND_TIMEOUT_MS
  })

  return Buffer.from(result.stdout)
}

/**
 * Checks GNOME frame identity and protects pixel input across layout changes.
 */
export class CuaWaylandCaptureAdapter implements ComputerUseDriver {
  public readonly setAgentCursor?: NonNullable<ComputerUseDriver['setAgentCursor']>
  private readonly observedLayouts = new Map<string, GnomeCaptureLayout>()
  private readonly windowSnapshots = new Map<string, {
    id: string
    clickable: Set<string>
    fields: Map<string, TextField>
    clicked?: string | null
    scope: Record<string, unknown>
    focused?: string | undefined
  }>()

  public constructor(
    private readonly driver: ComputerUseDriver,
    private readonly getLayout = readLayout,
    public readonly desktopSetup = CuaDesktopSetupState.Gnome
  ) {
    if ((desktopSetup === CuaDesktopSetupState.Gnome || desktopSetup === CuaDesktopSetupState.GnomeLive) &&
        driver.setAgentCursor) {
      this.setAgentCursor = driver.setAgentCursor.bind(driver)
    }
  }

  public isAvailable(): boolean { return this.driver.isAvailable() }
  public listToolsJson(): Promise<string> { return this.driver.listToolsJson() }
  public shutdown(): Promise<void> {
    this.observedLayouts.clear()
    this.windowSnapshots.clear()
    return this.driver.shutdown()
  }
  public uniffiDestroy(): void { this.driver.uniffiDestroy() }

  /**
   * Keep discovery and exact accessibility reads available without invoking
   * a screenshot, a cursor overlay or input bound only to desktop focus.
   */
  private async accessibilityCall(
    name: string,
    args: Record<string, unknown>,
    argumentsJson: string
  ): Promise<CuaToolResult> {
    const treeRequest = name === 'get_window_state' && args['include_screenshot'] !== true &&
      args['screenshot_out_file'] === undefined && args['include_accessibility_tree'] !== false

    if (treeRequest) {
      const result = await this.driver.callTool(name, JSON.stringify({
        ...args, include_screenshot: false
      }))
      const state = parseJsonRecord(result.structuredJson) ?? parseJsonRecord(result.rawJson)

      if (hasCuaError(result)) {
        return result
      }
      if (!result.degraded && hasWindowTree(state, args)) {
        return result
      }
    } else {
      const pixel = COMPUTER_USE_COORDINATE_FIELDS[name]?.some((key) => args[key] != null)
      const semantic = (name === 'click' || name === 'set_value') &&
        hasText(args['element_token']) && !pixel

      // The host usually requests foreground delivery. Without a compositor
      // focus proof the driver must use only the token's accessibility action.
      if (semantic && args['delivery_mode'] !== undefined) {
        return this.driver.callTool(name, JSON.stringify({
          ...args, delivery_mode: CUA_BACKGROUND_DELIVERY_MODE
        }))
      }
      if (semantic || ACCESSIBILITY_ACTIONS.has(name)) {
        return this.driver.callTool(name, argumentsJson)
      }
    }

    const text = treeRequest ? UNAVAILABLE_TREE : ACCESSIBILITY_ONLY

    return {
      isError: true, errorCode: CUA_GNOME_CAPTURE_UNAVAILABLE, text,
      rawJson: JSON.stringify({ text }), degraded: true, images: []
    }
  }

  /**
   * Recheck the keyboard destination immediately before untargeted keystrokes.
   * Focus can move while a decision is being made or after a pointer click.
   */
  public async verifyTextFocus(parameters: Record<string, unknown>): Promise<void> {
    if (this.desktopSetup !== CuaDesktopSetupState.GnomeWindows) {
      return
    }
    const target = asRecord(parameters['target']) ?? parameters
    const { pid, window_id } = target
    const { session } = parameters
    const key = JSON.stringify([session, pid, window_id])
    const prior = this.windowSnapshots.get(key)

    // A batch can click and type without an intervening observation. Never
    // fall back to the old focus when the click had no identifiable target.
    const expected = prior?.clicked !== undefined ? prior.clicked : prior?.focused
    if (!prior || expected === null) {
      throw new TextFocusError()
    }

    // A filtered observation can reach fields beyond the default tree budget.
    // Repeat that walk for this window only, and still require fresh focus.
    const args = {
      ...prior.scope, session, pid, window_id, tree_format: 'elements', include_screenshot: false
    }
    const result = await this.windowCall('get_window_state', args, JSON.stringify(args))
    const current = this.windowSnapshots.get(key)

    if (hasCuaError(result) || !current?.focused || (expected && current.focused !== expected)) {
      // A private check must never authorize a retry against the wrong field.
      this.windowSnapshots.delete(key)
      throw new TextFocusError()
    }
  }

  /**
   * Only the SDK's current window-scoped snapshot can authorize tokens.
   * Application-wide rows and PNG hashes do not identify controls.
   */
  private async windowCall(name: string, args: Record<string, unknown>, argumentsJson: string): Promise<CuaToolResult> {
    const target = asRecord(args['target']) ?? args
    const key = JSON.stringify([args['session'], target['pid'], target['window_id']])
    const snapshot = this.windowSnapshots.get(key)
    for (const field of ['element_token', 'from_element_token', 'to_element_token']) {
      const token = args[field]
      if (hasText(token) && (!snapshot || !token.startsWith(snapshot.id + ':'))) {
        throw new Error('This token does not belong to the latest window observation. Use the exact control name or observe again. No input was sent.')
      }
      if (name === 'click' && hasText(token) && !snapshot?.clickable.has(token)) {
        throw new Error('This control has no verified accessibility click. Use focus={x,y} on its visible position in the latest window screenshot. No input was sent.')
      }
    }
    if (name === 'end_session') {
      this.windowSnapshots.clear()
    }
    if (name === 'get_window_state') {
      this.windowSnapshots.delete(key)
    }

    // Inspect structured actions from the same snapshot as the visible rows.
    const markdown = name === 'get_window_state' && args['include_accessibility_tree'] !== false &&
      (args['tree_format'] ?? 'markdown') === 'markdown'
    const result = await this.driver.callTool(
      name,
      markdown ? JSON.stringify({ ...args, tree_format: 'both' }) : argumentsJson
    )
    if (name === 'click' && snapshot && !hasCuaError(result)) {
      snapshot.clicked = clickedTextField(snapshot.fields, args)
    }

    // Cua distinguishes a completed delivery with failed cleanup from a
    // failed delivery. Only the former can safely advance to observation.
    if (COMPUTER_USE_CAPTURE_ACTIONS.has(name) && hasCuaError(result) &&
        result.text === FOCUS_RESTORE_FAILURE) {
      const receipt = {
        input_sent: true, focus_restored: false, effect: 'unverifiable',
        summary: 'I sent the input but could not restore the previous focus. Inspect the active window before continuing. Do not resend the input.'
      }
      return {
        isError: false, text: receipt.summary, images: [], degraded: false,
        structuredJson: JSON.stringify(receipt), rawJson: JSON.stringify(receipt)
      }
    }
    if (name !== 'get_window_state' || hasCuaError(result)) {
      return result
    }

    const state = parseJsonRecord(result.structuredJson)
    if (!state || state['pid'] !== target['pid'] || state['window_id'] !== target['window_id']) {
      return result
    }
    if (hasText(state['degraded_reason']) && state['degraded_reason'].startsWith(WINDOW_IDENTITY_UNPROVEN)) {
      // Never offer sibling windows' controls, even as numbered Markdown.
      delete state['snapshot_id']
      delete state['tree_markdown']
      delete state['tree_diff']
      delete state['observations']
      delete state['focused_element']
      const frame = asRecord(await gnomeControls(state).catch(() => null))
      const controls = frame?.['controls']
      const dropdowns = frame?.['dropdowns']
      if (Array.isArray(dropdowns) && dropdowns.length) {
        state['gnome_dropdowns'] = dropdowns
      }
      const query = hasText(args['query']) ? args['query'].toLowerCase() : ''
      const elements = Array.isArray(controls) ? controls.filter((control) =>
        hasText(control?.label) && control.label.toLowerCase().includes(query)
      ).map(({ label, role, dropdown }) => ({
        label, role, actions: ['click'], gnome_frame_title: state['window_title'], dropdown
      })) : []
      state['elements'] = elements
      state['elements_complete'] = false
      state['element_count'] = elements.length
      state['total_element_count'] = elements.length
      state['returned_element_count'] = elements.length
      state['tree_format'] = 'elements'
      state['input_hint'] = elements.length
        ? 'Only the listed controls were verified in the focused window. Click by exact name. ' + WINDOW_INPUT_HINT
        : WINDOW_INPUT_HINT
      if (Array.isArray(dropdowns) && dropdowns.some((item) => item.expanded)) {
        state['input_hint'] = MENU_INPUT_HINT
        state['selection_pending'] = true
      }
      return { ...result, text: '', structuredJson: JSON.stringify(state), rawJson: JSON.stringify(state) }
    }
    if (!result.degraded && hasText(state['snapshot_id']) && !state['degraded']) {
      if (this.windowSnapshots.size >= COMPUTER_USE_VISUAL_STATE_LIMIT) {
        this.windowSnapshots.delete(this.windowSnapshots.keys().next().value!)
      }
      const elements = Array.isArray(state['elements']) ? state['elements'] : []
      const clickable = new Set<string>()
      const fields = new Map<string, TextField>()
      const focused: string[] = []
      for (const element of elements) {
        if (hasText(element?.element_token) && element.enabled !== false && TEXT_ROLES.has(element.role)) {
          // Snapshot IDs change on every read. Compare field identity without
          // retaining its contents or requiring the same caret position.
          const identity = JSON.stringify([element.role, element.label, element.automation_id, element.frame])
          fields.set(element.element_token, {
            identity, frame: textFieldFrame(element, state)
          })
          if (element.focused === true) {
            focused.push(identity)
          }
        }
        if (hasText(element?.element_token) && canActivate(element)) {
          clickable.add(element.element_token)
        }
      }
      const scope: Record<string, unknown> = {}
      for (const field of ['query', 'max_depth', 'max_elements']) {
        if (args[field] !== undefined) {
          scope[field] = args[field]
        }
      }
      this.windowSnapshots.set(key, {
        scope,
        id: state['snapshot_id'], clickable, fields,
        focused: focused.length === 1 ? focused[0] : undefined
      })
    }
    if (markdown && hasText(state['tree_markdown'])) {
      delete state['elements']
      state['tree_format'] = 'markdown'
      if (result.images.length && !state['input_hint']) {
        state['input_hint'] = 'Use a token only for a control with an activation action. For passive rows or scroll-only items, use focus={x,y} on the visible control in this window image.'
      }
      const json = JSON.stringify(state)
      return { ...result, structuredJson: json, rawJson: json }
    }
    return result
  }

  public async callTool(name: string, argumentsJson: string): Promise<CuaToolResult> {
    const args = parseJsonRecord(argumentsJson) || {}

    if (this.desktopSetup === CuaDesktopSetupState.AccessibilityOnly) {
      return this.accessibilityCall(name, args, argumentsJson)
    }

    const windowOnly = this.desktopSetup === CuaDesktopSetupState.GnomeWindows
    const invoke = (): Promise<CuaToolResult> => windowOnly
      ? this.windowCall(name, args, argumentsJson)
      : this.driver.callTool(name, argumentsJson)
    if (windowOnly && (name === 'get_desktop_state' || name === 'start_recording' ||
        name === 'hover' || name === 'health_report' || args['scope'] === 'desktop' ||
        asRecord(args['target'])?.['kind'] === 'desktop')) {
      const text = 'I can inspect individual GNOME windows only. Use observe with an exact window target.'
      return {
        isError: true, errorCode: 'window_required', text,
        rawJson: JSON.stringify({ text }), degraded: false, images: []
      }
    }

    if (name === 'get_window_state' && args['include_screenshot'] === false &&
        args['screenshot_out_file'] === undefined) {
      return invoke()
    }

    const session = String(args['session'] || '')
    if (!COMPUTER_USE_SCREEN_CAPTURE_ACTIONS.has(name)) {
      const previous = this.observedLayouts.get(session)
      const hasPixels = COMPUTER_USE_COORDINATE_FIELDS[name]?.some((key) => typeof args[key] === 'number')
      if (previous && hasPixels && JSON.stringify(await this.getLayout()) !== JSON.stringify(previous)) {
        throw new Error('The display layout changed since the last screenshot. Observe again before input.')
      }
      if (name === 'end_session') {
        this.observedLayouts.delete(session)
      }
      return invoke()
    }

    const layout = await this.getLayout()
    const result = await invoke()
    if (hasCuaError(result) || !result.images.length) return result

    const state = parseJsonRecord(result.structuredJson)
    if (!state) throw new Error('Cua capture has no coordinate metadata.')

    const image = result.images.at(-1)!
    if (windowOnly && isTransparentWindow(Buffer.from(image.dataBase64, 'base64'))) {
      const failure = {
        code: CUA_SURFACE_IDENTITY_UNPROVEN,
        reason: 'GNOME returned a fully transparent window. I cannot use these pixels. Use a verified named control or a keyboard shortcut.'
      }
      state['screenshot_frame_valid'] = false
      state['screenshot_error'] = failure
      return {
        ...result, text: failure.reason, images: [],
        structuredJson: JSON.stringify(state), rawJson: JSON.stringify(state)
      }
    }
    // With an actor-capable helper the SDK already returns a logical
    // window frame. Keep those pixels on scaled and mixed-DPI displays.
    const windowFrame = name === 'get_window_state' && state['coordinate_frame'] === 'window' &&
      state['screenshot_frame_valid'] === true && hasText(state['capture_id'])
    const needsDesktopCrop = !windowOnly && name !== 'get_desktop_state' && !windowFrame && !layout.unscaledSingleMonitor
    let desktop = result
    let crop: Rectangle | undefined

    if (name === 'get_window_state') {
      const pid = state['pid']
      const windowId = state['window_id']
      if (state['screenshot_frame_valid'] === false) {
        return { ...result, images: [] }
      }
      if (!Number.isInteger(pid) || !Number.isInteger(windowId) ||
          (args['pid'] !== undefined && args['pid'] !== pid) ||
          (args['window_id'] !== undefined && args['window_id'] !== windowId)) {
        throw new Error('Cua did not establish the requested window identity. Observe it again.')
      }

      if (needsDesktopCrop) {
        desktop = await this.driver.callTool('get_desktop_state', JSON.stringify({ session: args['session'] }))
        if (hasCuaError(desktop)) {
          return desktop
        }

        // A composite of X11 windows can show another app under the requested
        // Wayland window at precisely the bounds we would otherwise crop.
        const desktopState = parseJsonRecord(desktop.structuredJson) ?? parseJsonRecord(desktop.rawJson)
        if (desktopState?.['capture_coverage'] === X11_WINDOWS_ONLY) {
          throw new Error('I can only see X11 windows in this desktop capture. Inspect the target with include_screenshot=false.')
        }
      }

      const windowsResult = await this.driver.callTool('list_windows', JSON.stringify({ session: args['session'] }))
      if (hasCuaError(windowsResult)) return windowsResult

      const windows = parseJsonRecord(windowsResult.structuredJson)?.['windows'] as Record<string, unknown>[] | undefined
      const window = windows?.find((entry) => entry['window_id'] === windowId && entry['pid'] === pid)
      const currentBounds = asRecord(window?.['bounds'])
      const expectedBounds = asRecord(state['window_bounds'])
      if (!currentBounds || window?.['is_on_screen'] !== true ||
          ['x', 'y', 'width', 'height'].some((key) =>
            !Number.isInteger(currentBounds[key]) || expectedBounds?.[key as keyof Rectangle] !== currentBounds[key]
          )) {
        throw new Error('The window moved or became unavailable during capture. Observe it again.')
      }
      const frame = {
        x: Number(currentBounds['x']), y: Number(currentBounds['y']),
        width: Number(currentBounds['width']), height: Number(currentBounds['height'])
      }
      if (frame.x < 0 || frame.y < 0 || frame.width <= 0 || frame.height <= 0 ||
          frame.x + frame.width > layout.width || frame.y + frame.height > layout.height) {
        throw new Error('The window is partly outside the captured desktop. Move it fully on screen and observe again.')
      }

      // Older WinRects helpers let Cua crop the stage, where a covering
      // window can appear even when Cua reports valid frame metadata.
      const overlapping = windows?.filter((entry) => {
        if (entry === window || entry['is_on_screen'] !== true) return false
        const other = asRecord(entry['bounds'])
        if (!other) return true
        const overlaps = Number(other['x']) < frame.x + frame.width &&
          Number(other['x']) + Number(other['width']) > frame.x &&
          Number(other['y']) < frame.y + frame.height &&
          Number(other['y']) + Number(other['height']) > frame.y
        return overlaps && (typeof entry['z_index'] !== 'number' ||
          typeof window?.['z_index'] !== 'number' || entry['z_index'] > window['z_index'])
      }) || []
      if (overlapping.length && !(windowOnly && windowFrame)) {
        const failure = {
          code: CUA_WINDOW_CAPTURE_OCCLUDED_ERROR_CODE,
          detail: 'Another window covers this GNOME desktop crop. It cannot be presented as an image of the requested window.',
          pid, window_id: windowId,
          covering_windows: overlapping.map((entry) => ({
            pid: entry['pid'], window_id: entry['window_id'], title: entry['title']
          }))
        }
        return {
          ...result, images: [], isError: true, errorCode: failure.code,
          text: failure.detail, structuredJson: JSON.stringify(failure), rawJson: JSON.stringify(failure)
        }
      }

      const { width, height } = readPngDimensions(Buffer.from(image.dataBase64, 'base64'))
      const scale = state['frame_scale'] ?? 1
      // The backend can round the resized dimensions to whole pixels.
      if (state['screenshot_frame_valid'] !== true ||
          width !== state['screenshot_width'] || height !== state['screenshot_height'] ||
          typeof scale !== 'number' || !Number.isFinite(scale) || scale <= 0 || scale > 1 ||
          Math.abs(width - frame.width * scale) >= 1 || Math.abs(height - frame.height * scale) >= 1) {
        throw new Error('Cua capture does not match the logical window frame. Observe it again.')
      }
      crop = frame
    }

    const current = await this.getLayout()
    if (JSON.stringify(current) !== JSON.stringify(layout)) {
      throw new Error('The display layout changed during capture. Observe again.')
    }

    let capture = result
    if (name === 'get_desktop_state' || needsDesktopCrop) {
      const desktopImage = desktop.images.at(-1)
      if (!desktopImage) {
        throw new Error('Cua returned no desktop image for capture.')
      }
      const output = crop ? {
        width: Number(state['screenshot_width']),
        height: Number(state['screenshot_height'])
      } : undefined
      const png = await normalizeGnomeCapture(
        Buffer.from(desktopImage.dataBase64, 'base64'), layout, crop, output
      )
      const corrected = {
        ...state,
        ...(crop ? {} : {
          screen_width: layout.width, screen_height: layout.height,
          screenshot_width: layout.width, screenshot_height: layout.height, scale_factor: 1
        }),
        screenshot_mime_type: 'image/png'
      }
      capture = {
        ...result, text: '',
        images: [{ dataBase64: png.toString('base64'), mimeType: 'image/png' }],
        structuredJson: JSON.stringify(corrected), rawJson: JSON.stringify(corrected)
      }
    }

    this.observedLayouts.set(session, current)
    return capture
  }
}
