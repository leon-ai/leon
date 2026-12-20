import { ComputerUseTextInputMethod, ComputerUseTextInputMode, ComputerUseZoomPurpose, NativePointerMode } from './types'
import type { CuaExecutionContext as ToolExecutionContext,
  CapturedComputerUseState,
  ComputerUseDriver,
  ComputerUseDriverFactory,
  ComputerUseImageTransform,
  ComputerUseActivityOverlayResolver,
  ComputerUseSetOfMarkAnnotation,
  ComputerUseSetOfMarkModeResolver,
  CuaToolResult,
  ManagedComputerUseRuntime,
  PreferredApplicationsResolver,
  SheetFocus
} from './types'
import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

import type { ToolRuntimeResult } from '@sdk/tool-runtime-types'
import { LogHelper } from '@/helpers/log-helper'

import { panelOutputPath, watchPanelOutput } from './file-panel-output'
import { ComputerUseArtifactStore } from './computer-use-artifact-store'
import { findGnomeFileChooser, openLinuxFolder, hasPortalRequest } from './cua/linux/gnome/folder'
import { clickGnomeControl, type GnomeClick } from './cua/linux/gnome/controls'
import type { CuaLive } from './cua/cua-live'
import type { PopoverPicker } from './cua/macos/automation/popover-time'
import {
  COMPUTER_USE_BUTTONS_NAME,
  COMPUTER_USE_DRAG_ELEMENTS_NAME,
  COMPUTER_USE_FOCUSED_SEQUENCE_NAME,
  COMPUTER_USE_OPEN_APP_NAME,
  MACOS_FOLDER_SHORTCUT,
  expandKeyboardStep,
  getComputerUseWindowBatch,
  isComputerUseEffectUncertain,
  REFUSED_CONTROL_CODES,
  isFilePanelPath
} from './action-contract'
import {
  DIALOG_OPENING_ACTIONS, hasSequenceSelector, normalizeActionArguments, prepareActionSequence, prepareDialogContinuation,
  checkControlAction, resolveSettleMs, UnsupportedControlActionError, type DialogContinuation, type ObservedControls, type SequenceStep
} from './computer-use-action-sequence'
import { nativeKeys, readBatchReport, resolveRowSelection, supportsSelection } from './native-batch'
import {
  ComputerUseApplicationLauncher, matchRegisteredApplications
} from './computer-use-application-launcher'
import {
  COMPUTER_USE_ACTIONS,
  COMPUTER_USE_OBSERVATION_SETTLE_MAX_MS,
  COMPUTER_USE_ACTION_SEQUENCE_NAME,
  COMPUTER_USE_APP_QUERY_PARAMETER,
  COMPUTER_USE_APP_QUERIES_PARAMETER,
  COMPUTER_USE_CAPTURE_ACTIONS,
  COMPUTER_USE_CAPTURE_AFTER_PARAMETER,
  COMPUTER_USE_CAPTURE_FAILED_ERROR_CODE,
  COMPUTER_USE_COORDINATE_FIELDS,
  COMPUTER_USE_COPY_ACTIONS,
  COMPUTER_USE_COPY_SETTLE_MS,
  COMPUTER_USE_DIALOG_POLL_INTERVAL_MS,
  COMPUTER_USE_FOLLOW_NEW_WINDOW_PARAMETER,
  COMPUTER_USE_MODEL_OUTPUT_MAX_CHARS,
  COMPUTER_USE_OPEN_APP_POLL_INTERVAL_MS,
  COMPUTER_USE_OPEN_APP_WAIT_MS,
  COMPUTER_USE_SELECT_ALL_KEYS,
  COMPUTER_USE_SCREEN_CAPTURE_ACTIONS,
  COMPUTER_USE_VISUAL_STATE_LIMIT,
  COMPUTER_USE_WINDOW_CHANGE_TIMEOUT_MS,
  COMPUTER_USE_WINDOW_MAX_ELEMENTS,
  COMPUTER_USE_WINDOW_MAX_DEPTH,
  CUA_BACKGROUND_DELIVERY_MODE,
  CUA_FOREGROUND_DELIVERY_MODE,
  CUA_POST_ACTION_WAIT_PARAMETER,
  CUA_SCREENSHOT_CONTEXT_MISSING_ERROR_CODE,
  CUA_GNOME_CAPTURE_UNAVAILABLE,
  CUA_SURFACE_IDENTITY_UNPROVEN,
  CUA_SESSION_ENDED_ERROR_CODE,
  CUA_SKIP_POST_ACTION_WAIT,
  CUA_WINDOW_CAPTURE_OCCLUDED_ERROR_CODE
} from './constants'
import { getVisualTransformKey, mapComputerUseCoordinateToSource } from './computer-use-coordinate-mapper'
import { ComputerUseResultCompactor } from './computer-use-result-compactor'
import { ComputerUseRuntimeManager } from './computer-use-runtime-manager'
import { connectDesktopPointer, getPointerEvent } from './desktop-pointer'
import { getComputerUseSetOfMarkKey } from './computer-use-set-of-mark'
import {
  resolveComputerUseActivityOverlay,
  resolveComputerUseSetOfMarkMode,
  resolvePreferredApplications
} from './computer-use-settings'
import { SAVE_NAME_ID, SAVE_PANEL_ID } from './cua/macos/automation/save-panel'
import { linuxAppSuggestions } from './cua/linux/application-launcher'
import { assertOpenableBundle } from './cua/macos/applications'
import { verifyWindowsFrame } from './cua/windows/capture'
import { createCuaDriverAdapter } from './cua/cua-driver-adapter'
import { startCuaSession } from './cua/cursor-theme'
import {
  CuaDesktopSetupPendingError, CuaDesktopSetupState, CuaWindowAccessError, isCuaWaylandSession
} from './cua/cua-desktop-setup'
import {
  asRecord, getApplicationIdentity, getApplicationWindows, getFrontWindow, isVisibleWindow, hasCuaError, hasText, hasWindowTree, isWindowId,
  parseJsonRecord
} from './utils'

class ClipboardWriteError extends Error {}
class ForegroundChangedError extends Error {}

const MAX_ROW_BUTTON_HINTS = 8
const WINDOW_CHROME_ROLES = new Set(['AXWindow', 'AXGroup', 'AXMenuBar', 'AXMenuBarItem'])
const POPOVER_COMPLETION = 'Compare the requested changes with the updated item outside the editor. If all changes are reflected and no explicit save or other step is required, finish now. Leave the popover open. Do not click outside, press Escape or clear a search just to confirm an edit.'

// AppKit identifiers are independent of the application and UI language.
const OPEN_PANEL_ID = 'open-panel'
const FOLDER_SHEET_ID = 'GoToWindow'
const FOLDER_FIELD_ID = 'PathTextField'
const PASTE_RECOVERY = 'Paste was not sent. Focus or selection may have changed. Inspect the field first. If authorized, use direct typing for the remaining text without replaying earlier inputs.'

interface SequenceTextCheck {
  verification: Record<string, unknown>
  elements?: unknown[]
}

interface ActionObservationOptions {
  gnomeClick?: GnomeClick
  preferAccessibility?: boolean
  followNewWindow?: boolean
  verifyClickInSequence?: boolean
  verifyValue?: boolean
  nextNamedClick?: boolean
  treePreference?: 'window' | 'editor' | 'value'
  returnPanel?: Record<string, unknown>
  closingPanel?: boolean
  closingOpenPanel?: boolean
  requireSheet?: 'observed' | 'new'
  namedTextTarget?: Record<string, unknown>
  popoverSequence?: { edit?: { windowId: number, tokens: PopoverTokens, confirmed: boolean } }
}

const DISPLAY_FORMAT = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 21 })
const DISPLAY_PARTS = DISPLAY_FORMAT.formatToParts(1_234.5)
const DISPLAY_GROUP = DISPLAY_PARTS.find((part) => part.type === 'group')?.value
const DISPLAY_DECIMAL = DISPLAY_PARTS.find((part) => part.type === 'decimal')?.value

const TABLE_POLL_INTERVAL_MS = 500
const MACOS_INITIAL_WINDOW_CHECKS = 3
const MACOS_INITIAL_WINDOW_INTERVAL_MS = 25
const LAUNCH_HANDOFF_TIMEOUT = 'launch_handoff_timeout'
const SAVE_PANEL_STAGES = ['filename', 'open_folder', 'directory', 'return_to_panel']
const LATEST_SNAPSHOT = 'latest'
// GTK exposes click directly. Chromium exposes clickAncestor for a label
// whose containing control owns the default AT-SPI click.
const ATSPI_CLICK_ACTIONS = new Set(['click', 'clickancestor'])

// Some apps expose the frame, system buttons and menus while drawing every
// content control themselves. A menu bar alone can contain dozens of rows.
function hasOnlyWindowChrome(state: Record<string, unknown> | null): boolean {
  const elements = state?.['elements']
  if (!Array.isArray(elements) || !elements.some((item) => asRecord(item)?.['role'] === 'AXWindow')) {
    return false
  }
  return elements.every((value) => {
    const item = asRecord(value)
    const role = item?.['role']
    return (hasText(role) && WINDOW_CHROME_ROLES.has(role)) ||
      (role === 'AXButton' && !hasText(item?.['label']) && !hasText(item?.['value']))
  })
}

// Read an unambiguous, non-editable numeric display from the original AX
// snapshot. Never infer a value from button labels or a rendered expression.
function numericDisplay(elements: unknown[], observations: unknown): { label: string, value: number } | undefined {
  if (!Array.isArray(observations)) return
  const fields = elements.map(asRecord).filter((item) => item?.['role'] === 'AXScrollArea')
  const text = observations.map(asRecord).filter((item) => item?.['role'] === 'AXStaticText')
  let display: { label: string, value: number } | undefined
  for (const field of fields) {
    const label = field?.['label']
    if (!hasText(label) || typeof field?.['element_index'] !== 'number') continue
    const children = text.filter((item) => item?.['parent_index'] === field['element_index'])
    const raw = children[0]?.['value']
    if (children.length !== 1 || !hasText(raw)) continue

    // Ignore direction marks while parsing. A round trip rejects units,
    // partial expressions, ambiguous grouping and loss of precision.
    let digits = Array.from(raw).filter((char) => char.localeCompare('') !== 0).join('')
    if (DISPLAY_GROUP) digits = digits.replaceAll(DISPLAY_GROUP, '')
    if (DISPLAY_DECIMAL) digits = digits.replace(DISPLAY_DECIMAL, '.')
    const value = Number(digits)
    if (!Number.isFinite(value) || DISPLAY_FORMAT.format(value).localeCompare(raw) !== 0) continue
    if (display || fields.some((other) => other !== field && other?.['label'] === label)) return
    display = { label, value }
  }
  return display
}

function sameFrame(frame: Record<string, unknown> | SheetFocus | null, focus: SheetFocus): boolean {
  return frame?.['x'] === focus.x && frame['y'] === focus.y &&
    frame['w'] === focus.w && frame['h'] === focus.h
}

// Type-select can change a popup before the driver declines to open its menu.
function isPopupRefusal(result: Record<string, unknown>, code?: string): boolean {
  return code === 'background_unavailable' && result['effect'] === 'refused' &&
    result['reason'] === 'popup_menu_would_raise_window'
}

function opensDialog(labels: unknown): boolean {
  const leaf = Array.isArray(labels) ? labels.at(-1) : undefined
  return hasText(leaf) && (leaf.endsWith('…') || leaf.endsWith('...'))
}

interface PopoverTokens {
  cancel?: string
  pressable: Map<string, Record<string, unknown>>
  textFields: Set<string>
  pickers: Map<string, PopoverPicker>
}

/**
 * Keep each action bound to its own controls in a single popover.
 * Multiple popovers leave the foreground control ambiguous.
 */
function getPopoverTokens(elements: unknown[]): PopoverTokens | undefined {
  let cancel: string | undefined
  const descendants = new Set<number>()
  const pressable = new Map<string, Record<string, unknown>>()
  const textFields = new Set<string>()
  const pickers = new Map<string, PopoverPicker>()
  for (const item of elements) {
    const element = asRecord(item)
    if (!element || typeof element['element_index'] !== 'number') continue
    if (element['role'] === 'AXPopover') {
      if (descendants.size) return
      const actions = element['actions']
      if (element['enabled'] !== false && element['visible'] !== false &&
          Array.isArray(actions) && actions.includes('AXCancel') && hasText(element['element_token'])) {
        cancel = element['element_token']
      }
    } else {
      const parent = element['parent_index']
      if (typeof parent !== 'number' || !descendants.has(parent)) continue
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

function windowBounds(
  windows: Record<string, unknown>[],
  target: Record<string, unknown>
): Record<string, unknown> | null {
  const match = windows.find((item) => item['pid'] === target['pid'] &&
    item['window_id'] === target['window_id'] && isVisibleWindow(item))
  return asRecord(match?.['bounds'])
}

function verifyPointerBounds(before: Record<string, unknown> | null, after: Record<string, unknown> | null): void {
  if (!before || !after || ['x', 'y', 'width', 'height'].some((key) => before[key] !== after[key])) {
    throw new Error('The target window moved or resized. Observe again. No input was sent.')
  }
}

export { COMPUTER_USE_ACTION_NAMES } from './constants'
export {
  calculateComputerUseModelImageDimensions,
  mapComputerUsePointToSource,
  shouldUseCuaSafeX11Input
} from './computer-use-coordinate-mapper'
export type {
  ComputerUseImageDimensions,
  ComputerUseImageTransform
} from './types'

/**
 * Executes Cua actions in persistent profile runtimes and retains visual artifacts.
 */
export class CuaRuntime {
  private readonly visualTransforms = new Map<string, ComputerUseImageTransform>()
  private readonly visualStateIds = new Map<string, string>()
  private readonly revisions = new Map<string, {
    snapshot: string
    revision: number
    popoverTokens?: PopoverTokens
    dragPoints?: Map<string, { x: number, y: number }>
  }>()
  private readonly snapshotViews = new Map<string, string>()
  private readonly interactionWindows = new Map<string, {
    pid: number
    passive?: { windowId: number, front: string, hasPopover: boolean }
  }>()
  private observedControls?: ObservedControls
  private gnomeChooser: { key: string, pid: number, window_id: number } | undefined
  private gnomeTree: { view: string, digest: string } | undefined
  private sheet?: { window: string, savePanel: boolean, openPanel: boolean, outputPath?: string, fields: Map<string, Record<string, unknown> | null> }
  private readonly artifactStore = new ComputerUseArtifactStore()
  private readonly applicationLauncher = new ComputerUseApplicationLauncher()
  private readonly resultCompactor: ComputerUseResultCompactor
  private readonly runtimeManager: ComputerUseRuntimeManager
  private readonly setOfMarkModeResolver: ComputerUseSetOfMarkModeResolver
  private executionTail: Promise<void> = Promise.resolve()
  private live: CuaLive | undefined
  private lastLiveFrame?: CuaLive['frame']

  public constructor(
    driverFactory: ComputerUseDriverFactory = createCuaDriverAdapter,
    preferredApplicationsResolver: PreferredApplicationsResolver =
      resolvePreferredApplications,
    private readonly activityOverlayResolver: ComputerUseActivityOverlayResolver =
      resolveComputerUseActivityOverlay,
    setOfMarkModeResolver: ComputerUseSetOfMarkModeResolver =
      resolveComputerUseSetOfMarkMode
  ) {
    this.setOfMarkModeResolver = setOfMarkModeResolver
    this.resultCompactor = new ComputerUseResultCompactor(
      preferredApplicationsResolver
    )
    this.runtimeManager = new ComputerUseRuntimeManager(
      driverFactory,
      activityOverlayResolver,
      this.artifactStore
    )
  }

  public async execute(
    input: ToolExecutionContext
  ): Promise<ToolRuntimeResult> {
    const action = input.functionName
    if (!COMPUTER_USE_ACTIONS.has(action)) {
      return this.failure('The requested computer-use action is not supported.')
    }

    // Desktop actions share one cursor and focus, so profile-scoped driver
    // state must still execute serially on a shared physical computer.
    const execution = this.executionTail.then(async () => {
      try {
        const target = asRecord(input.parameters['target'])
        // Dropping live_view must not turn a guarded edit into native input.
        if (target && (target['live_view'] !== undefined ||
            (action === COMPUTER_USE_FOCUSED_SEQUENCE_NAME && this.live?.matches(input, target)))) {
          if (action !== COMPUTER_USE_FOCUSED_SEQUENCE_NAME || !this.live ||
              !hasText(target['live_view']) || input.parameters['finish_if_verified'] ||
              input.parameters['capture_after'] === false || input.parameters['follow_new_window'] ||
              input.parameters['select'] != null || input.parameters['file_panel'] != null ||
              input.parameters['open_path'] != null) {
            throw new Error('Observe again with live=false for this operation. No input was sent.')
          }
          const { steps } = prepareActionSequence(input, input.parameters, true)
          const front = await this.checkSequenceWindow(input, target, undefined, false)
          const frame = this.live.frame
          const previousRefusal = this.live.refusedPoint
          // Only macOS Live has no native overlay. Project from the original
          // image before delivery, while this live view still owns the frame.
          const first = steps[0]
          const event = process.platform === 'darwin' && first?.action === 'click' &&
            frame && this.activityOverlayResolver(input)
            ? getPointerEvent('click', first.parameters, frame, asRecord(front['bounds'])) : undefined
          const pointer = event ? await connectDesktopPointer(input) : undefined
          try {
            if (event && pointer) {
              await pointer.move(event)
              const current = await this.checkSequenceWindow(input, target, undefined, false)
              verifyPointerBounds(asRecord(front['bounds']), asRecord(current['bounds']))
            }
            const receipt = await this.live.act(input, target, steps)
            if (receipt.success) {
              await pointer?.finish()
            }
            if (previousRefusal && this.live.refusedPoint) {
              return await this.refreshRefusedWindow(input, target, receipt)
            }
            return receipt
          } finally {
            pointer?.close()
          }
        }
        // Native operations can invalidate the watched surface, even when
        // the PID and window ID survive. Never reuse a view across routes.
        await this.closeLive()
        // Direct window reads and observe must establish the same passive
        // target. Internal captures must never authorize a later activation.
        const directWindow = process.platform === 'darwin' && action === 'get_window_state' && !input.signal?.aborted &&
          isWindowId(input.parameters['pid']) && isWindowId(input.parameters['window_id']) &&
          (await this.runtimeManager.get(input)).supportsWindowActivation
        const operation = action === COMPUTER_USE_DRAG_ELEMENTS_NAME ? 'drag' : action
        return await this.executeAction(input, directWindow ? 'observe' : operation, input.parameters)
      } catch (error) {
        await this.closeLive()
        return this.executionFailure(error)
      } finally {
        // Keep the cursor through a batch, then hide it even on failure or when
        // the owner stopped the agent while native input was completing.
        await this.runtimeManager.finishExecution(input)
      }
    })
    this.executionTail = execution.then(
      () => undefined,
      () => undefined
    )
    return execution
  }

  public async dispose(): Promise<void> {
    await this.executionTail
    await this.closeLive()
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
    await this.runtimeManager.dispose()
  }

  private async closeLive(): Promise<void> {
    const live = this.live
    this.live = undefined
    if (live) {
      this.lastLiveFrame = live.frame
      await live.close()
    }
  }

  /** Retire the watcher after two confirmed zero-input point refusals. Never replay the batch. */
  private async refreshRefusedWindow(
    input: ToolExecutionContext,
    target: Record<string, unknown>,
    receipt: ToolRuntimeResult
  ): Promise<ToolRuntimeResult> {
    await this.closeLive()
    const { pid, window_id } = target
    const window = { kind: 'window', pid, window_id }
    const observation = await this.observeExactWindow(input, { pid, window_id, include_screenshot: true })
    const state = asRecord(observation.output['result'])
    // Never return the retired handle or its image alongside a native capture.
    const counts = { ...receipt.output }
    delete counts['capture_target']
    delete counts['post_action_state']
    delete counts['artifacts']
    if (!observation.success || !state || state['screenshot_frame_valid'] !== true ||
        !observation.modelFiles?.length || state['degraded']) {
      this.forgetVisualState(input, window)
      return {
        success: false, output: counts,
        message: 'No input was sent. Observe the exact window with live=false and include_screenshot=true before continuing.'
      }
    }
    return {
      success: false,
      message: 'No input was sent. Live mode closed. Locate the control in this new window image and use its capture_target without live_view.',
      output: {
        capture_target: window, ...counts,
        post_action_state: { capture_target: window, ...state },
        artifacts: observation.output['artifacts']
      },
      modelFiles: observation.modelFiles
    }
  }

  private async executeAction(
    input: ToolExecutionContext,
    action: string,
    parameters: Record<string, unknown>,
    observationOptions: ActionObservationOptions = {}
  ): Promise<ToolRuntimeResult> {
    if (input.signal?.aborted) return this.failure('Computer-use execution canceled before this action.')
    if (action === 'click' && this.observedControls?.window === getVisualTransformKey(input, parameters)) {
      checkControlAction(parameters, this.observedControls)
    }
    if (action === 'observe' || action === COMPUTER_USE_OPEN_APP_NAME || action === 'bring_to_front') {
      // A new request supersedes a passive observation, even if it fails.
      const previous = this.interactionWindows.get(getVisualTransformKey(input, { scope: 'desktop' }))
      if (previous) delete previous.passive
    }
    if (action === 'observe') {
      return this.observeWindow(input, parameters)
    }
    if (action === COMPUTER_USE_OPEN_APP_NAME) {
      return this.openApplication(input, parameters)
    }
    if (action === COMPUTER_USE_ACTION_SEQUENCE_NAME) {
      return this.executeActionSequence(input, parameters)
    }
    const batch = getComputerUseWindowBatch(action, parameters)
    if (batch) {
      return this.executeAction(input, COMPUTER_USE_FOCUSED_SEQUENCE_NAME, batch)
    }
    if (action === COMPUTER_USE_FOCUSED_SEQUENCE_NAME) {
      return this.executeActionSequence(input, parameters, true)
    }
    if (action === 'copy_text') return this.copyText(input, parameters)

    input.onProgress?.({
      source: 'log',
      message: `Running computer-use action ${action}.`
    })

    const startedAt = performance.now()
    const timings: Record<string, number> = {}
    let pointer: Awaited<ReturnType<typeof connectDesktopPointer>>
    try {
      const captureOption = parameters[COMPUTER_USE_CAPTURE_AFTER_PARAMETER]
      const activatesWindow = action === 'bring_to_front'
      const hasExactWindow = activatesWindow &&
        Number.isSafeInteger(parameters['pid']) && Number(parameters['pid']) > 0 &&
        Number.isSafeInteger(parameters['window_id']) && Number(parameters['window_id']) > 0
      // Explicit activation already changes focus. Capture the exact window
      // while it is available, unless the caller only needs to raise it.
      const captureActivatedWindow = activatesWindow && (captureOption ?? hasExactWindow) === true
      if (captureActivatedWindow && !hasExactWindow) {
        return this.failure('Focusing and capturing requires the exact observed pid and window_id. No input was sent.')
      }

      const runtime = await this.runtimeManager.get(input)
      timings['runtime'] = Math.round(performance.now() - startedAt)
      const recording = runtime.recordingSessionId !== undefined &&
        runtime.recordingSessionId === input.conversationSessionId
      const captureAfter = runtime.driver.supportsPostActionCapture !== false && (
        captureActivatedWindow ||
        (captureOption ?? true) === true &&
        COMPUTER_USE_CAPTURE_ACTIONS.has(action)
      )
      const driverParameters = { ...parameters }
      normalizeActionArguments(action, driverParameters)
      const menuTitle = action === 'invoke_menu' ? driverParameters['wait_for_title'] : undefined
      if (action === 'invoke_menu') delete driverParameters['wait_for_title']
      const observeMenuWindow = hasText(menuTitle)
      const zoomPurpose = action === 'zoom' ? parameters['purpose'] ?? ComputerUseZoomPurpose.Act : null
      const desktopZoom = action === 'zoom' && parameters['scope'] === 'desktop'
      if (action === 'zoom') {
        if (zoomPurpose !== ComputerUseZoomPurpose.Act && zoomPurpose !== ComputerUseZoomPurpose.Read) {
          throw new Error('zoom purpose must be act or read.')
        }
        delete driverParameters['purpose']
        delete driverParameters['scope']
      }
      delete driverParameters[COMPUTER_USE_CAPTURE_AFTER_PARAMETER]
      const settleMs = resolveSettleMs(driverParameters['settle_ms'])
      delete driverParameters['settle_ms']
      const isObservation = action === 'get_window_state' || action === 'get_desktop_state'
      if (settleMs > 0 && !isObservation && !captureAfter) {
        throw new Error('settle_ms requires an observation or an action with capture_after enabled.')
      }
      if (isObservation) {
        // The model can observe a loading destination once after a bounded wait;
        // do not infer page readiness from colors, titles or inaccessible trees.
        if (settleMs > 0) {
          await delay(settleMs)
        }
      }
      const cursorTarget = asRecord(driverParameters['target'])
      if (action === 'move_cursor' && (
        cursorTarget?.['kind'] !== 'desktop' || cursorTarget['display_id'] !== 'primary'
      )) {
        throw new Error('move_cursor requires target={kind:"desktop",display_id:"primary"} from a fresh get_desktop_state capture. Cursor overlay controls are host-managed.')
      }
      if (action === 'zoom' && (
        (desktopZoom
          ? driverParameters['pid'] != null || driverParameters['window_id'] != null
          : !Number.isInteger(driverParameters['pid']) || !Number.isInteger(driverParameters['window_id'])) ||
        !['x1', 'x2', 'y1', 'y2'].every((key) => Number.isFinite(driverParameters[key])) ||
        Number(driverParameters['x1']) < 0 || Number(driverParameters['y1']) < 0 ||
        Number(driverParameters['x1']) >= Number(driverParameters['x2']) ||
        Number(driverParameters['y1']) >= Number(driverParameters['y2'])
      )) {
        return this.failure('zoom requires scope=desktop without window identifiers, or an exact pid/window_id, and a nonnegative, nonempty rectangle from that target’s latest screenshot.')
      }
      if (action === 'zoom') {
        const transform = this.visualTransforms.get(getVisualTransformKey(input, driverParameters))
        if (!transform || transform.fromZoom || transform.sourceOffset) {
          // A desktop or previous crop uses different axes. Return the missing
          // full-window observation, but never reinterpret the requested rectangle.
          const observation = await this.executeAction(input, desktopZoom ? 'get_desktop_state' : 'get_window_state', desktopZoom ? {} : {
            pid: driverParameters['pid'], window_id: driverParameters['window_id'], include_screenshot: true
          })
          if (!observation.success) return observation
          const message = `Full-${desktopZoom ? 'desktop' : 'window'} screenshot supplied; select a rectangle in this image. For a desktop image use scope=desktop without pid/window_id; for a window image use its pid/window_id.`
          return { ...observation, success: false, message,
            output: { ...observation.output, action: 'zoom', success: false, zoom_applied: false, next_step: message } }
        }
      }
      // Preserve explicit screenshot requests. Recordings require a real
      // frame, while an accessibility-only session defaults to a tree.
      if (action === 'get_window_state' && driverParameters['include_screenshot'] === undefined &&
          (recording || runtime.driver.desktopSetup === CuaDesktopSetupState.AccessibilityOnly)) {
        driverParameters['include_screenshot'] = recording
      }
      if (action === 'list_apps') {
        // Filters apply to one inventory result on Leon's side.
        delete driverParameters[COMPUTER_USE_APP_QUERY_PARAMETER]
        delete driverParameters[COMPUTER_USE_APP_QUERIES_PARAMETER]
      }
      const coordinateSafeParameters = this.applyObservationDefaults(
        action,
        this.mapCoordinatesToSource(
          input,
          action,
          driverParameters,
          runtime
        )
      )
      if (zoomPurpose === ComputerUseZoomPurpose.Read || desktopZoom) {
        const key = getVisualTransformKey(input, driverParameters)
        const transform = this.visualTransforms.get(key)!
        const crop = await this.artifactStore.createReadingCrop(
          input, coordinateSafeParameters, transform
        )
        // Reading changes the image, not the target. Keep its exact offset so
        // the next click uses this crop rather than stale full-image pixels.
        this.rememberVisualState(this.visualTransforms, key, {
          ...(transform.captureId ? { captureId: transform.captureId } : {}),
          source: crop.source, model: { width: crop.width, height: crop.height },
          desktopScale: transform.desktopScale,
          windowBounds: transform.windowBounds,
          sourceOffset: crop.sourceOffset
        })
        return {
          success: true,
          message: 'Zoomed region from the last observed screenshot.',
          output: {
            action: 'zoom',
            result: {
              purpose: zoomPurpose,
              screenshot_width: crop.width,
              screenshot_height: crop.height,
              coordinate_space: 'attached_model_image',
              image_kind: 'zoom_crop',
              coordinate_hint: `Use only this attached crop's pixels: x=0..${crop.width - 1}, y=0..${crop.height - 1}. Pass them directly to input actions, including copy_text. Do not convert to desktop/window coordinates or calculate scale/offset; Leon already maps the crop.`,
              capture_target: desktopZoom
                ? { kind: 'desktop', display_id: 'primary' }
                : { kind: 'window', pid: driverParameters['pid'], window_id: driverParameters['window_id'] },
              hint: 'Use this crop’s pixels and capture_target for input; Leon translates the crop offset. Do not reuse full-image coordinates. For exact text missing from accessibility, right-click the source and use copy_text on its Copy action before transcription. This is not a fresh capture; observe the full target before another zoom.'
            },
            artifacts: crop.artifacts
          },
          modelFiles: crop.modelFiles
        }
      }
      const actionParameters = await this.runtimeManager.prepareParameters(
        runtime,
        input,
        action,
        coordinateSafeParameters
      )
      const edit = observationOptions.popoverSequence?.edit
      if (edit) {
        if (!edit.confirmed) {
          throw new Error('Verify the previous edit before continuing. No click was sent.')
        }
        actionParameters['element_token'] = await this.refreshPopoverButton(input, actionParameters, edit.tokens)
      }
      const binding = this.revisions.get(getVisualTransformKey(input, actionParameters))
      const token = actionParameters['element_token']
      const popoverTokens = binding?.popoverTokens
      const picker = action === 'set_value' && hasText(token) ? popoverTokens?.pickers.get(token) : undefined
      if (binding && runtime.revisionActions.has(action) &&
          (hasText(token) ? token.startsWith(binding.snapshot + ':') : actionParameters['x'] != null || action === 'drag')) {
        actionParameters['ui_tree_revision'] = binding.revision
      }
      // The popover itself owns Cancel. Never substitute Escape or activate its parent.
      const clickAction = actionParameters['action'] ?? 'press'
      const cancelPopover = clickAction === 'cancel' && token === popoverTokens?.cancel &&
        (!Array.isArray(input.parameters['steps']) || input.parameters['steps'].length === 1)
      const popoverInput = hasText(token) && binding && popoverTokens &&
        actionParameters['ui_tree_revision'] === binding.revision && token.startsWith(binding.snapshot + ':') &&
        actionParameters['x'] == null && actionParameters['y'] == null &&
        !actionParameters['modifier'] && !actionParameters['modifiers'] &&
        (actionParameters['count'] ?? 1) === 1 && (actionParameters['button'] ?? 'left') === 'left' &&
        ((action === 'click' && (cancelPopover || (clickAction === 'press' && popoverTokens.pressable.has(token)))) ||
          (action === 'set_value' && !actionParameters['action'] && runtime.revisionActions.has(action) &&
            typeof actionParameters['value'] === 'string' && (popoverTokens.textFields.has(token) || !!picker?.time)))
      const checkedClick = observationOptions.verifyClickInSequence &&
        (actionParameters['delivery_mode'] !== CUA_FOREGROUND_DELIVERY_MODE || observationOptions.nextNamedClick)
      // Return in Go to Folder is followed by our own wait for the original
      // panel. A generic driver delay cannot verify that specific transition.
      if ((checkedClick || observationOptions.returnPanel || observationOptions.verifyValue) && runtime.actionsWithOptionalWait.has(action)) {
        actionParameters[CUA_POST_ACTION_WAIT_PARAMETER] = CUA_SKIP_POST_ACTION_WAIT
      }

      const since = actionParameters['since']

      if (action === 'get_window_state' && hasText(since)) {
        // Cua's history is process-wide. Only compare against a view that
        // Leon returned in this conversation, even for a "latest" request.
        const view = this.getSnapshotView(input, actionParameters)
        const baseline = since === LATEST_SNAPSHOT
          ? [...this.snapshotViews].findLast(([, key]) => key === view)?.[0]
          : since

        if (baseline && this.snapshotViews.get(baseline) === view) {
          actionParameters['since'] = baseline
        } else {
          delete actionParameters['since']
        }
      }

      const previousVisualStateId = this.visualStateIds.get(
        getVisualTransformKey(input, actionParameters)
      )
      const launchBundle = actionParameters['bundle_id']
      if (process.platform === 'darwin' && action === 'launch_app' && hasText(launchBundle)) {
        assertOpenableBundle(launchBundle)
        const apps = await this.readApplicationInventory(runtime, input)
        const matches = await matchRegisteredApplications(runtime.driver, apps, [], 'bundle_id', launchBundle)
        if (matches.length !== 1) {
          return this.failure('No unique registered bundle ID. Use open_app with the application name. No launch was sent.')
        }
      }
      const launchWindowBaseline =
        action === 'launch_app'
          ? await this.applicationLauncher.captureWindowBaseline(runtime.driver)
          : null
      const source = asRecord(actionParameters['target'])
      const windowOnly = runtime.driver.desktopSetup === CuaDesktopSetupState.GnomeWindows
      const checkDialog = windowOnly && DIALOG_OPENING_ACTIONS.has(action) &&
        input.parameters[COMPUTER_USE_FOLLOW_NEW_WINDOW_PARAMETER] !== false
      const panel = this.gnomeChooser
      if (windowOnly && panel && source?.['pid'] === panel.pid && source['window_id'] === panel.window_id &&
          COMPUTER_USE_CAPTURE_ACTIONS.has(action)) {
        const windows = await this.readWindowInventory(runtime, input, { on_screen_only: true })
        if (windows.some((item) => getVisualTransformKey(input, item) === panel.key)) {
          throw new Error('The file chooser is still open. Observe its window before continuing. No input was sent.')
        }
        this.gnomeChooser = undefined
      }
      const menu = captureAfter && action === 'invoke_menu' && !observeMenuWindow &&
        input.functionName === action && process.platform === 'darwin'
      const followWindowPid = menu ? actionParameters['pid']
        : captureAfter && (observationOptions.followNewWindow || checkDialog) && source?.['kind'] === 'window'
          ? source['pid'] : undefined
      const path = actionParameters['path']
      // Resolve an omitted dialog ellipsis before dispatch. Never replay a
      // menu command after delivery or infer a match from a driver error.
      if (menu && isWindowId(followWindowPid) && Array.isArray(path) && path.length > 2 &&
          path.every(hasText) && !opensDialog(path)) {
        const matches = await runtime.driver.readMenuPaths?.(followWindowPid, input.signal, path).catch(() => [])
        const match = matches?.length === 1 ? matches[0] : undefined
        if (match && match.length === path.length && match.slice(0, -1).every((label, i) => label === path[i]) &&
            [path.at(-1) + '…', path.at(-1) + '...'].includes(match.at(-1)!)) {
          actionParameters['path'] = match
        }
      }
      if (picker && (!popoverInput || recording)) {
        throw new Error('Only a verified time-only picker accepts HH:mm. Inspect the current controls. No input was sent.')
      }
      if (edit && !popoverInput) {
        throw new Error('The refreshed control is unavailable. No click was sent.')
      }
      const foreground = COMPUTER_USE_CAPTURE_ACTIONS.has(action)
        ? await this.prepareWindowInput(runtime, input, source ?? actionParameters, popoverInput) : undefined
      if (edit && (!foreground || getFrontWindow(foreground)?.['window_id'] !== edit.windowId)) {
        throw new Error('The edited popover changed. No click was sent.')
      }
      const windowBaseline = isWindowId(followWindowPid)
        ? foreground ?? await this.readWindowInventory(runtime, input,
          windowOnly ? { on_screen_only: true } : { pid: followWindowPid }
        ).catch(() => null)
        : null
      const driverStartedAt = performance.now()
      if (!foreground && action === 'click' && actionParameters['button'] === 'right' &&
          actionParameters['delivery_mode'] === CUA_FOREGROUND_DELIVERY_MODE) {
        const target = asRecord(actionParameters['target']) ?? actionParameters
        if (Number.isInteger(target['pid']) && Number.isInteger(target['window_id'])) {
          // Foreground input normally restores the previous app, dismissing
          // context menus before capture. Keep the target in front and
          // capture after opening the menu.
          const activation = await this.executeAction(input, 'bring_to_front', {
            pid: target['pid'], window_id: target['window_id'],
            [COMPUTER_USE_CAPTURE_AFTER_PARAMETER]: false
          })
          if (!activation.success) return activation
        }
      }
      // A foreground refusal dispatches nothing. Keep the current controls for
      // a verified recovery, and reveal the cursor only after preflight.
      const pointerTarget = source ?? actionParameters
      let pointerBounds: Record<string, unknown> | null = null
      let pointerEvent
      if (COMPUTER_USE_CAPTURE_ACTIONS.has(action)) {
        const transform = this.visualTransforms.get(getVisualTransformKey(input, actionParameters))
        const element = hasText(token) ? binding?.dragPoints?.get(token) : undefined
        if (input.getDriverPath && runtime.driver.nativePointer !== NativePointerMode.Exclusive &&
            !runtime.driver.desktopSetup && !recording && !popoverInput &&
            transform && !transform.fromZoom && (element || action === 'drag' || actionParameters['x'] != null) &&
            this.activityOverlayResolver(input)) {
          pointer = await connectDesktopPointer(input)
          if (pointer && isWindowId(pointerTarget['window_id'])) {
            // Use the current origin, including for legacy pid/window_id
            // actions. A resized capture no longer defines the same scale.
            const windows = foreground ?? await this.readWindowInventory(runtime, input, { on_screen_only: true })
              .catch(() => [])
            pointerBounds = windowBounds(windows, pointerTarget)
            const captured = transform.windowBounds
            if (captured && (captured['width'] !== pointerBounds?.['width'] ||
                captured['height'] !== pointerBounds?.['height'])) {
              pointerBounds = null
            }
          }
          if (pointer) {
            pointerEvent = getPointerEvent(action, actionParameters, transform.source, pointerBounds, element)
            if (!pointerEvent) {
              pointer.close()
              pointer = undefined
            }
          }
        }
        if (binding) {
          delete binding.dragPoints
          delete binding.popoverTokens
        }
        if (typeof actionParameters['session'] === 'string') {
          await this.runtimeManager.configureActivityOverlay(
            runtime, input, actionParameters['session'], action, actionParameters, !!pointer, transform?.desktopScale
          )
        }
      }
      // Probe only on an unfiltered window observation. Pixel requests, tutorial
      // frames and post-input verification must keep their matching image.
      const probe = observationOptions.preferAccessibility && !recording
      const read = async (args: Record<string, unknown>): Promise<CuaToolResult> =>
        this.callAction(runtime.driver, input, action, args).catch((error: unknown) => {
          if (COMPUTER_USE_SCREEN_CAPTURE_ACTIONS.has(action)) {
            this.forgetVisualState(input, actionParameters)
          }
          throw error
        })
      const sheetEdit = (action === 'type_text' || action === 'set_value') && !recording
        ? await this.typeInFocusedSheet(runtime, input, action, actionParameters, observationOptions)
        : null
      if (observationOptions.requireSheet && !sheetEdit) {
        throw new Error('The sheet has no verified focused field. No text was sent.')
      }
      if (observationOptions.gnomeClick && !windowOnly) {
        throw new Error('GNOME window access is unavailable. No click was sent.')
      }
      if (pointer && pointerEvent && !sheetEdit && !picker) {
        await pointer.move(pointerEvent)
        input.signal?.throwIfAborted()
        if (pointerBounds) {
          const current = foreground
            ? [await this.checkSequenceWindow(input, pointerTarget, undefined, false)]
            : await this.readWindowInventory(runtime, input, { on_screen_only: true })
          verifyPointerBounds(pointerBounds, windowBounds(current, pointerTarget))
        }
      }
      let result = observationOptions.gnomeClick
        ? await clickGnomeControl(
            await this.readWindowInventory(runtime, input, { on_screen_only: true }),
            actionParameters, observationOptions.gnomeClick, input.signal
          )
        : picker
          ? await this.setPopoverTime(runtime.driver, input, actionParameters, picker, foreground)
          : sheetEdit ?? await read(probe ? { ...actionParameters, include_screenshot: false } : actionParameters)
      let structuredResult =
        parseJsonRecord(result.structuredJson) || parseJsonRecord(result.rawJson)
      if (probe) {
        this.forgetVisualState(input, actionParameters)
        // A window shell alone gives no actionable evidence on visual surfaces.
        const count = structuredResult?.['returned_element_count'] ?? structuredResult?.['element_count']
        if (!hasCuaError(result) && (!hasWindowTree(structuredResult, actionParameters) ||
            result.degraded || structuredResult?.['truncated'] === true ||
            typeof count !== 'number' || count <= 1 || hasOnlyWindowChrome(structuredResult))) {
          const deadline = performance.now() + COMPUTER_USE_OBSERVATION_SETTLE_MAX_MS
          do {
            result = await read(actionParameters)
            structuredResult = parseJsonRecord(result.structuredJson) || parseJsonRecord(result.rawJson)
            // Only re-read the original window during launch. Never retry an input
            // or wait for the whole frame to stop changing in a media player.
            if (input.functionName !== COMPUTER_USE_OPEN_APP_NAME || hasCuaError(result) ||
                !hasWindowTree(structuredResult, actionParameters) || !hasOnlyWindowChrome(structuredResult) ||
                structuredResult?.['screenshot_frame_valid'] !== true ||
                !await this.artifactStore.hasBlankContent(result, input.signal)) {
              break
            }
            await delay(COMPUTER_USE_OPEN_APP_POLL_INTERVAL_MS, undefined, { signal: input.signal })
          } while (performance.now() < deadline)
        }
      }
      const driverFailed = hasCuaError(result)
      if (driverFailed && COMPUTER_USE_SCREEN_CAPTURE_ACTIONS.has(action)) {
        this.forgetVisualState(input, actionParameters)
      }
      const launchResolution =
        action === 'launch_app' && structuredResult && launchWindowBaseline
          ? await this.applicationLauncher.resolve(
              runtime.driver,
              input,
              actionParameters,
              structuredResult,
              launchWindowBaseline
            )
          : null
      if (launchResolution) {
        structuredResult = launchResolution.result
      }
      const structuredFailure = this.resultCompactor.getStructuredFailure(structuredResult)
      const treeOnly = action === 'get_window_state' && !recording && !driverFailed &&
        parameters['include_screenshot'] === undefined &&
        parameters['include_accessibility_tree'] !== false &&
        structuredFailure?.code === CUA_SURFACE_IDENTITY_UNPROVEN &&
        structuredResult?.['screenshot_frame_valid'] === false &&
        hasWindowTree(structuredResult, actionParameters)
      const actionFailed = driverFailed || (structuredFailure !== null && !treeOnly)
      if (pointer) {
        if (actionFailed) {
          pointer.close()
        } else if (!sheetEdit && !picker) {
          await pointer.finish()
        }
      }

      let menuPaths: Promise<string[][]> | undefined
      if (!actionFailed && action === 'get_window_state' && structuredResult) {
        if (hasText(since) && !actionParameters['since']) {
          structuredResult['since_status'] = 'no_baseline'
        }
        const labels = await this.rememberSnapshot(input, actionParameters, structuredResult, runtime.driver)
        const pid = structuredResult['pid']
        // Keep menu labels in the observation, separate from trusted guidance.
        if (labels?.size && isWindowId(pid) && runtime.driver.readMenuPaths) {
          // The window is identified. Read menu labels while the same
          // observation's screenshot is being persisted and resized.
          menuPaths = runtime.driver.readMenuPaths(pid, input.signal)
            .then((paths) => paths.filter(([, title]) => title && labels.has(title)))
            .catch(() => [])
        }
      }

      if (structuredResult?.['screenshot_frame_valid'] === false) {
        // Never establish a pixel transform from a frame the backend rejected.
        result.images = []
        this.forgetVisualState(input, actionParameters)
      }
      timings['driver'] = Math.round(performance.now() - driverStartedAt)
      const artifactsStartedAt = performance.now()
      const images = this.artifactStore.persistImages(
        input,
        action,
        structuredResult,
        result,
        this.setOfMarkModeResolver(input)
      )
      const [persistedImages, paths] = await Promise.all([images, menuPaths])
      if (menuPaths) input.signal?.throwIfAborted()
      if (structuredResult && paths?.length) structuredResult['menu_paths'] = paths
      const compactedResult = structuredResult
        ? this.resultCompactor.compact(input, action, structuredResult)
        : null
      this.rememberVisualTransform(
        input,
        action,
        actionParameters,
        persistedImages.transform, structuredResult, compactedResult?.result
      )
      this.rememberVisualStateId(
        input,
        action,
        actionParameters,
        persistedImages.visualStateId
      )
      let primaryResult = this.describeModelCoordinateSpace(
        {
          ...(compactedResult?.result || {
            text: this.artifactStore.buildTextPreview(result.text)
          }),
          ...(persistedImages.visualStateId
            ? { visual_state_id: persistedImages.visualStateId }
            : {})
        },
        persistedImages.transform,
        persistedImages.setOfMark
      )
      timings['artifacts'] = Math.round(performance.now() - artifactsStartedAt)
      const captureStartedAt = performance.now()
      // A modal may take focus between input and observation. On delivery
      // failure, observe the desktop instead of reusing the blocked window.
      // A refused popup has a known parent. Read that exact control's
      // window once, without raising it or treating the refusal as success.
      const popup = actionFailed && action === 'set_value' &&
        isPopupRefusal(primaryResult, structuredFailure?.code || result.errorCode) &&
        isWindowId(actionParameters['pid']) && isWindowId(actionParameters['window_id'])
      let captureParameters: Record<string, unknown> = actionFailed && !popup && !windowOnly
        ? { scope: 'desktop', session: actionParameters['session'] }
        : actionParameters
      const focusChanged = windowOnly && structuredResult?.['focus_restored'] === false
      if (focusChanged && captureAfter) {
        // Input may have opened a separate dialog. Only follow focus for
        // observation, and only within the process that received the input.
        const windows = await this.readWindowInventory(runtime, input, { on_screen_only: true }).catch(() => [])
        const front = getFrontWindow(windows.filter(isVisibleWindow))
        const original = asRecord(actionParameters['target']) ?? actionParameters
        if (front && front['pid'] === original['pid'] && isWindowId(front['window_id'])) {
          captureParameters = {
            pid: front['pid'], window_id: front['window_id'], session: actionParameters['session']
          }
        }
      }
      // A stale or disabled token needs a new snapshot, never a replay. As
      // with AXOpen, keep the error and inspect only the same foreground window.
      const refusedControl = REFUSED_CONTROL_CODES.has(structuredFailure?.code ?? result.errorCode ?? '') &&
        hasText(actionParameters['element_token'])
      if (actionFailed && captureAfter && action === 'click' && (actionParameters['action'] === 'open' || refusedControl) &&
          process.platform === 'darwin' && source?.['kind'] === 'window') {
        const windows = await this.readWindowInventory(runtime, input, { on_screen_only: true }).catch(() => [])
        const front = getFrontWindow(windows.filter(isVisibleWindow))
        if (front && front['pid'] === source['pid'] && front['window_id'] === source['window_id']) {
          captureParameters = actionParameters
        }
      }
      // Hide the input overlay before capturing evidence, not just when the
      // tool returns; its animation otherwise makes unchanged screens differ.
      const recoverObservation = actionFailed && action === 'get_window_state' && Number(settleMs) > 0
      if (captureAfter || recoverObservation) await this.runtimeManager.finishExecution(input)
      // Wait after delivery, so an asynchronous destination can replace the
      // source window before capture. Never replay the input while waiting.
      if (captureAfter && !actionFailed && settleMs > 0) {
        await delay(settleMs)
      }
      // A popup can extend beyond its parent window or own a separate surface.
      const menuAction = (action === 'invoke_menu' && !observeMenuWindow) || (action === 'click' &&
        (actionParameters['button'] === 'right' || actionParameters['action'] === 'show_menu'))
      const capture = (targetParameters: Record<string, unknown>, verifyWindow = false): Promise<CapturedComputerUseState | null> =>
        this.captureStateAfterAction(runtime, input,
          menuAction && !actionFailed && !verifyWindow && !windowOnly
            ? { scope: 'desktop', session: actionParameters['session'] } : targetParameters, action,
          verifyWindow || popup || (observeMenuWindow && !actionFailed),
          recording || actionFailed || menuAction || process.platform !== 'darwin'
            ? undefined : observeMenuWindow ? 'window' : observationOptions.treePreference,
          observeMenuWindow ? menuTitle : undefined)
          .catch((error: unknown) => this.failedCapture(
            input, menuAction && !actionFailed ? { scope: 'desktop' } : targetParameters,
            COMPUTER_USE_CAPTURE_FAILED_ERROR_CODE,
            error instanceof Error ? error.message : String(error)
          ))
      let capturedState: CapturedComputerUseState | null = null
      if ((captureAfter && !(captureActivatedWindow && actionFailed)) || recoverObservation) {
        const panel = observationOptions.returnPanel
        if ((observeMenuWindow || panel) && !actionFailed) {
          // A menu can open a separate window instead of renaming its source.
          // Follow only a newly visible, exact-title destination for observation.
          const deadline = performance.now() + COMPUTER_USE_OBSERVATION_SETTLE_MAX_MS
          while (performance.now() < deadline) {
            const windows = await this.readWindowInventory(runtime, input, { on_screen_only: true }).catch(() => [])
            if (panel) {
              const front = getFrontWindow(windows.filter(isVisibleWindow))
              if (!front || front['pid'] !== panel['pid']) break
              if (front['window_id'] === panel['window_id']) {
                capturedState = await capture({ target: panel, session: actionParameters['session'] }, true)
                break
              }
              if (front['window_id'] !== source?.['window_id']) break
            } else {
              const window = windows.find((item) => item['pid'] === actionParameters['pid'] &&
                item['window_id'] === actionParameters['window_id'])
              if (foreground && input.functionName === action) {
                const front = getFrontWindow(windows.filter(isVisibleWindow))
                if (front && front !== window) {
                  if (front['pid'] === actionParameters['pid'] && isWindowId(front['window_id']) &&
                      front['title'] === menuTitle && !foreground.some((item) => item['window_id'] === front['window_id'])) {
                    capturedState = await capture({
                      pid: front['pid'], window_id: front['window_id'], session: actionParameters['session']
                    }, true)
                  }
                  break
                }
              }
              if (!window || window['title'] === menuTitle) break
            }
            await delay(COMPUTER_USE_DIALOG_POLL_INTERVAL_MS, undefined, { signal: input.signal })
          }
        }
        if (windowBaseline && !actionFailed && (!menuAction || menu)) {
          // A panel can have an ID long before it appears. For visible
          // interactions compare on-screen windows and require actual focus.
          const requireFront = windowOnly || menu || foreground !== undefined
          const previousIds = new Set(windowBaseline.map((window) => window['window_id']))
          const quickCheck = windowOnly && !observationOptions.followNewWindow
          const deadline = performance.now() + COMPUTER_USE_OBSERVATION_SETTLE_MAX_MS
          const checkAt = performance.now() + (action === 'click' ? 0 : COMPUTER_USE_WINDOW_CHANGE_TIMEOUT_MS)
          let pendingPortal = false
          const identified = menu && windowBaseline.some((item) =>
            item['pid'] === followWindowPid && item['window_id'] === actionParameters['window_id'])
          const wait = windowOnly || (identified && opensDialog(actionParameters['path']))
          const originId = windowOnly ? source?.['window_id'] : actionParameters['window_id']
          do {
            const windows = await this.readWindowInventory(runtime, input,
              requireFront ? { on_screen_only: true } : { pid: followWindowPid }).catch(() => [])
            const candidates = windows.filter((window) => window['pid'] === followWindowPid &&
              isVisibleWindow(window) && isWindowId(window['window_id']) &&
              window['window_id'] !== source?.['window_id'] && !previousIds.has(window['window_id']))
            const front = requireFront ? getFrontWindow(windows.filter(isVisibleWindow)) : undefined
            if (windowOnly && source && front && front['pid'] !== followWindowPid &&
                getFrontWindow(windowBaseline.filter(isVisibleWindow))?.['window_id'] === originId) {
              const chooser = await this.gnomeFileChooser(input, source, windows, previousIds)
              if (chooser) {
                capturedState = await capture({ ...chooser, session: actionParameters['session'] }, true)
                break
              }
            }
            // A shortcut or menu can return before the dialog appears.
            // Wait only while the original window remains in front.
            if (candidates.length === 1 && (!menu || identified) && (!requireFront || front === candidates[0])) {
              capturedState = await capture({
                pid: followWindowPid, window_id: candidates[0]!['window_id'], session: actionParameters['session']
              }, true)
              break
            }
            if (!wait || candidates.length || front?.['pid'] !== followWindowPid ||
                front?.['window_id'] !== originId) {
              break
            }
            if (quickCheck && !pendingPortal && performance.now() >= checkAt && isWindowId(followWindowPid)) {
              pendingPortal = await hasPortalRequest(followWindowPid, undefined, input.signal).catch(() => false)
              if (!pendingPortal) {
                break
              }
            }
            await delay(COMPUTER_USE_DIALOG_POLL_INTERVAL_MS, undefined, { signal: input.signal })
          } while (performance.now() < deadline)
        }
        if (!capturedState || capturedState.result['success'] === false) {
          capturedState = await capture(captureParameters,
            (refusedControl && captureParameters === actionParameters) ||
            (observationOptions.followNewWindow && !actionFailed && !menuAction))
        }
      }
      const capturedWindowId = captureParameters['window_id'] ?? asRecord(captureParameters['target'])?.['window_id']
      // macOS can still return pixels for a dismissed sheet with no usable
      // accessibility snapshot. Confirm that it disappeared before following it.
      const verifySave = input.functionName === COMPUTER_USE_BUTTONS_NAME && input.parameters['finish_if_saved'] === true
      if (capturedState && (capturedState.result['success'] === false ||
          ((verifySave || observationOptions.closingPanel || observationOptions.closingOpenPanel) && capturedState.result['degraded'] === true)) && typeof capturedWindowId === 'number' &&
        action !== 'invoke_menu' && !captureActivatedWindow) {
        // Saving or closing a dialog can remove the source window. Return its
        // destination in the same call instead of encouraging a repeated click.
        let destination: CapturedComputerUseState | null = null
        const chooser = this.gnomeChooser
        if (windowOnly && !actionFailed && chooser && chooser.key === getVisualTransformKey(input, actionParameters)) {
          const windows = await this.readWindowInventory(runtime, input).catch(() => [])
          const front = getFrontWindow(windows.filter(isVisibleWindow))
          if (front?.['pid'] === chooser.pid && front['window_id'] === chooser.window_id &&
              !windows.some((item) => item['window_id'] === capturedWindowId)) {
            this.gnomeChooser = undefined
            destination = await capture({
              pid: chooser.pid, window_id: chooser.window_id, session: actionParameters['session']
            }, true)
          }
        }
        if (process.platform === 'darwin' && !actionFailed && source?.['kind'] === 'window') {
          // Closing a sheet can invalidate its window ID. Prefer the newly
          // exposed parent to desktop pixels only after the source is gone.
          const windows = await this.readWindowInventory(runtime, input, { on_screen_only: true }).catch(() => [])
          const front = getFrontWindow(windows.filter(isVisibleWindow))
          if (front && front['pid'] === source['pid'] && isWindowId(front['window_id']) &&
              !windows.some((window) => window['window_id'] === capturedWindowId)) {
            destination = await capture({
              pid: front['pid'], window_id: front['window_id'], session: actionParameters['session']
            }, true)
            if (observationOptions.closingPanel && destination?.result && destination.result['success'] !== false) {
              destination.result['file_panel_closed'] = true
            }
            // Only a fresh window in the same process and a vanished Open
            // sheet justify refreshing the browser. Upload success is unknown.
            if (observationOptions.closingOpenPanel && destination?.result && destination.result['success'] !== false) {
              destination.result['open_panel_closed'] = true
            }
            // The sheet is gone. Attach independent location evidence when the
            // parent document has no pending edits. Never infer it from input.
            const title = destination?.result['window_title']
            if (destination?.visualStateId && destination.result['success'] !== false &&
                isWindowId(front['pid']) && hasText(title) && title === front['title']) {
              const document = await runtime.driver.readSavedDocument?.(front['pid'], title, verifySave, input.signal)
                .catch(() => null)
              if (document) {
                destination.result['document_path'] = document.path
                if (document.textDigest) {
                  destination.result['document_text_sha256'] = document.textDigest
                  destination.result['document_home_path'] = document.homeRelativePath
                }
                destination.result['input_hint'] = 'The focused document has no unsaved edits. Check document_path and content against the request before answering.'
              }
            }
          }
        }
        if (!windowOnly && capturedState.result['success'] === false &&
            (!destination || destination.result['success'] === false)) {
          destination = await capture({ scope: 'desktop', session: actionParameters['session'] })
        }
        if (destination?.visualStateId && destination.result['success'] !== false) {
          const previousTargetError = { ...capturedState.result }
          // The fallback resolved the observation gap; retain diagnostics
          // without an obsolete instruction to capture again.
          delete previousTargetError['recovery']
          capturedState = {
            ...destination,
            result: { ...destination.result, previous_target_error: previousTargetError }
          }
        }
      }
      if (observeMenuWindow && !actionFailed && capturedState && capturedState.result['success'] !== false &&
          capturedState.result['window_title'] !== menuTitle) {
        capturedState.result['recovery'] = 'The expected window title was not observed. Inspect the current state before continuing. Do not repeat the command.'
      }
      const clicked = observationOptions.gnomeClick
      const observed = capturedState?.result
      if (windowOnly && clicked?.dropdown !== undefined && !actionFailed &&
          observed && !observed['selection_pending'] && observed['window_title'] === clicked.title &&
          observed['pid'] === source?.['pid'] && observed['window_id'] === source?.['window_id']) {
        const controls = observed['gnome_dropdowns']
        const current = Array.isArray(controls) ? controls[clicked.dropdown] : undefined
        if (current?.expanded === false && current.value === clicked.name) {
          primaryResult['effect'] = 'confirmed'
          primaryResult['selected_value'] = current.value
        }
      }
      const visualStateUnchanged =
        previousVisualStateId !== undefined &&
        capturedState?.visualStateId === previousVisualStateId &&
        (!observationOptions.followNewWindow || capturedState.result['window_id'] === capturedWindowId) &&
        isComputerUseEffectUncertain(primaryResult['effect'])
      timings['post_action_capture'] = Math.round(performance.now() - captureStartedAt)
      if (visualStateUnchanged) {
        primaryResult = { ...primaryResult, effect: 'suspected_noop' }
      }
      await this.artifactStore.persistCaptureMetadata(persistedImages, primaryResult)
      const structuredArtifact =
        structuredResult && compactedResult?.changed
          ? await this.artifactStore.persistStructuredResult(
              input,
              action,
              structuredResult
            )
          : null
      const artifacts = structuredArtifact
        ? [
            ...persistedImages.artifacts,
            structuredArtifact,
            ...(capturedState?.artifacts || [])
          ]
        : [
            ...persistedImages.artifacts,
            ...(capturedState?.artifacts || [])
          ]
      const modelFiles = capturedState?.modelFiles.length
        ? capturedState.modelFiles
        : persistedImages.modelFiles

      const failureMessage =
        (launchResolution && !launchResolution.ready
          ? 'The application process started, but no usable window became available.'
          : structuredFailure?.message) ||
        result.text ||
        result.errorCode ||
        'Computer-use action failed.'
      const succeeded =
        !actionFailed &&
        launchResolution?.ready !== false
      // Keep the verified popup identity only across this edit and its immediate click.
      if (observationOptions.popoverSequence && action === 'set_value' && succeeded &&
          popoverInput && popoverTokens && foreground) {
        const windowId = getFrontWindow(foreground)?.['window_id']

        if (isWindowId(windowId) && windowId !== (source ?? actionParameters)['window_id']) {
          observationOptions.popoverSequence.edit = {
            windowId, tokens: popoverTokens, confirmed: primaryResult['effect'] === 'confirmed'
          }
        }
      }
      const failureCode = structuredFailure?.code ||
        launchResolution?.errorCode || result.errorCode
      if (failureCode === CUA_SCREENSHOT_CONTEXT_MISSING_ERROR_CODE) {
        // An observation-only image may not establish the driver's input frame.
        // Discard our matching transform rather than repeatedly submitting it.
        this.forgetVisualState(input, actionParameters)
      }
      if (succeeded && action === 'start_recording') {
        runtime.recordingSessionId = input.conversationSessionId
        runtime.releaseRecordingWorker ??= input.retainWorker?.()
      } else if (succeeded && action === 'stop_recording') {
        delete runtime.recordingSessionId
        runtime.releaseRecordingWorker?.()
        delete runtime.releaseRecordingWorker
      }
      // A field readback alone cannot prove that an application saved the item.
      const confirmedPopoverEdit = succeeded && popoverInput && action === 'set_value' &&
        primaryResult['effect'] === 'confirmed' && capturedState && !capturedState.result['recovery'] &&
        capturedState.result['truncated'] === false && hasText(capturedState.result['tree_markdown']) &&
        hasWindowTree(capturedState.result, actionParameters)
      const successMessage = focusChanged
        ? result.text
        : visualStateUnchanged
          ? 'Computer input was delivered, but the captured interface did not change. Treat the intended effect as unverified.'
          : this.getSuccessMessage(primaryResult)
      const selectionHint = windowOnly && capturedState?.result['selection_pending']
        ? capturedState.result['input_hint'] : undefined
      const recovery = treeOnly
        ? 'Use the current accessibility tree and element tokens. Window pixels are unavailable.'
        : selectionHint || capturedState?.result['recovery'] ||
          this.getActionRecovery(primaryResult, actionParameters, failureCode, windowOnly)

      return {
        success: succeeded,
        message: succeeded
          ? successMessage
          : failureMessage,
        output: this.boundWindowObservation({
          action,
          ...(!succeeded ? { success: false } : {}),
          result: primaryResult,
          ...(recovery ? { recovery } : {}),
          ...(capturedState ? {
            post_action_state: capturedState.result,
            next_step: capturedState.result['success'] === false
              ? 'Input may have landed, but the post-action observation failed. Follow its recovery diagnostics before another pixel action; do not replay input solely because capture failed.'
              : selectionHint || (confirmedPopoverEdit ? POPOVER_COMPLETION
                : 'Inspect the fresh post-action state before continuing. Inspect new windows/dialogs instead of restoring the previous window. For loading destinations observe with settle_ms; reuse current evidence and never replay input solely because capture failed.')
          } : {}),
          ...(visualStateUnchanged
            ? {
                visual_change: {
                  status: 'unchanged',
                  comparison: 'exact_capture'
                }
              }
            : {}),
          ...(result.text && !compactedResult?.changed && result.text !== primaryResult['summary']
            ? { summary: this.artifactStore.buildTextPreview(succeeded ? result.text : failureMessage) }
            : {}),
          // Canonical JSON already carries the action evidence. A second typed
          // mirror can crowd the fresh interface out of the bounded preview.
          ...(result.action && (!hasText(primaryResult['effect']) || !hasText(primaryResult['route']))
            ? { action_result: result.action } : {}),
          ...(result.verification
            // Native verification uses u64 counters. Preserve their precision
            // as decimal strings so the tool worker can send the evidence.
            ? { verification: {
                ...result.verification,
                elapsedMs: String(result.verification.elapsedMs),
                samples: String(result.verification.samples),
                predicates: result.verification.predicates.map((predicate) => ({
                  ...predicate,
                  index: String(predicate.index)
                }))
              } }
            : {}),
          ...(artifacts.length > 0 ? { artifacts } : {}),
          ...(!succeeded && failureCode
            ? {
                error_code: failureCode
              }
            : {}),
          degraded: result.degraded || treeOnly
        }),
        ...(modelFiles.length > 0 ? { modelFiles } : {})
      }
    } catch (error) {
      if (COMPUTER_USE_SCREEN_CAPTURE_ACTIONS.has(action)) this.forgetVisualState(input, parameters)
      return this.executionFailure(error)
    } finally {
      pointer?.close()
      // Keep stage timings in diagnostic logs; the agent already tracks total
      // tool and model latency, including turns interrupted by the owner.
      LogHelper.debug(`Computer-use ${action} timings (ms): ${JSON.stringify({
        ...timings, total: Math.round(performance.now() - startedAt)
      })}`)
    }
  }

  /**
   * Opens a registered app once and resolves its live window independently of the launch PID.
   */
  private async openApplication(
    input: ToolExecutionContext,
    parameters: Record<string, unknown>
  ): Promise<ToolRuntimeResult> {
    if (parameters['folder_path'] !== undefined) {
      if (Object.keys(parameters).some((key) => key !== 'folder_path')) {
        return this.failure('Use folder_path alone to open a folder in the Linux file manager.')
      }
      return openLinuxFolder(parameters['folder_path'], input.signal)
    }

    const appName = parameters['app_name']
    const requestedBundle = parameters['bundle_id']
    const selector = hasText(requestedBundle) ? 'bundle_id' : 'name'
    const requested = hasText(requestedBundle) ? requestedBundle : appName
    if (!hasText(requested) || (hasText(appName) && hasText(requestedBundle))) {
      return this.failure('Supply one exact app_name or bundle_id to open.')
    }

    const runtime = await this.runtimeManager.get(input)
    const mac = process.platform === 'darwin'
    const windowOnly = runtime.driver.desktopSetup === CuaDesktopSetupState.GnomeWindows
    // Read both inventories inside the authorized call. Drain both before
    // releasing the serial driver, including on cancellation or failure.
    const [inventory, views] = await Promise.allSettled([
      this.readApplicationInventory(runtime, input),
      mac || windowOnly ? this.readWindowInventory(runtime, input, { on_screen_only: !windowOnly }) : []
    ])
    input.signal?.throwIfAborted()
    if (inventory.status === 'rejected') throw inventory.reason
    if (views.status === 'rejected') throw views.reason
    const applications = inventory.value
    const matches = await matchRegisteredApplications(
      runtime.driver, applications, windowOnly ? [] : views.value, selector, requested, input.signal
    )
    const linux = process.platform === 'linux'
    const application = matches[0]
    const name = application?.['name']
    const bundleId = application?.['bundle_id']

    if (!application || !hasText(name)) {
      if (linux) {
        return this.failure('No registered application matched. No launch was sent. Use list_apps to find the exact application name.' +
          linuxAppSuggestions(applications, requested))
      }
      return this.failure('No registered application matched. Use list_apps to find the exact application name.')
    }

    // Linux lists a desktop entry once per process. Its helpers can run
    // without windows, so keep their PIDs until we can check window ownership.
    const registration = linux && hasText(bundleId) ? getApplicationIdentity(application) : null
    if (matches.length > 1 &&
        (!registration || matches.some((app) => getApplicationIdentity(app) !== registration))) {
      if (linux) {
        return this.failure('More than one application matched. Choose an exact bundle_id.' +
          linuxAppSuggestions(matches))
      }
      return this.failure('More than one application matched. Use list_apps to find a unique registered identity.')
    }

    const launchPath = application['launch_path']
    const registeredIdentity = hasText(bundleId) ? { bundle_id: bundleId } : { name }

    const destination = parameters['menu_destination']
    const newDocument = parameters['new_document'] === true
    const shortcut = parameters['shortcut']
    const macAction = destination != null || newDocument
    const launchAction = macAction || shortcut != null
    if (macAction && (!mac || shortcut != null || (destination != null && (!hasText(destination) || newDocument)))) {
      return this.failure('Use a folder destination or new document alone on macOS.')
    }
    if (launchAction && (parameters[COMPUTER_USE_CAPTURE_AFTER_PARAMETER] === false || parameters['wait_for_rows'] === true)) {
      return this.failure('Launch actions require capture and cannot wait for rows.')
    }
    if (shortcut != null && expandKeyboardStep({ keys: shortcut })?.['action'] !== 'hotkey') {
      return this.failure('Supply one shortcut as an array of modifiers and a key.')
    }

    input.signal?.throwIfAborted()
    const pid = application['pid']
    if (mac) {
      if (hasText(bundleId)) assertOpenableBundle(bundleId)
      // A unique name alone does not make a duplicated launch ID safe.
      if (applications.some((app) => app !== application && (
        (hasText(bundleId) && app['bundle_id'] === bundleId) || (isWindowId(pid) && app['pid'] === pid)
      )) || (isWindowId(pid) && application['running'] === false)) {
        return this.failure('Application identity is ambiguous. Inspect list_apps and list_windows before continuing.')
      }
    }
    const visible = views.value.filter(isVisibleWindow)
    // The Linux registry includes renderer processes. Only a matching PID
    // in this compositor session can own the existing application window.
    const owners = new Set((windowOnly ? matches.map((app) => app['pid']) : [pid]).filter(isWindowId))
    const ownedWindows = (windowOnly ? views.value : visible).filter((window) =>
      isWindowId(window['pid']) && owners.has(window['pid'])
    )
    // An explicit open can restore a sole hidden window. Never start a
    // duplicate process just because the compositor hasn't mapped it yet.
    const candidates = windowOnly && ownedWindows.length > 1
      ? ownedWindows.filter(isVisibleWindow) : ownedWindows
    const existing = getFrontWindow(candidates)
    if (ownedWindows.length && (!existing || !isWindowId(existing['window_id']))) {
      return this.failure('The app has no unique front window. Inspect list_windows and select the intended window.')
    }
    const previousFront = getFrontWindow(visible)
    const active = existing && application['active'] === true && previousFront === existing
    let handoffFailure: string | undefined
    if (windowOnly && existing) {
      // A modal panel can block activation of its owner. Inspect the
      // existing request without replaying a launch shortcut in the panel.
      if (ownedWindows.length === 1 && previousFront && previousFront !== existing) {
        const chooser = await this.gnomeFileChooser(input, existing, visible)
        if (chooser) {
          if (parameters[COMPUTER_USE_CAPTURE_AFTER_PARAMETER] === false) {
            return this.failure('A file chooser is already open for this application. Inspect its window before continuing.')
          }
          const panel = await this.observeExactWindow(input, chooser)
          if (panel.success) {
            panel.message = 'A file chooser is already open for this application. No shortcut was sent.'
          }
          return panel
        }
      }
      const raised = await this.executeAction(input, 'bring_to_front', {
        pid: existing['pid'], window_id: existing['window_id'], capture_after: false
      })
      if (!raised.success) {
        return raised
      }
    } else if (!active && hasText(bundleId) && runtime.driver.openRegisteredApplication) {
      // LaunchServices normally reuses the running instance. Never continue
      // into a different window if the app changed focus during activation.
      await runtime.driver.openRegisteredApplication(bundleId, input.signal)
      if (existing) {
        // macOS can acknowledge activation one frame before the stacking order
        // changes. Only wait while the previous window is still in front.
        for (let attempt = 0; ; attempt++) {
          const current = await this.readWindowInventory(runtime, input, { on_screen_only: true })
          const front = getFrontWindow(current.filter(isVisibleWindow))
          if (front?.['pid'] === pid && front?.['window_id'] === existing['window_id']) break
          if (!front || !previousFront || front['pid'] !== previousFront['pid'] ||
              front['window_id'] !== previousFront['window_id'] || attempt >= MACOS_INITIAL_WINDOW_CHECKS) {
            return this.failure('The requested window did not come forward. Inspect list_windows before continuing.')
          }
          await delay(MACOS_INITIAL_WINDOW_INTERVAL_MS, undefined, { signal: input.signal })
        }
      }
    } else if (!active) {
      const action = 'launch_app'
      // Linux desktop IDs identify inventory entries, but the launcher ignores them.
      const linuxIdentity = hasText(launchPath) ? { launch_path: launchPath } : { name }
      const args = await this.runtimeManager.prepareParameters(
        runtime,
        input,
        action,
        linux ? linuxIdentity : registeredIdentity
      )
      const result = await this.callAction(runtime.driver, input, action, args)

      if (hasCuaError(result)) {
        const message = result.text || 'The application open request failed.'
        const error = parseJsonRecord(result.structuredJson) ?? parseJsonRecord(result.rawJson)
        const code = error?.['code'] ?? result.errorCode
        if (!windowOnly || !registration || code !== LAUNCH_HANDOFF_TIMEOUT) {
          return this.failure(message)
        }
        // D-Bus can reuse a running service. Reconcile its registered
        // owner with Shell once more without repeating the launch.
        handoffFailure = message
      }
    }

    const receipt = { app_name: name, ...registeredIdentity, open_requested: true }
    const capture = parameters[COMPUTER_USE_CAPTURE_AFTER_PARAMETER] !== false
    if (!capture && !handoffFailure) {
      return { success: true, message: `Opened ${name}.`, output: { result: receipt } }
    }

    const identity = hasText(bundleId) ? 'bundle_id' : hasText(launchPath) ? 'launch_path' : 'name'
    const deadline = performance.now() + COMPUTER_USE_OPEN_APP_WAIT_MS
    let running = handoffFailure ? [] : matches
    let windowChecks = 0

    do {
      const pids = running.map((app) => app['pid']).filter(isWindowId)

      if (pids.length === 1 || (registration && pids.length > 1)) {
        const windows = existing ? [existing] : await this.readWindowInventory(runtime, input, {
          on_screen_only: !linux,
          ...(!mac && pids.length === 1 ? { pid: pids[0] } : {})
        }).catch(() => null)

        if (!windows) {
          break
        }

        // A Linux background launch may expose a single accessible window
        // before the compositor reports it on screen.
        const owned = windows.filter((item) => {
          const pid = item['pid']

          return isWindowId(pid) && pids.includes(pid) && isWindowId(item['window_id'])
        })
        // A new Shell actor can exist before Mutter has put it on the
        // stack. Wait for its first paint instead of trying to activate it.
        const window = linux && owned.length === 1 && (!windowOnly || existing)
          ? owned[0]
          : getFrontWindow(owned.filter(isVisibleWindow))

        if (window && (!mac || existing || getFrontWindow(windows.filter(isVisibleWindow)) === window)) {
          const target = { pid: window['pid'], window_id: window['window_id'] }
          if (!capture) {
            return { success: true, message: `Opened ${name}.`, output: { result: { ...receipt, ...target } } }
          }
          // A live table can expose its toolbar several seconds before its
          // first rows. Poll locally only when the model needs table data.
          const waitForRows = mac && parameters['wait_for_rows'] === true
          if (waitForRows) await this.waitForWindowRows(runtime, input, target, deadline)
          const observation = await this.observeExactWindow(input, {
            ...target, ...(waitForRows ? { include_screenshot: true } : {})
          })

          // A longer launch wait cannot establish ownership of refused pixels.
          // Keep the launch receipt so the caller does not open the app again.
          const code = observation.output['error_code']
          if (!observation.success &&
              (code === CUA_SURFACE_IDENTITY_UNPROVEN || code === CUA_GNOME_CAPTURE_UNAVAILABLE)) {
            return {
              ...observation,
              output: {
                ...observation.output,
                open_requested: true,
                window_ready: false
              }
            }
          }

          // Never redirect an existing-window request to a replacement window.
          if (existing && !observation.success) return observation
          if (observation.success && (observation.modelFiles?.length ||
              hasWindowTree(asRecord(observation.output['result']), target))) {
            if (launchAction) {
              const state = asRecord(observation.output['result'])
              if (state && hasWindowTree(state, target) && !state['truncated'] && isWindowId(target.pid)) {
                const result = await this.tryLaunchAction(runtime, input, { ...target, pid: target.pid },
                  state, hasText(destination) ? destination : undefined, shortcut)
                if (result) return result
              }
              input.signal?.throwIfAborted()
              const message = `Opened ${name}. No follow-up input sent. Check the current window.`
              return { ...observation, message, output: { ...observation.output, next_step: message } }
            }
            return {
              ...observation,
              message: `Opened ${name} and inspected its window.`,
              output: { ...observation.output, open_requested: true, window_ready: true }
            }
          }
        }
      }

      if (existing) break
      // Once a process registers, its window often follows within a few
      // frames. Check only the window list briefly before rescanning all apps.
      if (mac && pids.length === 1 && windowChecks++ < MACOS_INITIAL_WINDOW_CHECKS) {
        await delay(MACOS_INITIAL_WINDOW_INTERVAL_MS, undefined, { signal: input.signal })
        continue
      }
      if (!mac || running !== matches || pids.length) {
        await delay(COMPUTER_USE_OPEN_APP_POLL_INTERVAL_MS, undefined, { signal: input.signal })
      }

      // A launcher or updater can exit before the real app registers. Refresh
      // its process by registered identity instead of reusing the launch PID.
      const currentApplications = await this.readApplicationInventory(runtime, input).catch(() => null)
      if (!currentApplications) {
        break
      }
      running = currentApplications.filter((app) =>
        registration ? getApplicationIdentity(app) === registration : app[identity] === application[identity]
      )
    } while (performance.now() < deadline)

    input.signal?.throwIfAborted()
    if (handoffFailure) {
      return this.failure(handoffFailure)
    }
    return {
      success: true,
      message: `${name} accepted the open request. Its window is still unavailable.`,
      output: {
        result: { ...receipt, window_ready: false },
        recovery: 'Observe the named app again if its window is needed. The open request was already sent.'
      }
    }
  }

  private async gnomeFileChooser(
    input: ToolExecutionContext,
    owner: Record<string, unknown>,
    windows: Record<string, unknown>[],
    previousIds?: Set<unknown>
  ): Promise<{ pid: number, window_id: number } | undefined> {
    const chooser = await findGnomeFileChooser(owner, windows, previousIds, input.signal)
    if (!chooser || !isWindowId(owner['pid']) || !isWindowId(owner['window_id'])) {
      return
    }

    this.gnomeChooser = {
      key: getVisualTransformKey(input, chooser), pid: owner['pid'], window_id: owner['window_id']
    }
    return chooser
  }

  /** Resolve one optional launch action against the observed window, then reuse normal input checks. */
  private async tryLaunchAction(
    runtime: ManagedComputerUseRuntime,
    input: ToolExecutionContext,
    target: { pid: number, window_id: unknown },
    state: Record<string, unknown>,
    destination?: string,
    shortcut?: unknown
  ): Promise<ToolRuntimeResult | null> {
    let action: string
    let args: Record<string, unknown>
    if (shortcut != null) {
      // Reuse act's target checks and post-action capture. Never send a second
      // input based on the window that existed before the shortcut.
      action = COMPUTER_USE_FOCUSED_SEQUENCE_NAME
      args = {
        target: { kind: 'window', ...target },
        steps: [{ keys: shortcut }],
        ...(runtime.driver.desktopSetup === CuaDesktopSetupState.GnomeWindows ? { follow_new_window: true } : {})
      }
    } else if (destination) {
      const paths = state['menu_paths']
      if (!Array.isArray(paths) || !paths.length) return null
      // A translation is only a lookup key. Never invent a menu path or
      // fall back to a different command if the exact match was ambiguous.
      const find = (title: string): string[][] => paths.filter((path) =>
        Array.isArray(path) && path.length === 2 && path[1] === title)
      let title = destination
      let matches = find(title)
      if (!matches.length) {
        const localized = await runtime.driver.localizeFolderTitle?.(title, input.signal).catch(() => null)
        if (!localized) return null
        title = localized
        matches = find(title)
      }
      if (matches.length !== 1 || state['window_title'] === title) return null
      action = 'invoke_menu'
      args = { ...target, path: matches[0], wait_for_title: title }
    } else {
      const button = await runtime.driver.readNewDocumentButton?.(target.pid, input.signal).catch(() => null)
      if (!button) return null
      action = COMPUTER_USE_BUTTONS_NAME
      args = { ...target, buttons: [button] }
    }

    // Never redirect input to a different window that took focus during launch.
    const windows = await this.readWindowInventory(runtime, input, { on_screen_only: true }).catch(() => [])
    const front = getFrontWindow(windows.filter(isVisibleWindow))
    if (front?.['pid'] !== target.pid || front['window_id'] !== target.window_id) return null
    if (shortcut != null && (front['focused'] === false || front['role'] === 'AXSheet' ||
        front['subrole'] === 'AXDialog' || this.sheet?.window === getVisualTransformKey(input, target))) return null
    return this.executeAction({ ...input, parameters: args }, action, args)
  }

  /** Wait for native rows, then let a fresh frame show the actual sort and values. */
  private async waitForWindowRows(
    runtime: ManagedComputerUseRuntime,
    input: ToolExecutionContext,
    target: Record<string, unknown>,
    deadline: number
  ): Promise<void> {
    const remaining = Math.ceil(deadline - performance.now())
    if (remaining <= 0) return
    // If macOS cannot identify a single table window, fall back to exact
    // window captures within the same deadline.
    if (runtime.driver.waitForTableRows && isWindowId(target['pid'])) {
      const ready = await runtime.driver.waitForTableRows(target['pid'], remaining, input.signal).catch(() => false)
      input.signal?.throwIfAborted()
      if (ready || performance.now() >= deadline) return
    }
    const args = await this.runtimeManager.prepareParameters(runtime, input, 'get_window_state', {
      ...this.applyObservationDefaults('get_window_state', target),
      include_screenshot: false, tree_format: 'elements'
    })
    while (performance.now() < deadline) {
      const result = await this.callAction(runtime.driver, input, 'get_window_state', args)
      this.forgetVisualState(input, target)
      const state = parseJsonRecord(result.structuredJson) || parseJsonRecord(result.rawJson)
      if (hasCuaError(result) || !state || state['pid'] !== target['pid'] ||
          state['window_id'] !== target['window_id'] || !Array.isArray(state['elements']) ||
          state['elements'].some((item) => asRecord(item)?.['role'] === 'AXRow')) return
      await delay(TABLE_POLL_INTERVAL_MS, undefined, { signal: input.signal })
    }
  }

  /** Reads registered applications with their current native process identities. */
  private async readApplicationInventory(
    runtime: ManagedComputerUseRuntime,
    input: ToolExecutionContext
  ): Promise<Record<string, unknown>[]> {
    const result = await this.callAction(runtime.driver, input, 'list_apps', {})
    const state = parseJsonRecord(result.structuredJson) || parseJsonRecord(result.rawJson)
    if (hasCuaError(result) || result.degraded || !Array.isArray(state?.['apps'])) {
      throw new Error(result.text || 'Application identity could not be established.')
    }
    return state['apps'].map(asRecord).filter((app): app is Record<string, unknown> => app !== null)
  }

  /**
   * Resolve and inspect the requested window in one read-only operation.
   */
  private async observeWindow(
    input: ToolExecutionContext,
    parameters: Record<string, unknown>
  ): Promise<ToolRuntimeResult> {
    const {
      pid, window_id: windowId, app_name: appName, window_title: title, include_screenshot: screenshot
    } = parameters
    const exact = pid !== undefined || windowId !== undefined
    if ((exact && (!isWindowId(pid) || !isWindowId(windowId) || appName !== undefined || title !== undefined)) ||
        (appName !== undefined && !hasText(appName)) || (title !== undefined && !hasText(title))) {
      return this.failure('Choose an app or window title, or supply both observed pid and window_id.')
    }
    const options = {
      ...(hasText(parameters['query']) ? { query: parameters['query'] } : {}),
      ...(hasText(parameters['since']) ? { since: parameters['since'] } : {}),
      ...(typeof screenshot === 'boolean' ? { include_screenshot: screenshot } : {})
    }
    if (exact) {
      // A direct ID can also refer to a covered window. Keep the inspection
      // passive and never infer permission to activate from an unknown order.
      const windows = process.platform === 'darwin' || this.wantsLive(input)
        ? await this.readWindowInventory(await this.runtimeManager.get(input), input, { on_screen_only: true }).catch(() => [])
        : []
      const target = input.functionName === 'get_window_state' ? parameters : { ...options, pid, window_id: windowId }
      return this.observeExactWindow(input, target, undefined,
        getFrontWindow(windows.filter(isVisibleWindow)))
    }
    const name = hasText(appName) ? appName.trim().toLowerCase() : undefined
    const runtime = await this.runtimeManager.get(input)
    // Only an authorized observe call can start this work. If listing needs
    // no session, resolve its target while the driver starts the named session.
    // Drain both operations on failure before releasing the serial driver.
    const [inventory, session] = await Promise.allSettled([
      this.readWindowInventory(runtime, input, { on_screen_only: true }),
      runtime.sessionAwareActions.has('get_window_state') && !runtime.sessionAwareActions.has('list_windows')
        ? this.runtimeManager.ensureSession(runtime, input) : undefined
    ])
    input.signal?.throwIfAborted()
    if (inventory.status === 'rejected') {
      throw inventory.reason
    }
    if (session.status === 'rejected') {
      throw session.reason
    }

    // GNOME provides a document title in app_name. Join the exact desktop
    // registration to the Shell window instead of trusting a window title.
    const registered = name && runtime.driver.desktopSetup === CuaDesktopSetupState.GnomeWindows
      ? await matchRegisteredApplications(
          runtime.driver, await this.readApplicationInventory(runtime, input), [], 'name', name, input.signal
        )
      : undefined
    const matchesWindow = (window: Record<string, unknown>): boolean =>
      isVisibleWindow(window) && isWindowId(window['pid']) && isWindowId(window['window_id']) &&
      (title === undefined || window['title'] === title) &&
      (registered ? registered.some((app) => app['pid'] === window['pid']) :
        name === undefined || (typeof window['app_name'] === 'string' && window['app_name'].toLowerCase() === name))
    let current = inventory.value
    let windows = current.filter(matchesWindow)

    // Passive observation must never raise a background window. Give an
    // already registered process time to publish its compositor surface.
    if (!windows.length && registered?.some((app) => isWindowId(app['pid']))) {
      const deadline = performance.now() + COMPUTER_USE_OBSERVATION_SETTLE_MAX_MS
      while (!windows.length && performance.now() < deadline) {
        await delay(COMPUTER_USE_OPEN_APP_POLL_INTERVAL_MS, undefined, { signal: input.signal })
        current = await this.readWindowInventory(runtime, input, { on_screen_only: true })
        windows = current.filter(matchesWindow)
      }
    }
    if (title !== undefined && windows.length !== 1) {
      return this.failure('The title must identify one visible window. Inspect list_windows before continuing.')
    }
    if (name && windows.length === 0) {
      if (registered?.length) {
        return this.failure('The application is registered but has no visible window. Observation cannot launch it. If opening it was requested, use open_app with the same app_name.')
      }
      return this.failure(`No visible window matched ${JSON.stringify(appName)}. Use list_apps or list_windows to locate it.`)
    }
    // Array position is not a stacking-order guarantee. Missing or tied z-order
    // requires explicit discovery; never guess a target or activate an app.
    if (windows.length === 0 || ((name === undefined || windows.length > 1) &&
        windows.some((window) => !Number.isSafeInteger(window['z_index'])))) {
      return this.failure('A unique frontmost window could not be established. Use list_windows, then get_window_state with the intended pid/window_id.')
    }
    const window = getFrontWindow(windows)
    if (!window) {
      return this.failure('Frontmost window order is ambiguous. Use list_windows, then inspect the intended pid/window_id.')
    }

    const front = getFrontWindow(current.filter(isVisibleWindow))
    // An app-level search can land on a separate, empty popup surface.
    // Resolve its AX host once. Never redirect exact window or live requests.
    if (process.platform === 'darwin' && name && title === undefined && front === window &&
        !hasText(window['title']) && windows.length > 1 && !parameters['since'] && parameters['live'] !== true) {
      const host = await this.readPopoverHost(runtime, input, window).catch(() => undefined)
      input.signal?.throwIfAborted()
      if (isWindowId(host) && host !== window['window_id'] &&
          windows.some((item) => item['pid'] === window['pid'] && item['window_id'] === host)) {
        // A filtered tree drops sibling controls. A host read must never grant
        // permission to raise the parent over the active popup.
        return this.observeExactWindow(input, {
          pid: window['pid'], window_id: host, include_screenshot: screenshot ?? false
        })
      }
    }
    return this.observeExactWindow(input, {
      ...options,
      pid: window['pid'],
      window_id: window['window_id']
    }, typeof title === 'string' ? title : undefined, front)
  }

  /** Only the driver's exact popup observation can identify an AX host. */
  private async readPopoverHost(
    runtime: ManagedComputerUseRuntime, input: ToolExecutionContext, front: Record<string, unknown>
  ): Promise<unknown> {
    const args = await this.runtimeManager.prepareParameters(runtime, input, 'get_window_state', {
      pid: front['pid'], window_id: front['window_id'], include_screenshot: false
    })
    const observed = await this.callDriverAction(runtime.driver, 'get_window_state', args, input.signal)
    const popup = parseJsonRecord(observed.structuredJson) ?? parseJsonRecord(observed.rawJson)

    if (popup && !hasCuaError(observed) && popup['success'] !== false && popup['status'] !== 'error' &&
        popup['pid'] === front['pid'] && popup['window_id'] === front['window_id']) {
      return popup['ax_host_window_id']
    }

    return undefined
  }

  /**
   * Foreground delivery restores the previous app after each input. Make the
   * target persistent on the first authorized input after a passive read.
   * A subsequent focus change belongs to the owner and must stop the action.
   */
  private async prepareWindowInput(
    runtime: ManagedComputerUseRuntime, input: ToolExecutionContext, target: Record<string, unknown>, popoverInput = false
  ): Promise<Record<string, unknown>[] | undefined> {
    if (process.platform !== 'darwin' || !isWindowId(target['window_id'])) return
    const interaction = this.interactionWindows.get(getVisualTransformKey(input, { scope: 'desktop' }))
    if (!interaction || interaction.pid !== target['pid']) return

    const windows = (await this.readWindowInventory(runtime, input, { on_screen_only: true })).filter(isVisibleWindow)
    const front = getFrontWindow(windows)
    const passive = interaction.passive
    delete interaction.passive
    const matches = (window: Record<string, unknown>): boolean =>
      window['pid'] === target['pid'] && window['window_id'] === target['window_id']
    if (front && matches(front)) return windows
    // A macOS popover can own the foreground while its controls belong to
    // the parent AX window. Confirm the live host without raising the parent.
    if (popoverInput && front && front['pid'] === target['pid'] && isWindowId(front['window_id']) && windows.some(matches)) {
      if (await this.readPopoverHost(runtime, input, front) === target['window_id']) {
        const current = (await this.readWindowInventory(runtime, input, { on_screen_only: true })).filter(isVisibleWindow)
        const active = getFrontWindow(current)
        if (active && active['pid'] === front['pid'] && active['window_id'] === front['window_id'] && current.some(matches)) {
          return current
        }
      }
      throw new Error('The foreground popover could not be verified. No input was sent.')
    }
    if (!front || !passive || passive.windowId !== target['window_id'] ||
        passive.front !== getVisualTransformKey(input, front) || !windows.some(matches)) {
      throw new ForegroundChangedError('The foreground changed. Inspect the current window before continuing. No input was sent.')
    }
    // A passive read of the host is useful for its controls, but raising it
    // over its own popover can dismiss the editor or redirect a keystroke.
    if (passive.hasPopover && front['pid'] === target['pid'] &&
        await this.readPopoverHost(runtime, input, front) === target['window_id']) {
      throw new ForegroundChangedError('The popover is still in front of its parent. No input was sent.')
    }
    const activation = await this.executeAction(input, 'bring_to_front', {
      pid: target['pid'], window_id: target['window_id'], [COMPUTER_USE_CAPTURE_AFTER_PARAMETER]: false
    })
    if (!activation.success) throw new Error(activation.message)
    const current = (await this.readWindowInventory(runtime, input, { on_screen_only: true })).filter(isVisibleWindow)
    const raised = getFrontWindow(current)
    if (!raised || !matches(raised)) throw new Error('The exact window did not come forward. No input was sent.')
    return current
  }

  /** Reads native window identities before any model-facing result trimming. */
  private async readWindowInventory(
    runtime: ManagedComputerUseRuntime,
    input: ToolExecutionContext,
    parameters: Record<string, unknown> = {}
  ): Promise<Record<string, unknown>[]> {
    const result = await this.callAction(runtime.driver, input, 'list_windows', { on_screen_only: false, ...parameters })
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

  /** Retain passive SDK reads for diffs, accessibility and compositor captures. */
  private wantsLive(input: ToolExecutionContext): input is ToolExecutionContext & {
    getDriverPath: NonNullable<ToolExecutionContext['getDriverPath']>
    conversationSessionId: string
  } {
    return input.functionName === 'observe' && input.parameters['live'] !== false &&
      !input.parameters['since'] && input.parameters['include_screenshot'] !== false &&
      !!input.getDriverPath && !!input.conversationSessionId &&
      (!isCuaWaylandSession(process.platform, process.env) || input.parameters['live'] === true)
  }

  /**
   * Wayland requires a compositor watch. A sampled view cannot prove that
   * the authorized window kept focus between consecutive turns.
   */
  private async canObserveLive(input: ToolExecutionContext): Promise<boolean> {
    const runtime = await this.runtimeManager.get(input)

    return runtime.recordingSessionId === undefined &&
      (!isCuaWaylandSession(process.platform, process.env) ||
        runtime.driver.desktopSetup === CuaDesktopSetupState.GnomeLive)
  }

  /** Binds the observation to the window resolved by this call. */
  private async observeExactWindow(
    input: ToolExecutionContext,
    parameters: Record<string, unknown>,
    expectedTitle?: string,
    front?: Record<string, unknown>
  ): Promise<ToolRuntimeResult> {
    const requestedPid = parameters['pid']
    const requestedWindow = parameters['window_id']
    // A screenshot refresh must not silently drop native custom actions.
    // Explicit live requests still opt into the live driver's smaller action set.
    const nativeActions = this.observedControls?.customActions &&
      this.observedControls.window === getVisualTransformKey(input, parameters)
    if (this.wantsLive(input) && (!nativeActions || input.parameters['live'] === true) &&
        isWindowId(requestedPid) && isWindowId(requestedWindow) &&
        front?.['pid'] === requestedPid && front['window_id'] === requestedWindow &&
        await this.canObserveLive(input)) {
      try {
        // Load MCP only for an eligible foreground window on the executing device.
        const { CuaLive } = await import('./cua/cua-live')
        const binary = await input.getDriverPath('live')
        await this.checkSequenceWindow(input, parameters, expectedTitle, false)
        this.forgetVisualState(input, parameters)
        this.live = new CuaLive(
          binary, input.profileName, input.conversationSessionId,
          requestedPid, requestedWindow, this.artifactStore
        )
        return await this.live.observe(input)
      } catch {
        // Only the passive read can fall back. Never retry a dispatched edit.
        await this.closeLive()
        input.signal?.throwIfAborted()
        input.onProgress?.({
          source: 'log', message: 'I could not start live observation. I will read the window directly.'
        })
      }
    }
    const observation = await this.executeAction({ ...input, parameters }, 'get_window_state', parameters, {
      preferAccessibility: input.functionName !== 'get_window_state' && process.platform === 'darwin' &&
        parameters['include_screenshot'] === undefined &&
        !parameters['query'] && !parameters['since']
    })
    const state = asRecord(observation.output['result'])
    const pid = state?.['pid']
    const windowId = state?.['window_id']
    if (!observation.success) {
      return observation
    }
    if (pid !== parameters['pid'] || windowId !== parameters['window_id'] ||
        (expectedTitle !== undefined && state?.['window_title'] !== expectedTitle)) {
      this.forgetVisualState(input, parameters)
      return this.failure('The observation did not identify the exact requested window. Refresh the window list.')
    }

    if (process.platform === 'darwin' && isWindowId(pid) && isWindowId(windowId)) {
      const passive = front && isWindowId(front['pid']) && isWindowId(front['window_id']) &&
        (front['pid'] !== pid || front['window_id'] !== windowId)
        ? {
            windowId,
            front: getVisualTransformKey(input, front),
            hasPopover: !!this.revisions.get(getVisualTransformKey(input, parameters))?.popoverTokens
          } : undefined
      this.rememberVisualState(this.interactionWindows, getVisualTransformKey(input, { scope: 'desktop' }), { pid, passive })
    }
    return {
      ...observation,
      // Put the explicit target before the potentially long tree so a bounded
      // preview still tells the model which window owns these coordinates.
      output: {
        capture_target: { kind: 'window', pid, window_id: windowId },
        ...observation.output
      }
    }
  }

  /**
   * Provides one recovery decision for both individual and batched actions.
   */
  private getActionRecovery(
    result: Record<string, unknown>,
    parameters: Record<string, unknown>,
    failureCode?: string,
    windowOnly = false
  ): string | null {
    if (failureCode === CUA_SESSION_ENDED_ERROR_CODE) {
      return 'Automatic session recovery failed. Report this technical blocker and preserve completed work; do not ask the owner to restart an unspecified computer-use session.'
    }
    const exactWindow = asRecord(asRecord(result['background_input'])?.['exact_window'])
    const host = result['ax_host_window_id']
    const pid = result['pid']
    if (process.platform === 'darwin' && isWindowId(host) && isWindowId(pid) &&
        pid === parameters['pid'] && result['window_id'] === parameters['window_id'] &&
        isWindowId(result['window_id']) && host !== result['window_id']) {
      const args = JSON.stringify({ pid, window_id: host, live: false })

      return `The popup controls belong to the parent window. Call observe with exactly ${args}. Use its capture_target and fresh element_token for the popup control. Verify completed edits before continuing.`
    }
    if (failureCode === CUA_SCREENSHOT_CONTEXT_MISSING_ERROR_CODE ||
      exactWindow?.['status'] === 'ax_unresolved') {
      if (windowOnly) {
        return 'This GNOME window image is observation-only. Use verified accessibility controls or inspect the active dialog with observe.'
      }
      return 'The window image is observation-only; the driver has no reliable window input frame. Do not repeat a pixel action against this window image. If foreground interaction is permitted, bring the intended window forward, inspect a fresh get_desktop_state screenshot, and use its desktop target and pixels. If activation fails, inspect the current desktop and target the visible task dialog before continuing. Never convert the window image coordinates to desktop coordinates.'
    }
    if (failureCode === 'delivery_failed') {
      return 'Input delivery failed or was partial. Inspect the resulting field before retrying. Target the actual dialog if one is open. For unreliable character entry, use type_text with method=paste and mode=replace on the verified field; do not append another copy or start a shell clipboard helper.'
    }
    if (failureCode === CUA_GNOME_CAPTURE_UNAVAILABLE) {
      return 'Only verified accessibility controls are available. Do not retry screenshots, send raw input or reopen the app.'
    }
    if (failureCode === CUA_SURFACE_IDENTITY_UNPROVEN) {
      return 'The compositor cannot establish this window\'s pixel geometry. Do not repeat the capture or use its bounds for clicks. Use verified accessibility controls or inspect the active window.'
    }
    if (failureCode === CUA_WINDOW_CAPTURE_OCCLUDED_ERROR_CODE) {
      return 'Inspect covering_windows. If Leon or another clearly unrelated window is covering the target and foreground interaction is permitted, use bring_to_front with the exact target pid and window_id. Use its returned frame directly. A task dialog may instead need its own window target or fresh desktop pixels. If foreground input is unavailable, use semantic observation without a screenshot.'
    }
    if (failureCode === COMPUTER_USE_CAPTURE_FAILED_ERROR_CODE) {
      return 'Post-action capture failed. Input may already have landed; obtain a valid observation and verify the intended effect before retrying.'
    }
    if (isPopupRefusal(result, failureCode)) {
      return 'The popup menu was blocked, but the selection may have changed. Check the latest window state first. Only if needed and authorized, use bring_to_front on this window. Verify the value before retrying set_value with a fresh token.'
    }
    const escalation = asRecord(result['escalation'])
    // Unconfirmed background input needs final verification, not a route change.
    if (
      escalation &&
      !(result['effect'] === 'unverifiable' &&
        escalation['reason'] === 'delivery_failed')
    ) {
      return 'Inspect the resulting state first: input may already have landed. If the intended result is absent, follow escalation.recommended with a grounded target instead of repeating the ineffective route. Preserve foreground and owner permission boundaries.'
    }
    if (!isComputerUseEffectUncertain(result['effect'])) return null
    if (windowOnly) {
      return 'Inspect the resulting window before continuing. Do not submit the same operation again with another key or button. If a dialog opened, use its exact target.'
    }

    const windowTarget = parameters['window_id'] != null ||
      asRecord(parameters['target'])?.['kind'] === 'window'
    return 'Inspect the post-action state before retrying; unverified delivery alone does not mean failure.' +
      (windowTarget && result['effect'] === 'suspected_noop'
        ? ' If the intended change is absent and foreground interaction is permitted, expose the target, take a fresh get_desktop_state screenshot, and use a desktop target with that image\'s coordinates. Never reuse window coordinates or element tokens on the desktop. Verify the change before continuing.'
        : '')
  }

  private executionFailure(error: unknown): ToolRuntimeResult {
    if (error instanceof UnsupportedControlActionError) {
      const failed = this.failure(error.message)
      failed.output['error_code'] = 'unsupported_control_action'
      failed.output['effect'] = 'not_sent'
      return failed
    }
    if (error instanceof ForegroundChangedError) {
      const failed = this.failure(error.message)
      failed.output['error_code'] = 'foreground_changed'
      failed.output['recovery'] = 'Do not repeat the blocked input. If the item already reflects every requested edit and no save or other step is required, finish without dismissing the editor. Otherwise inspect the foreground before continuing.'
      return failed
    }
    if (error instanceof ClipboardWriteError) {
      const failed = this.failure(error.message)
      failed.output['error_code'] = 'clipboard_write_failed'
      failed.output['recovery'] = PASTE_RECOVERY
      return failed
    }
    if (error instanceof CuaWindowAccessError) {
      const failed = this.failure(error.message)
      failed.output['error_code'] = 'computer_use_setup_pending'
      failed.output['guidance'] = 'Stop desktop interaction and explain the permission issue. Do not retry or use shell commands to capture or control the desktop.'
      return failed
    }
    if (error instanceof CuaDesktopSetupPendingError) {
      return {
        success: false,
        message: error.message,
        output: {
          success: false,
          error_code: 'computer_use_setup_pending',
          setup_state: CuaDesktopSetupState.ActivationPending,
          error: error.message,
          // Supply setup facts so the LLM can explain the next step naturally.
          setup: {
            component: error.component,
            purpose: 'computer use on Wayland',
            installed: true,
            activation_requires: 'a new GNOME desktop session',
            owner_steps: ['save work', 'log out and back in', 'retry the request'],
            initial_setup: true
          },
          guidance: 'Explain the setup and required owner steps in a friendly message in your own words. Pause computer use until activation is complete.'
        }
      }
    }
    return this.failure(error instanceof Error ? error.message : String(error))
  }

  /**
   * Couples an observed Copy action with clipboard verification, without
   * clearing the owner's clipboard or silently retrying potentially delivered input.
   */
  private async copyText(input: ToolExecutionContext, parameters: Record<string, unknown>): Promise<ToolRuntimeResult> {
    const action = parameters['action']
    const actionParameters = asRecord(parameters['parameters'])
    if (typeof action !== 'string' || !COMPUTER_USE_COPY_ACTIONS.has(action) || !actionParameters ||
        !Number.isInteger(parameters['pid']) || !Number.isInteger(parameters['window_id'])) {
      return this.failure('copy_text requires the source pid/window_id and an observed Copy action (click, hotkey or invoke_menu) with its usual parameters.')
    }
    const before = await this.executeAction(input, 'clipboard_read', { include_text: true })
    if (!before.success) return before
    const delivered = await this.executeAction(input, action, {
      ...actionParameters, capture_after: true,
      settle_ms: actionParameters['settle_ms'] ?? COMPUTER_USE_COPY_SETTLE_MS
    })
    // Preserve the input failure (for example, out-of-crop coordinates).
    // A clipboard check cannot diagnose an action that failed to execute.
    if (input.signal?.aborted || !delivered.success) return delivered
    const after = await this.executeAction(input, 'clipboard_read', { include_text: true })
    const previousText = asRecord(before.output['result'])?.['text']
    const text = asRecord(after.output['result'])?.['text']
    const changed = after.success && typeof text === 'string' && text.trim().length > 0 && text !== previousText
    const success = delivered.success && changed
    // An unchanged clipboard may already contain the desired text, but does
    // not prove this action copied it. Leave the decision visible to the agent.
    const message = changed
      ? 'Clipboard text changed after the Copy attempt. Verify it matches the intended source before using it.'
      : 'Copy is unverified: the clipboard is unchanged, empty or unreadable. Inspect the returned observation before retrying; do not treat stale text as copied source content.'
    return {
      ...delivered, success, message,
      output: {
        ...delivered.output, action: 'copy_text', success,
        input_result: delivered.output['result'],
        result: { clipboard_changed: changed, input_success: delivered.success,
          ...(changed ? { text } : {}), message }
      }
    }
  }

  /** Submit only prevalidated, same-window inputs. A failed batch may have delivered a prefix. */
  private async executeNativeBatch(
    input: ToolExecutionContext,
    runtime: ManagedComputerUseRuntime,
    target: Record<string, unknown>,
    captureAfter: boolean,
    keys?: Record<string, unknown>[],
    names?: string[]
  ): Promise<ToolRuntimeResult> {
    const { pid, window_id } = target
    const readSelection = async (labels: string[]): Promise<ReturnType<typeof resolveRowSelection>> => resolveRowSelection(
      await this.readSequenceElements(input, { target }, { fullList: true }), labels
    )
    const startedAt = performance.now()
    let submitted = 0
    let driverMs = 0
    let completed = 0
    let message: string | undefined
    let results: Record<string, unknown>[] = []
    try {
      const selection = names ? await readSelection(names) : undefined
      const steps = selection?.pending.map(({ step }) => step) ?? keys ?? []
      const foreground = steps.length ? await this.prepareWindowInput(runtime, input, target) : undefined
      if (selection && !foreground) await this.checkSequenceWindow(input, target, undefined, false)
      if (steps.length) {
        const args = await this.runtimeManager.prepareParameters(runtime, input, 'run_steps', {
          pid, window_id, steps, foreground_fallback: false
        })
        input.signal?.throwIfAborted()
        submitted = steps.length
        // Never replay the batch on session expiry or an ambiguous transport failure.
        const driverStart = performance.now()
        const receipt = await runtime.driver.callTool('run_steps', JSON.stringify(args)).finally(() => {
          driverMs = Math.round(performance.now() - driverStart)
        })
        input.signal?.throwIfAborted()
        const report = readBatchReport(receipt, steps, selection)
        results = report.results
        completed = report.completed
        message = report.error
      }
      if (!message && names && !selection?.verified && !(await readSelection(names)).verified) {
        throw new Error('The resulting selection did not match the requested rows.')
      }
    } catch (error) {
      message = (error instanceof Error ? error.message : String(error)) || 'Native batch interrupted.'
    }
    if (names) {
      // Keep indices aligned for repetition checks when a subset was already selected.
      const pending = results
      results = names.map((name) => pending.find((receipt) => receipt['name'] === name) ??
        { action: 'click', skipped: true, success: !message })
    }
    input.signal?.throwIfAborted()
    if (submitted) {
      await this.runtimeManager.finishExecution(input)
    }
    const frame = captureAfter || message
      ? await this.executeAction(input, 'get_window_state', { pid, window_id }) : undefined
    // Keep performance counters out of model context. A submitted step may
    // never run, and a missing receipt cannot establish non-delivery.
    LogHelper.debug(`Computer-use run_steps timings (ms): ${JSON.stringify({
      planned: names?.length ?? keys?.length, submitted, completed,
      receipts: results.filter((step) => !step['skipped']).length,
      driver: driverMs, total: Math.round(performance.now() - startedAt), success: !message
    })}`)
    return {
      success: !message,
      message: message ?? (names ? 'Verified the requested selection.' : 'Completed native keyboard sequence.'),
      output: this.boundWindowObservation({
        planned_action_count: names?.length ?? keys?.length,
        native_batch: true,
        completed_action_count: completed,
        ...(message ? { success: false, error_code: submitted ? 'native_batch_failed' : 'sequence_precondition_failed' }
          : names ? { selected: names, verified: true } : {}),
        ...(frame?.success ? { post_action_state: frame.output['result'] } : {}),
        steps: results,
        ...(frame?.output['artifacts'] ? { artifacts: frame.output['artifacts'] } : {})
      }),
      modelFiles: frame?.modelFiles ?? []
    }
  }

  /**
   * A popover text field can support editing without AXPress. Replace only
   * the exact click, select-all and type sequence on a current plain field.
   */
  private normalizePopoverReplacement(
    input: ToolExecutionContext, target: Record<string, unknown>, steps: SequenceStep[]
  ): void {
    const [click, select, type] = steps
    if (steps.length !== 3 || click?.action !== 'click' || type?.action !== 'type_text' ||
        !select || steps.some((step) => step.parameters['target'] !== target ||
          Object.entries(step).some(([key, value]) => key !== 'parameters' && key !== 'action' && value !== undefined))) {
      return
    }
    const token = click.parameters['element_token']
    const text = type.parameters['text']
    const keys = select.parameters['keys']
    const modifiers = select.parameters['modifiers']
    const selectAll = select.action === 'hotkey' && Object.keys(select.parameters).length === 2 &&
      JSON.stringify(keys) === JSON.stringify(COMPUTER_USE_SELECT_ALL_KEYS)
    const selectKey = select.action === 'press_key' && Object.keys(select.parameters).length === 3 &&
      Array.isArray(modifiers) && modifiers.length === 1 && modifiers[0] === COMPUTER_USE_SELECT_ALL_KEYS[0] &&
      select.parameters['key'] === COMPUTER_USE_SELECT_ALL_KEYS[1]

    if ((!selectAll && !selectKey) || !hasText(token) || !hasText(text) ||
        Object.keys(click.parameters).length !== 2 || Object.keys(type.parameters).length !== 2 ||
        !this.revisions.get(getVisualTransformKey(input, target))?.popoverTokens?.textFields.has(token)) {
      return
    }
    steps.splice(0, steps.length, { action: 'set_value', parameters: { target, element_token: token, value: text } })
  }

  private async executeActionSequence(
    input: ToolExecutionContext,
    parameters: Record<string, unknown>,
    focused = false
  ): Promise<ToolRuntimeResult> {
    const { batchTarget: requestedTarget, steps } = prepareActionSequence(input, parameters, focused, this.observedControls)
    if (focused && requestedTarget?.['kind'] === 'window' && process.platform === 'darwin') {
      this.normalizePopoverReplacement(input, requestedTarget, steps)
    }
    const openPanel = focused && parameters['open_path'] != null
    let batchTarget = requestedTarget
    const captureAfter = (parameters[COMPUTER_USE_CAPTURE_AFTER_PARAMETER] ?? true) === true
    const dialog = prepareDialogContinuation(batchTarget, steps, focused)
    const finalStep = steps.at(-1)!
    // A single button or shortcut can open a new window before the old
    // one disappears. Follow only the observation, never redirect input.
    const buttons = Array.isArray(parameters['buttons'])
    const interaction = this.interactionWindows.get(getVisualTransformKey(input, { scope: 'desktop' }))
    const visibleClick = finalStep.action === 'click' && !buttons && interaction && interaction.pid === batchTarget?.['pid']
    const autoFollow = process.platform === 'darwin' &&
      (finalStep.action === 'hotkey' || (buttons && steps.length === 1) || visibleClick) &&
      captureAfter && batchTarget?.['kind'] === 'window' && !dialog && !hasText(finalStep['expect'])
    const followNewWindow = focused && (parameters[COMPUTER_USE_FOLLOW_NEW_WINDOW_PARAMETER] ?? autoFollow) === true
    if (followNewWindow && (!captureAfter || batchTarget?.['kind'] !== 'window' || dialog ||
        hasText(finalStep['expect']) || !DIALOG_OPENING_ACTIONS.has(finalStep.action))) {
      return this.failure('follow_new_window requires capture_after and a final click or key action on an exact window without an expect or wait_for_window check. No input was sent.')
    }
    const selection = focused && Array.isArray(parameters['select']) ? parameters['select'] : undefined
    const window = batchTarget?.['kind'] === 'window' ? batchTarget : null
    const popoverSequence = process.platform === 'darwin' && focused && window && steps.length === 2 &&
      steps[0]?.action === 'set_value' && finalStep.action === 'click' &&
      hasText(finalStep.parameters['element_token']) &&
      Object.keys(finalStep.parameters).every((key) => key === 'element_token' || key === 'target')
      ? {} : undefined
    const keys = focused && window && !followNewWindow && !dialog && !this.sheet ? nativeKeys(steps) : undefined
    if (selection || keys) {
      const runtime = await this.runtimeManager.get(input)
      if (window && process.platform === 'darwin' && runtime.foregroundCapableActions.has('run_steps') &&
          !runtime.recordingSessionId && !followNewWindow) {
        return this.executeNativeBatch(input, runtime, window, captureAfter, keys, selection)
      }
      if (selection != null) return this.failure('Selection requires a visible macOS window and native batching.')
    }
    const folderIndex = steps.findIndex((step) => step['wait_for_folder_sheet'] === true)
    // A folder shortcut changes the input target. Reject an unbound
    // continuation before opening the sheet and stranding focus there.
    if (process.platform === 'darwin' && focused && batchTarget && this.sheet?.window ===
        getVisualTransformKey(input, batchTarget) && steps.some((step, index) =>
          index < steps.length - 1 && index + 1 !== folderIndex && step.action === 'hotkey' &&
          JSON.stringify(step.parameters['keys']) === JSON.stringify(MACOS_FOLDER_SHORTCUT))) {
      return this.failure('No input was sent. For a Save sheet use prepare_save with filename and directory. For folder navigation alone set wait_for_folder_sheet on the directory type_text before Return.')
    }
    if (folderIndex >= 0) {
      const shortcut = steps[folderIndex - 1]
      const edit = steps[folderIndex]!
      const path = edit.parameters['text']
      // Only an explicit folder change may cross a sheet boundary. File
      // confirmation is a separate decision after inspecting the new panel.
      if (process.platform !== 'darwin' || !focused || !captureAfter || followNewWindow || dialog ||
          batchTarget?.['kind'] !== 'window' ||
          folderIndex !== steps.length - 2 || finalStep['wait_for_folder_sheet'] === true ||
          shortcut?.action !== 'hotkey' ||
          JSON.stringify(shortcut.parameters['keys']) !== JSON.stringify(MACOS_FOLDER_SHORTCUT) ||
          edit.action !== 'type_text' || !isFilePanelPath(path) ||
          (edit.parameters['mode'] != null && edit.parameters['mode'] !== ComputerUseTextInputMode.Replace) ||
          finalStep.action !== 'press_key' || finalStep.parameters['key'] !== 'return' ||
          steps.slice(folderIndex - 1).some((step) =>
            step['wait_for'] != null || step['expect'] != null ||
            Object.keys(step.parameters).some((key) => {
              if (key === 'method' && step === edit) return step.parameters[key] !== ComputerUseTextInputMethod.Type
              return !['target', 'keys', 'text', 'mode', 'key', 'settle_ms'].includes(key)
            }))) {
        return this.failure('Folder navigation requires a visible macOS window and final steps Cmd+Shift+G, type_text with an absolute or ~/ folder path and wait_for_folder_sheet, then Return. No input was sent.')
      }
    }
    if (folderIndex >= 0 && steps.some((step) => step['wait_for_title'] !== undefined)) {
      return this.failure('wait_for_title follows navigation in the original window only. No input was sent.')
    }
    if (openPanel && batchTarget) {
      batchTarget = await this.resolveOpenPanel(input, batchTarget)
      steps[0]!.parameters['target'] = batchTarget
    }
    // A disappearing export sheet can reveal the original document. Its
    // AXDocument path only identifies the editor, never the exported copy.
    const panel = steps.length === 1 && batchTarget && this.sheet?.window === getVisualTransformKey(input, batchTarget)
      ? this.sheet : undefined
    const closingPanel = buttons && panel?.savePanel === true
    const closingOpenPanel = panel?.openPanel === true &&
      (finalStep.action === 'click' || finalStep.action === 'press_key')
    // Bind evidence to this exact sheet and one submission. A new snapshot
    // or an intervening edit invalidates the prepared destination.
    const outputPath = closingPanel && this.sheet?.outputPath
    const checkOutput = outputPath ? await watchPanelOutput(outputPath) : undefined
    if (this.sheet) {
      delete this.sheet.outputPath
    }
    const stepResults: Array<Record<string, unknown>> = []
    const artifacts: Array<Record<string, unknown>> = []
    let modelFiles: ToolRuntimeResult['modelFiles'] = []
    let postActionState: unknown
    let recovery: unknown
    let nextStep: unknown
    let failure: ToolRuntimeResult | undefined
    let focusWarning: string | undefined

    // An Open panel can report the filenames without the selection. Keep
    // its highlight visible even when the sheet also has a text field.
    const treePreference = openPanel ? undefined
      : buttons && steps.length > 1 && !followNewWindow ? 'window'
        : buttons || followNewWindow || folderIndex >= 0 ? 'editor' : undefined
    let folderBaseline: Set<unknown> | undefined
    let verifyFrontWindow = false
    let verifiedElements: unknown[] | undefined
    for (const [index, step] of steps.entries()) {
      const stepAction = step.action
      let stepParameters = step.parameters
      let gnomeClick: GnomeClick | undefined
      let namedTextTarget: Record<string, unknown> | undefined
      const named = hasSequenceSelector(stepParameters)
      const title = step['wait_for_title']
      // Navigation invalidates snapshots even if the old window ID survives.
      const previousElements = title === undefined ? verifiedElements : undefined
      verifiedElements = undefined
      const settleMs = resolveSettleMs(stepParameters['settle_ms'])
      const expected = step['expect']
      const isLastStep = index === steps.length - 1
      const next = steps[index + 1]
      const nextNamedClick = process.platform === 'darwin' && focused &&
        batchTarget?.['kind'] === 'window' && stepAction === 'click' && next?.action === 'click' &&
        hasSequenceSelector(next.parameters) && !hasText(expected) && !settleMs

      try {
        if (folderIndex >= 0 && batchTarget && index === folderIndex - 1) {
          const runtime = await this.runtimeManager.get(input)
          // Only this process can supply the new sheet. Keep its offscreen
          // IDs in the baseline without enumerating every app on the machine.
          const pid = Number(batchTarget['pid'])
          const windows = await this.readWindowInventory(runtime, input, { pid })
          const visible = await this.readWindowInventory(runtime, input, { on_screen_only: true })
          const front = getFrontWindow(visible.filter(isVisibleWindow))
          if (front?.['pid'] !== pid || front?.['window_id'] !== batchTarget['window_id'] ||
              !windows.some((item) => item['pid'] === pid && item['window_id'] === front['window_id']) ||
              (!openPanel && !await runtime.driver.readSheetFocus?.(pid, input.signal))) {
            throw new Error('The file panel is not focused. Inspect it before navigating.')
          }
          folderBaseline = new Set(windows.map((window) => window['window_id']))
        }
        if (index === folderIndex && folderBaseline && batchTarget) {
          const target = await this.waitForFolderSheet(input, batchTarget, folderBaseline)
          stepParameters = { target, text: stepParameters['text'], mode: ComputerUseTextInputMode.Replace }
          finalStep.parameters['target'] = target
        }
        if (hasText(title) && batchTarget) {
          await this.checkSequenceWindow(input, batchTarget, title)
        }
        if (step === dialog?.open) {
          const continuation = await this.executeDialogContinuation(input, dialog, captureAfter)
          continuation.output['planned_action_count'] = steps.length
          if (!stepResults.length) return continuation
          // Keep results aligned with the proposed steps, including partial
          // success when a dialog never appeared or a field changed.
          const output = continuation.output
          output['steps'] = stepResults.concat(Array.isArray(output['steps']) ? output['steps'] : [])
          output['completed_action_count'] = stepResults.length + Number(output['completed_action_count'] ?? 0)
          return continuation
        }
        const ready = !previousElements && hasText(step['wait_for'])
          ? await this.checkSequenceText(input, stepParameters, step['wait_for'])
          : undefined
        if (named) {
          const resolved = await this.resolveSequenceTarget(input, stepAction, stepParameters,
            ready ? ready.elements : previousElements)
          gnomeClick = resolved.gnomeClick
          if (stepAction === 'type_text' || (stepAction === 'set_value' && resolved.role === 'AXTextField')) {
            namedTextTarget = stepParameters
          }
          stepParameters = resolved.parameters
        }
        const checkTarget = asRecord(stepParameters['target'])
        // Resolving a control or waiting for text can outlive the active window.
        if (checkTarget && (hasText(title) ? named || ready : verifyFrontWindow)) {
          await this.checkSequenceWindow(input, checkTarget, hasText(title) ? title : undefined, false)
        }
      } catch (error) {
        failure = this.executionFailure(error)
        failure.output['error_code'] = 'sequence_precondition_failed'
        stepResults.push({ action: stepAction, success: false,
          result: failure.output, error_code: 'sequence_precondition_failed' })
        const target = asRecord(stepParameters['target'])
        const observed = await this.executeAction(input, 'get_window_state', {
          pid: target?.['pid'] ?? stepParameters['pid'],
          window_id: target?.['window_id'] ?? stepParameters['window_id']
        })
        postActionState = observed.output['result']
        modelFiles = observed.modelFiles ?? []
        if (Array.isArray(observed.output['artifacts'])) {
          artifacts.push(...observed.output['artifacts'])
        }
        break
      }

      const boundedParameters = { ...stepParameters }
      delete boundedParameters[COMPUTER_USE_CAPTURE_AFTER_PARAMETER]
      // A capture mints new element handles. Preserve the already-grounded
      // handles of a mechanical sequence until its final action.
      if (!isLastStep) {
        boundedParameters[COMPUTER_USE_CAPTURE_AFTER_PARAMETER] = false
      } else if (COMPUTER_USE_CAPTURE_ACTIONS.has(stepAction)) {
        boundedParameters[COMPUTER_USE_CAPTURE_AFTER_PARAMETER] = captureAfter && !hasText(expected)
      }
      // When the sequence owns verification or another input follows, wait
      // here so the native action does not capture an intermediate frame.
      const settleInSequence = !isLastStep || hasText(expected)
      if (settleInSequence) {
        delete boundedParameters['settle_ms']
      }

      input.onProgress?.({
        source: 'log',
        message: `Running computer-use sequence step ${index + 1} of ${steps.length}.`
      })
      const result = await this.executeAction(
        input,
        stepAction,
        boundedParameters,
        {
          ...(gnomeClick ? { gnomeClick } : {}),
          closingPanel,
          closingOpenPanel,
          popoverSequence,
          ...(folderIndex >= 0 && isLastStep && batchTarget ? { returnPanel: batchTarget } : {}),
          requireSheet: index === folderIndex ? 'new'
            : index === 0 && focused && parameters['file_panel'] != null ? 'observed' : undefined,
          followNewWindow: isLastStep && followNewWindow,
          nextNamedClick,
          namedTextTarget,
          treePreference: isLastStep && focused && !openPanel && stepAction === 'set_value'
            ? 'value' : isLastStep && focused ? treePreference : undefined,
          verifyClickInSequence: focused && batchTarget?.['kind'] === 'window' &&
            stepAction === 'click' && hasText(stepParameters['element_token']) &&
            (stepParameters['button'] === undefined || stepParameters['button'] === 'left') &&
            stepParameters['modifier'] === undefined && stepParameters['modifiers'] === undefined &&
            (stepParameters['count'] ?? 1) === 1 &&
            (stepParameters['action'] === undefined || stepParameters['action'] === 'press') &&
            (nextNamedClick || hasText(expected) || hasText(next?.['wait_for']))
        }
      )
      if (folderIndex >= 0 && isLastStep && result.success) {
        // Return can leave Go to Folder open (e.g. an unresolved path).
        // A keystroke receipt or a capture of that sheet is not a prepared Save panel.
        const state = asRecord(result.output['post_action_state'])
        const target = asRecord(state?.['capture_target'])
        if (!target || target['pid'] !== batchTarget?.['pid'] || target['window_id'] !== batchTarget?.['window_id'] ||
            state?.['success'] === false ||
            (hasText(state?.['save_panel_filename']) && parameters['file_panel'] != null &&
              state['save_panel_filename'].normalize() !== String(steps[0]?.parameters['text']).normalize())) {
          result.success = false
          result.message = 'The original file panel or its filename could not be verified. Inspect the active sheet before continuing.'
          result.output['error_code'] = 'file_panel_unverified'
          result.output['recovery'] = 'Do not press Return or Save. Check the folder path and active sheet first.'
          delete result.output['next_step']
        } else {
          if (state) delete state['input_hint']
          if (!openPanel && this.sheet?.savePanel && batchTarget &&
              this.sheet.window === getVisualTransformKey(input, batchTarget) && hasText(state?.['save_panel_filename'])) {
            const path = panelOutputPath(asRecord(parameters['file_panel'])?.['directory'], state['save_panel_filename'])
            if (path) {
              this.sheet.outputPath = path
            }
          }
          result.output['next_step'] = openPanel
            ? 'Check the selected file. Confirm Open separately only if it matches the authorized file.'
            : 'Verify the name and folder before an authorized Save or Export. For a save-only task use press_buttons with finish_if_saved=true. Use false for an export, additional request or explanation.'
        }
      }
      verifyFrontWindow = nextNamedClick || index === folderIndex
      const resultArtifacts = result.output['artifacts']
      if (Array.isArray(resultArtifacts)) {
        artifacts.push(
          ...resultArtifacts.filter(
            (artifact): artifact is Record<string, unknown> =>
              asRecord(artifact) !== null
          )
        )
      }
      if (result.modelFiles?.length) {
        modelFiles = result.modelFiles
      }
      // Preserve final visual evidence for convergence checks across batches.
      postActionState = result.output['post_action_state']
      recovery = result.output['recovery']
      nextStep = result.output['next_step']
      const closed = asRecord(postActionState)
      if (closed?.['file_panel_closed']) {
        const output = result.success && checkOutput ? await checkOutput() : undefined
        if (output) {
          closed['file_panel_output'] = output
          nextStep = 'The requested file changed on disk. This verifies the path and size only. Do not repeat the submission.'
        } else {
          nextStep = 'The file panel closed. The current document path may belong to the original. Check any missing evidence once with an authorized read. If unavailable, report what remains unverified. Do not repeat the submission.'
        }
      }
      stepResults.push({
        action: stepAction,
        success: result.success,
        result: result.output['result'] ?? null,
        ...(named ? {
            resolved_target: {
              ...asRecord(stepParameters['target']),
              pid: asRecord(stepParameters['target'])?.['pid'] ?? stepParameters['pid'],
              window_id: asRecord(stepParameters['target'])?.['window_id'] ?? stepParameters['window_id'],
              element_token: stepParameters['element_token']
            }
          } : {}),
        ...(recovery ? { recovery } : {}),
        ...(result.output['error_code'] ? { error_code: result.output['error_code'] } : {})
      })

      if (!result.success) {
        failure = result
        break
      }

      // A delivered shortcut may have opened another window. Count that
      // input once and leave any remaining steps for a fresh observation.
      const receipt = asRecord(result.output['result'])
      if (receipt?.['focus_restored'] === false && receipt['input_sent'] === true &&
          isCuaWaylandSession(process.platform, process.env)) {
        focusWarning = result.message
        break
      }

      // The bounded text check waits for readiness without replaying input.
      // Keep fixed settling only when there is no observable condition.
      const waitsForText = hasText(expected) || hasText(steps[index + 1]?.['wait_for'])
      if (settleInSequence && settleMs > 0 && !waitsForText) {
        await delay(settleMs)
      }

      if (hasText(expected)) {
        try {
          const check = await this.checkSequenceText(input, stepParameters, expected)
          stepResults.at(-1)!['verification'] = check.verification
          // Resolve a predictable follow-up from the same complete AX read.
          // Only focused sequences guarantee a single shared window.
          if (focused && batchTarget?.['kind'] === 'window' && next && check.elements &&
              (next['wait_for'] === expected || (!next['wait_for'] && hasSequenceSelector(next.parameters))) &&
              folderIndex < 0) {
            verifiedElements = check.elements
            verifyFrontWindow = true
          }
        } catch (error) {
          failure = this.executionFailure(error)
          stepResults.at(-1)!['success'] = false
          stepResults.at(-1)!['error_code'] = 'sequence_postcondition_failed'
          stepResults.at(-1)!['verification'] = failure.output
        }
        if ((isLastStep && captureAfter) || failure) {
          const target = asRecord(stepParameters['target'])
          const observed = await this.executeAction(input, 'get_window_state', {
            pid: target?.['pid'] ?? stepParameters['pid'],
            window_id: target?.['window_id'] ?? stepParameters['window_id']
          })
          postActionState = observed.output['result']
          modelFiles = observed.modelFiles ?? []
          if (Array.isArray(observed.output['artifacts'])) {
            artifacts.push(...observed.output['artifacts'])
          }
        }
        if (failure) {
          break
        }
      }
    }

    // Wayland can acknowledge delivery without confirming the target
    // reacted. Keep that distinction visible outside the step receipts.
    const uncertain = isCuaWaylandSession(process.platform, process.env) &&
      stepResults.some((step) => !step['verification'] &&
        isComputerUseEffectUncertain(asRecord(step['result'])?.['effect'])
      )
    const complete = !failure && (!focusWarning || stepResults.length === steps.length)
    const summary = uncertain
      ? 'I sent the input but could not verify its effect. Check the resulting window before continuing.'
      : `Completed ${steps.length} computer-use actions.`

    return {
      success: complete,
      message: failure
        ? `Computer-use sequence stopped at step ${stepResults.length}: ${failure.message}`
        : focusWarning ?? summary,
      output: this.boundWindowObservation(this.resultCompactor.compactSequenceRecovery({
        ...(!complete ? { success: false } : {}),
        ...(failure && parameters['file_panel'] != null ? {
          file_panel_stage: SAVE_PANEL_STAGES[stepResults.length - 1],
          retry_hint: 'Inspect the active sheet and its window ID. Reuse verified changes. Do not type blindly or confirm an unverified destination.'
        } : {}),
        planned_action_count: steps.length,
        completed_action_count: stepResults.length - (failure ? 1 : 0),
        ...(failure?.output['error_code'] ? { error_code: failure.output['error_code'] } : {}),
        ...(recovery ? { recovery } : {}),
        ...(nextStep ? { next_step: nextStep } : {}),
        // Retain the current window ahead of per-step receipts when a
        // bounded review preview cannot include the entire batch.
        ...(postActionState ? { post_action_state: postActionState } : {}),
        steps: stepResults,
        ...(artifacts.length > 0 ? { artifacts } : {})
      })),
      ...(modelFiles.length > 0 ? { modelFiles } : {})
    }
  }

  /** Wait for navigation on the original front window. Never follow a new sheet or another app. */
  private async checkSequenceWindow(
    input: ToolExecutionContext,
    target: Record<string, unknown>,
    title?: string,
    wait = true
  ): Promise<Record<string, unknown>> {
    const runtime = await this.runtimeManager.get(input)
    const deadline = performance.now() + COMPUTER_USE_OBSERVATION_SETTLE_MAX_MS
    do {
      input.signal?.throwIfAborted()
      const windows = await this.readWindowInventory(runtime, input, { on_screen_only: true })
      const front = getFrontWindow(windows.filter(isVisibleWindow))
      if (!front || front['pid'] !== target['pid'] || front['window_id'] !== target['window_id'] ||
          (title !== undefined && front['focused'] === false)) {
        throw new Error('The target window lost foreground or became ambiguous. Inspect it before continuing.')
      }
      if (title === undefined || front['title'] === title) {
        return front
      }
      if (!wait) break
      await delay(COMPUTER_USE_DIALOG_POLL_INTERVAL_MS, undefined, { signal: input.signal })
    } while (performance.now() < deadline)
    throw new Error('The expected title was not verified on the original window. Inspect before continuing.')
  }

  /**
   * A parent window can include the Open sheet in its tree. Match that
   * sheet to exactly one visible foreground window before sending a shortcut.
   */
  private async resolveOpenPanel(
    input: ToolExecutionContext, target: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    const elements = await this.readSequenceElements(input, target)
    const sheets = elements.map(asRecord).filter((item) => item?.['role'] === 'AXSheet')
    const frame = asRecord(sheets[0]?.['frame'])
    if (sheets.length !== 1 || sheets[0]?.['automation_id'] !== OPEN_PANEL_ID || !frame) {
      throw new Error('Observe the active Open sheet before using open_path. No input was sent.')
    }
    const runtime = await this.runtimeManager.get(input)
    const visible = (await this.readWindowInventory(runtime, input, { on_screen_only: true })).filter(isVisibleWindow)
    const front = getFrontWindow(visible)
    const matches = visible.filter((item) => {
      const bounds = asRecord(item['bounds'])
      return item['pid'] === target['pid'] && bounds && Number(bounds['width']) > 0 && Number(bounds['height']) > 0 &&
        frame['x'] === bounds['x'] && frame['y'] === bounds['y'] &&
        frame['w'] === bounds['width'] && frame['h'] === bounds['height']
    })
    if (!front || matches.length !== 1 || matches[0] !== front || !isWindowId(front['window_id']) ||
        !visible.some((item) => item['pid'] === target['pid'] && item['window_id'] === target['window_id'])) {
      throw new Error('The Open sheet is not uniquely in front. Observe the frontmost window. No input was sent.')
    }
    return { kind: 'window', pid: target['pid'], window_id: front['window_id'] }
  }

  /** Wait for one new, untitled sheet above the same file panel. */
  private async waitForFolderSheet(
    input: ToolExecutionContext,
    parent: Record<string, unknown>,
    baseline: Set<unknown>
  ): Promise<Record<string, unknown>> {
    const runtime = await this.runtimeManager.get(input)
    const deadline = performance.now() + COMPUTER_USE_OBSERVATION_SETTLE_MAX_MS
    do {
      const windows = (await this.readWindowInventory(runtime, input, { on_screen_only: true })).filter(isVisibleWindow)
      const front = getFrontWindow(windows)
      if (!front || front['pid'] !== parent['pid']) break
      if (front['window_id'] !== parent['window_id']) {
        const added = windows.filter((item) => item['pid'] === parent['pid'] && !baseline.has(item['window_id']))
        if (added.length !== 1 || front !== added[0] || hasText(front['title']) ||
            !isWindowId(front['window_id']) || !windows.some((item) => item['pid'] === parent['pid'] &&
              item['window_id'] === parent['window_id'])) break
        return { kind: 'window', pid: front['pid'], window_id: front['window_id'] }
      }
      await delay(COMPUTER_USE_DIALOG_POLL_INTERVAL_MS, undefined, { signal: input.signal })
    } while (performance.now() < deadline)
    throw new Error('The folder sheet did not become unambiguous. Inspect the window before continuing.')
  }

  /**
   * Opens one expected dialog and edits exact live fields without submitting. The new window
   * must belong to the original process and remain frontmost through dispatch.
   */
  private async executeDialogContinuation(
    input: ToolExecutionContext,
    dialog: DialogContinuation,
    captureAfter: boolean
  ): Promise<ToolRuntimeResult> {
    const { parent, open, edits, title } = dialog
    const opener = open.parameters
    const runtime = await this.runtimeManager.get(input)
    const list = (): Promise<Record<string, unknown>[]> => this.readWindowInventory(runtime, input)
    const front = (windows: Record<string, unknown>[]): Record<string, unknown> | undefined => {
      const visible = windows.filter(isVisibleWindow)
      const top = getFrontWindow(visible)
      if (!top || !Number.isSafeInteger(top['z_index']) || top['focused'] === false) return undefined
      const focused = visible.filter((window) => window['focused'] === true)
      if (focused.length && (focused.length !== 1 || focused[0] !== top)) {
        return undefined
      }

      return top
    }
    const same = (window: Record<string, unknown> | undefined, target: Record<string, unknown>): boolean =>
      window?.['pid'] === target['pid'] && window?.['window_id'] === target['window_id']
    const matchesDialog = (window: Record<string, unknown>): boolean =>
      window['pid'] === parent['pid'] && window['title'] === title
    const parentReady = (windows: Record<string, unknown>[]): boolean => {
      const active = front(windows)
      return same(active, parent) && !windows.some(matchesDialog) &&
        (open['wait_for_title'] === undefined || active?.['title'] === open['wait_for_title'])
    }
    const baseline = await list()
    if (!parentReady(baseline)) {
      return this.failure('The parent is not uniquely frontmost or the expected dialog already exists. The opener was not sent.')
    }

    const resolved = hasSequenceSelector(opener)
      ? await this.resolveSequenceTarget(input, open.action, opener)
      : undefined
    if (resolved) {
      const current = await list()
      if (!parentReady(current)) {
        return this.failure('The parent changed or the dialog already exists. The opener was not sent.')
      }
    }
    const opened = await this.executeAction(input, open.action, {
      ...(resolved?.parameters ?? opener),
      capture_after: false,
      settle_ms: 0
    }, resolved?.gnomeClick ? { gnomeClick: resolved.gnomeClick } : {})
    const results: Array<Record<string, unknown>> = [
      { action: open.action, success: opened.success, result: opened.output['result'] }
    ]
    if (!opened.success) {
      return {
        ...opened,
        output: {
          ...opened.output,
          completed_action_count: 0,
          steps: results,
          recovery: 'The opening action may have landed. Inspect the interface before repeating it.'
        }
      }
    }

    let target: Record<string, unknown> | undefined
    let edited = false
    try {
      const deadline = performance.now() + COMPUTER_USE_OBSERVATION_SETTLE_MAX_MS
      do {
        const windows = await list()
        const foreground = front(windows)
        const candidates = windows.filter(matchesDialog)
        if (candidates.length > 1 || !foreground ||
          (!same(foreground, parent) && (candidates.length !== 1 || foreground !== candidates[0]))) {
          throw new Error('The foreground changed to an unexpected or ambiguous window.')
        }
        if (foreground === candidates[0] && Number.isSafeInteger(foreground['window_id']) && Number(foreground['window_id']) > 0 &&
          !baseline.some((window) => same(window, foreground))) {
          target = { kind: 'window', pid: foreground['pid'], window_id: foreground['window_id'] }
          break
        }
        await delay(COMPUTER_USE_DIALOG_POLL_INTERVAL_MS, undefined, { signal: input.signal })
      } while (performance.now() < deadline)
      if (!target) {
        throw new Error('The expected new dialog did not become ready.')
      }

      // One fresh tree verifies the previous edit and grounds the next one.
      // For multiple fields, read the full dialog so later edits cannot
      // silently invalidate a value we already verified.
      let elements = await this.readSequenceElements(input, target, { dialogTitle: title })
      for (const [index, edit] of edits.entries()) {
        const field = edit.parameters
        const selector = { ...field, target }
        const element = this.selectSequenceElement(elements, edit.action, selector, true)
        const latest = await list()
        const matches = latest.filter(matchesDialog)
        if (!same(front(latest), target) || matches.length !== 1 || !same(matches[0], target)) {
          throw new Error('The dialog lost foreground or became ambiguous before input.')
        }
        if (element['value'] === field['value']) {
          results.push({ action: edit.action, success: true, skipped: true, resolved_target: target })
          continue
        }
        edited = true
        const delivery = await this.executeAction(input, edit.action, {
          target,
          element_token: element['element_token'],
          value: field['value'],
          capture_after: false
        }, { verifyValue: true, ...(element['role'] === 'AXTextField' ? { namedTextTarget: selector } : {}) })
        const receipt = { action: edit.action, success: false, resolved_target: target, result: delivery.output['result'] }
        results.push(receipt)
        if (!delivery.success) throw new Error(delivery.message)
        elements = await this.readSequenceElements(input, target, { dialogTitle: title })
        for (const previous of edits.slice(0, index + 1)) {
          const verified = this.selectSequenceElement(elements, previous.action, previous.parameters, true)
          if (verified['value'] !== previous.parameters['value']) {
            throw new Error('A dialog field value was not verified.')
          }
        }
        receipt.success = true
      }
    } catch (error) {
      return {
        success: false,
        message: `Dialog continuation stopped. ${this.executionFailure(error).message}`,
        output: this.boundWindowObservation({
          success: false, steps: results,
          completed_action_count: results.filter((step) => step['success'] && !step['skipped']).length,
          recovery: edited
            ? 'The edit may have landed. Inspect the dialog before retrying. Do not repeat the opening action.'
            : 'The opening action was sent once. Inspect the interface before continuing. Do not repeat it automatically.',
          ...(target ? { resolved_target: target } : {})
        })
      }
    }

    const observation = captureAfter ? await this.executeAction(input, 'get_window_state', {
      pid: target['pid'], window_id: target['window_id']
    }) : undefined

    return {
      success: true,
      message: 'Opened the expected dialog and verified the requested values.',
      output: this.boundWindowObservation({
        completed_action_count: results.filter((step) => !step['skipped']).length,
        steps: results, verified: true, capture_target: target,
        ...(observation ? { post_action_state: observation.output['result'], artifacts: observation.output['artifacts'] } : {})
      }),
      ...(observation?.modelFiles ? { modelFiles: observation.modelFiles } : {})
    }
  }

  /**
   * Resolves one exact semantic target without reusing a previous snapshot token.
   */
  private async resolveSequenceTarget(
    input: ToolExecutionContext,
    action: string,
    parameters: Record<string, unknown>,
    elements?: unknown[]
  ): Promise<{ parameters: Record<string, unknown>, role: unknown, gnomeClick?: GnomeClick }> {
    // Only an immediately preceding same-window check can supply a snapshot.
    // Any intervening input invalidates its element tokens.
    // A filtered search can drop the selectable parent of a matching label.
    const includeRows = process.platform === 'darwin' && action === 'click' &&
      (parameters['action'] ?? 'press') === 'press' && (parameters['button'] ?? 'left') === 'left'
    const current = elements ?? await this.readSequenceElements(input, parameters, { includeRows })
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
    const element = this.selectSequenceElement(current, action, parameters, false)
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
  private async refreshPopoverButton(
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
    this.selectSequenceElement([...previous.pressable.values()], 'click', selector, false)

    const elements = await this.readSequenceElements(input, parameters, { fullList: true })
    const current = getPopoverTokens(elements)
    const binding = this.revisions.get(getVisualTransformKey(input, parameters))
    if (!binding || !current || elements.some((item) => asRecord(item)?.['role'] === 'AXSheet')) {
      throw new Error(unavailable)
    }
    const button = this.selectSequenceElement([...current.pressable.values()], 'click', selector, false)
    const fresh = button['element_token']
    if (!hasText(fresh) || !fresh.startsWith(binding.snapshot + ':') || fresh === token ||
        button['visible'] === false || button['label'] !== original['label'] || button['value'] !== original['value']) {
      throw new Error(unavailable)
    }

    binding.popoverTokens = current
    return fresh
  }

  /** Get fresh handles scoped to the requested window, optionally filtered by name. */
  private async readSequenceElements(
    input: ToolExecutionContext,
    parameters: Record<string, unknown>,
    { dialogTitle, fullList, includeRows }: { dialogTitle?: string, fullList?: boolean, includeRows?: boolean } = {}
  ): Promise<unknown[]> {
    const target = asRecord(parameters['target'])
    const pid = target?.['pid'] ?? parameters['pid']
    const windowId = target?.['window_id'] ?? parameters['window_id']
    const runtime = await this.runtimeManager.get(input)
    const args = await this.runtimeManager.prepareParameters(runtime, input, 'get_window_state', {
      ...this.applyObservationDefaults('get_window_state', {}),
      pid, window_id: windowId, query: includeRows || parameters['automation_id'] ? undefined : parameters['name'],
      tree_format: 'elements', include_screenshot: false
    })
    const observed = await this.callAction(runtime.driver, input, 'get_window_state', args)
    this.forgetVisualState(input, parameters)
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
        ((!parameters['name'] || byId) && (observed.degraded || state['degraded'] || this.resultCompactor.getStructuredFailure(state))) ||
        state['pid'] !== pid || state['window_id'] !== windowId) {
      throw new Error('Fresh window observation failed or was incomplete. Observe the exact window before continuing.')
    }
    return state['elements']
  }

  /** Applies the same uniqueness and action checks to both snapshot sources. */
  private selectSequenceElement(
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
      if (!hasText(role) || role === native) return true
      if (process.platform !== 'darwin' || matchLabelOnly || (action !== 'click' && action !== 'set_value') ||
          !hasText(native) || !native.startsWith('AX')) return false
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
  private async checkSequenceText(
    input: ToolExecutionContext,
    parameters: Record<string, unknown>,
    text: string
  ): Promise<SequenceTextCheck> {
    const target = asRecord(parameters['target'])
    const runtime = await this.runtimeManager.get(input)
    const pid = target?.['pid'] ?? parameters['pid']
    const windowId = target?.['window_id'] ?? parameters['window_id']
    // Native text search can omit editor values derived into display labels.
    // Inspect the actual AX values before waiting, and once after a timeout.
    const readText = async (): Promise<SequenceTextCheck | null> => {
      const observationArgs = await this.runtimeManager.prepareParameters(runtime, input, 'get_window_state', {
        ...this.applyObservationDefaults('get_window_state', {}),
        pid, window_id: windowId, tree_format: 'elements', include_screenshot: false
      })
      const observed = await this.callAction(runtime.driver, input, 'get_window_state', observationArgs)
      this.forgetVisualState(input, parameters)
      const state = parseJsonRecord(observed.structuredJson) || parseJsonRecord(observed.rawJson)
      if (hasCuaError(observed) || !state || state['pid'] !== pid || state['window_id'] !== windowId ||
          !Array.isArray(state['elements'])) {
        return null
      }
      const element = state['elements'].map(asRecord).find((element) => element &&
        ['label', 'value'].some((field) => typeof element[field] === 'string' && element[field].includes(text)))
      if (!element) return null
      return {
        verification: { ok: true, source: 'native_accessibility',
          snapshot_id: state['snapshot_id'], element_token: element['element_token'], expected_text: text },
        elements: !observed.degraded && !state['degraded'] && !this.resultCompactor.getStructuredFailure(state) &&
          state['elements_complete'] === true &&
          state['truncated'] !== true && hasText(state['snapshot_id']) ? state['elements'] : undefined
      }
    }
    const present = await readText()
    if (present) {
      return present
    }
    const args = await this.runtimeManager.prepareParameters(runtime, input, 'run_steps', {
      pid, window_id: windowId,
      foreground_fallback: false,
      steps: [{ wait_for: { text, timeout_ms: COMPUTER_USE_OBSERVATION_SETTLE_MAX_MS } }]
    })
    const checked = await this.callAction(runtime.driver, input, 'run_steps', args)
    this.forgetVisualState(input, parameters)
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

  private applyObservationDefaults(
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

  private async callAction(
    driver: ComputerUseDriver,
    input: ToolExecutionContext,
    action: string,
    parameters: Record<string, unknown>
  ): Promise<CuaToolResult> {
    input.signal?.throwIfAborted()
    if (action === 'get_window_state') {
      // Match the last live image on this exact surface. Let the driver
      // scale its own capture so clicks and accessibility geometry agree.
      if (this.lastLiveFrame?.key === getVisualTransformKey(input, parameters) &&
          parameters['include_screenshot'] !== false && parameters['max_image_dimension'] === undefined) {
        parameters = { ...parameters, max_image_dimension: this.lastLiveFrame.longEdge }
      }
      // Token drags need geometry on every OS. Fetch it in the same snapshot
      // as the Markdown so a second tree walk cannot invalidate the tokens.
      this.sheet = undefined
      this.observedControls = undefined
      if (parameters['tree_format'] === 'markdown' && parameters['include_accessibility_tree'] !== false &&
          (driver.readSheetFocus || parameters['include_screenshot'] !== false)) {
        parameters = { ...parameters, tree_format: 'both' }
      }
    }
    let result = await this.callDriverAction(driver, action, parameters, input.signal)

    input.signal?.throwIfAborted()
    if (this.shouldRestoreSession(result)) {
      input.onProgress?.({
        source: 'log',
        message: 'Restoring the computer-use session.'
      })
      const session = parameters['session']
      // Catalog-only actions use Cua's implicit transport session. They can
      // expire while named-session actions continue, and cannot accept a label.
      const sessionResult = await startCuaSession(driver, typeof session === 'string' ? session : undefined)
      if (hasCuaError(sessionResult) || this.resultCompactor.getStructuredFailure(
        parseJsonRecord(sessionResult.structuredJson) || parseJsonRecord(sessionResult.rawJson)
      )) {
        return sessionResult
      }
      if (typeof session === 'string') {
        await this.runtimeManager.restoreActivityOverlay(driver, input, session)
      }
      result = await this.callDriverAction(driver, action, parameters, input.signal)
    }

    if (action === 'get_window_state') {
      const key = getVisualTransformKey(input, parameters)
      this.revisions.delete(key)
      const state = parseJsonRecord(result.structuredJson) ?? parseJsonRecord(result.rawJson)
      if (hasCuaError(result) || !state || state['pid'] !== parameters['pid'] || state['window_id'] !== parameters['window_id']) {
        return result
      }
      if (process.platform === 'win32' && !this.resultCompactor.getStructuredFailure(state)) {
        verifyWindowsFrame(state, result)
      }
      if (hasText(state['snapshot_id']) && Number.isSafeInteger(state['ui_tree_revision'])) {
        this.rememberVisualState(this.revisions, key, {
          snapshot: state['snapshot_id'], revision: Number(state['ui_tree_revision']),
          dragPoints: result.degraded || !result.images.at(-1)?.dataBase64 ? undefined : this.getDragPoints(state)
        })
      }
    }
    return result
  }

  /**
   * Foreground keystrokes can be rejected by a native sheet despite correct
   * focus. Bind just this edit to the focused field and verify it before any
   * subsequent input. A null result means no input has been attempted.
   */
  private async typeInFocusedSheet(
    runtime: ManagedComputerUseRuntime,
    input: ToolExecutionContext,
    action: 'type_text' | 'set_value',
    parameters: Record<string, unknown>,
    { namedTextTarget: namedTarget, requireSheet }: ActionObservationOptions
  ): Promise<CuaToolResult | null> {
    const { driver } = runtime
    if (!driver.readSheetFocus) return null
    const { method, target, session, element_token: token } = parameters
    const setter = action === 'set_value'
    const mode = setter ? ComputerUseTextInputMode.Replace : parameters['mode']
    const text = setter ? parameters['value'] : parameters['text']
    const window = asRecord(target) ?? parameters
    const pid = window['pid']
    const windowId = window['window_id']
    if (!isWindowId(pid) || !isWindowId(windowId) || typeof text !== 'string') return null

    const sheet = this.sheet?.window === getVisualTransformKey(input, window) ? this.sheet : undefined
    const observed = hasText(token) ? sheet?.fields.get(token) : undefined
    if (setter) {
      // set_value also operates on menus. Only intercept observed text fields.
      if (!namedTarget && observed === undefined) return null
    } else if (parameters['delivery_mode'] !== CUA_FOREGROUND_DELIVERY_MODE ||
        (method ?? ComputerUseTextInputMethod.Type) !== ComputerUseTextInputMethod.Type ||
        !Object.values(ComputerUseTextInputMode).includes((mode ?? ComputerUseTextInputMode.Insert) as ComputerUseTextInputMode)) return null

    const windowTarget = target ? { target } : { pid, window_id: windowId }
    // Only prepare_save may restore focus. Ordinary edits still require
    // the original focused field and must never target a different sheet.
    let savePanel: Record<string, unknown> | undefined
    if (requireSheet === 'observed') {
      const windows = await this.readWindowInventory(runtime, input, { on_screen_only: true })
      const panel = windows.find((item) => item['pid'] === pid && item['window_id'] === windowId && isVisibleWindow(item))
      if (!sheet || !panel) {
        throw new Error('Observe the active Save sheet and use its current window ID before preparing the file. No text was sent.')
      }
      // A tag suggestion popup may sit above the focused sheet. Match the
      // sheet bounds before refocusing, then recheck z-order before writing.
      savePanel = asRecord(panel['bounds']) ?? {}
    }
    const focus = await driver.readSheetFocus(pid, input.signal, savePanel)
    if (!focus && sheet) throw new Error('Sheet focus was lost. Observe the window before editing.')
    if (!focus) return null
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
      if (!current || !sameFrame(current, focus)) throw new Error('Sheet focus changed. Inspect the field before continuing.')
      const elements = await this.readSequenceElements(input, window)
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
          this.selectSequenceElement(elements, 'type_text', namedTarget, false) !== field) {
        throw new Error('The named field does not have focus. No text was sent.')
      }
      const windows = await this.readWindowInventory(runtime, input, { on_screen_only: true })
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
      const selected = await this.callAction(driver, input, 'hotkey', {
        ...windowTarget, session, keys: COMPUTER_USE_SELECT_ALL_KEYS, delivery_mode: CUA_FOREGROUND_DELIVERY_MODE
      })
      if (hasCuaError(selected) || this.resultCompactor.getStructuredFailure(
        parseJsonRecord(selected.structuredJson) || parseJsonRecord(selected.rawJson))) return selected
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
      if (hasCuaError(written) || this.resultCompactor.getStructuredFailure(
        parseJsonRecord(written.structuredJson) || parseJsonRecord(written.rawJson))) return written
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
   * Makes pixel-targeted typing honor the same focus contract on every driver.
   */
  private async callDriverAction(
    driver: ComputerUseDriver,
    action: string,
    parameters: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<CuaToolResult> {
    signal?.throwIfAborted()
    if (action === 'click' && parameters['count'] === 2 && hasText(parameters['element_token'])) {
      const { target, ...args } = parameters
      for (const key of ['button', 'count', 'action', 'modifier']) delete args[key]
      const window = asRecord(target)
      if (window) Object.assign(args, { pid: window['pid'], window_id: window['window_id'] })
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
      if (hasCuaError(clickResult) || this.resultCompactor.getStructuredFailure(clickOutput)) return clickResult
      for (const key of ['x', 'y', 'element_token', 'from_zoom', 'capture_id', 'ui_tree_revision']) {
        delete targetParameters[key]
      }
    }
    if (mode === ComputerUseTextInputMode.Replace) {
      signal?.throwIfAborted()
      const selectionParameters = { ...targetParameters, keys: COMPUTER_USE_SELECT_ALL_KEYS }
      const selected = await driver.callTool('hotkey', JSON.stringify(selectionParameters))
      const selectionOutput = parseJsonRecord(selected.structuredJson) || parseJsonRecord(selected.rawJson)
      if (hasCuaError(selected) || this.resultCompactor.getStructuredFailure(selectionOutput)) return selected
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
      const refusal = this.resultCompactor.getStructuredFailure(writtenOutput)
      if (hasCuaError(written) || refusal) {
        throw new ClipboardWriteError(refusal?.message || written.text || written.errorCode || 'Clipboard write failed.')
      }
      signal?.throwIfAborted()
      const pasteParameters = { ...targetParameters, keys: [COMPUTER_USE_SELECT_ALL_KEYS[0], 'v'] }
      return driver.callTool('hotkey', JSON.stringify(pasteParameters))
    }
    return driver.callTool('type_text', JSON.stringify({ ...targetParameters, text, literal, delay_ms }))
  }

  private shouldRestoreSession(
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
  private getDragPoints(state: Record<string, unknown>): Map<string, { x: number, y: number }> | undefined {
    const elements = state['elements']
    const width = state['screenshot_width']
    const height = state['screenshot_height']
    if (state['screenshot_frame_valid'] !== true || state['degraded'] || !Array.isArray(elements) ||
        typeof width !== 'number' || typeof height !== 'number') {
      return undefined
    }

    const points = new Map<string, { x: number, y: number }>()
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
      points.set(token, { x: Math.floor(x + w / 2), y: Math.floor(y + h / 2) })
    }
    return points
  }

  private mapCoordinatesToSource(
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
          !runtime.revisionActions.has(action) || !transform || transform.fromZoom || transform.sourceOffset) {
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

    const mappedParameters = { ...parameters }
    // Crop padding belongs to the native driver, not to Leon's image scaler.
    // Never let model-supplied flags reinterpret a full-window observation.
    delete mappedParameters['from_zoom']
    const hasPixels = fields.some((field) => typeof parameters[field] === 'number')
    // A capture is consumed atomically on pixel delivery. Keeping its ID
    // until the next observation lets the driver refuse a repeated stale click.
    if (hasPixels && (action === 'click' || action === 'type_text') && runtime.supportsCaptureId &&
        transform.captureId && !transform.fromZoom) mappedParameters['capture_id'] = transform.captureId
    if (transform.fromZoom && hasPixels) {
      const nativeAction = action === 'type_text' ? 'click' : action
      if (!runtime.zoomCapableActions.has(nativeAction)) {
        throw new Error(`${action} cannot use zoom coordinates. Take a fresh full-window screenshot before this action.`)
      }
      mappedParameters['from_zoom'] = true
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

  private rememberVisualTransform(
    input: ToolExecutionContext,
    action: string,
    parameters: Record<string, unknown>,
    transform: ComputerUseImageTransform | null,
    state: Record<string, unknown> | null,
    compacted?: Record<string, unknown>
  ): void {
    if (action !== 'get_window_state' && action !== 'get_desktop_state' && action !== 'zoom') return
    if (!transform) {
      // A new tree without an image cannot validate an older image's geometry.
      this.visualTransforms.delete(getVisualTransformKey(input, parameters))
      return
    }

    if (hasText(state?.['capture_id'])) transform.captureId = state['capture_id']
    const scale = state?.['scale_factor']
    if (action === 'get_desktop_state' && typeof scale === 'number' && Number.isFinite(scale) && scale > 0) {
      transform.desktopScale = scale
    }
    if (action === 'get_window_state') {
      transform.windowBounds = asRecord(state?.['window_bounds'] ?? compacted?.['window_bounds']) ?? undefined
    }
    this.rememberVisualState(
      this.visualTransforms,
      getVisualTransformKey(input, parameters),
      transform
    )
  }

  private rememberVisualStateId(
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
    this.rememberVisualState(
      this.visualStateIds,
      getVisualTransformKey(input, parameters),
      visualStateId
    )
  }

  /**
   * Accessibility rows are comparable only for the same window and walk limits.
   */
  private getSnapshotView(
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

  /** Keep only field geometry for the latest observation, never its text. */
  private rememberTextFields(
    input: ToolExecutionContext,
    parameters: Record<string, unknown>,
    elements: unknown[]
  ): void {
    const fields = new Map<string, Record<string, unknown> | null>()
    for (const item of elements) {
      const field = asRecord(item)
      if (field?.['role'] !== 'AXTextField' || !hasText(field['element_token'])) continue
      fields.set(field['element_token'], asRecord(field['frame']))
    }
    this.sheet = {
      window: getVisualTransformKey(input, parameters),
      savePanel: asRecord(elements[0])?.['automation_id'] === SAVE_PANEL_ID,
      openPanel: asRecord(elements[0])?.['automation_id'] === OPEN_PANEL_ID,
      fields
    }
  }

  /** Never retry a native time edit as text or send keys if the picker changed. */
  private async setPopoverTime(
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

  /** Keep the scope of each snapshot. Cua owns the rows and their expiry. */
  private async rememberSnapshot(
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
          if (element?.['role'] === 'AXSheet') sheets.add(element['automation_id'])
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
        let popover: PopoverTokens | undefined
        if (roles.has('AXPopover') && !sheets.size && !state['truncated'] && !parameters['query']) {
          const binding = this.revisions.get(getVisualTransformKey(input, parameters))

          if (binding && binding.snapshot === id) {
            popover = getPopoverTokens(state['elements'])
            binding.popoverTokens = popover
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

              if (value?.time && Number.isFinite(value.timestamp)) {
                Object.assign(picker, value)
                times.push(`${token}=${value.time}`)
              }
            }
          }
          state['input_hint'] = 'Check the item shown in the popover before editing. Use this window target for its controls.' +
            (popover.cancel ? ` To dismiss an unintended popover, use click with element_token="${popover.cancel}" and action="cancel" alone. Observe the result before continuing.` : '') +
            (popover.textFields.size ? ' Replace an AXTextField directly with set_value and its element_token.' : '') +
            (times.length ? ` Local times: ${times.join(', ')}. Use set_value with HH:mm on one time token per act. Check the returned times and use fresh tokens for the next change.` : '')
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
      this.rememberVisualState(this.snapshotViews, id, this.getSnapshotView(input, parameters))
    }
    return destinations
  }

  private rememberVisualState<T>(
    store: Map<string, T>,
    key: string,
    value: T
  ): void {
    store.delete(key)
    store.set(key, value)

    while (store.size > COMPUTER_USE_VISUAL_STATE_LIMIT) {
      const oldestKey = store.keys().next().value
      if (oldestKey === undefined) {
        break
      }
      store.delete(oldestKey)
    }
  }

  /**
   * A rejected capture cannot justify reusing older coordinates or hashes.
   */
  private forgetVisualState(
    input: ToolExecutionContext,
    parameters: Record<string, unknown>
  ): void {
    const key = getVisualTransformKey(input, parameters)
    this.visualTransforms.delete(key)
    this.visualStateIds.delete(key)
  }

  private boundWindowObservation(output: Record<string, unknown>): Record<string, unknown> {
    const field = asRecord(output['post_action_state'])?.['elements']
      ? 'post_action_state' : 'result'
    const result = asRecord(output[field])
    if (!result || !Array.isArray(result['elements'])) return output
    const elements = result['elements']
    const bounded = {
      ...result,
      elements: [] as unknown[],
      returned_element_count: 0,
      omitted_element_count: elements.length,
      elements_complete: false,
      hint: 'Use current window tokens. Query omitted controls; increase walk limits only for matching truncation reasons. For missing exact text, the next extraction step is Copy; use OCR only if Copy fails.'
    }
    // Include paths, metadata and envelope in the budget, not just AX elements.
    // Reserve the worst-case counter width so counters cannot overflow it.
    const budgetBase = { ...bounded, returned_element_count: elements.length }
    let remaining = COMPUTER_USE_MODEL_OUTPUT_MAX_CHARS -
      JSON.stringify({ ...output, [field]: budgetBase }).length
    for (const element of elements) {
      const cost = JSON.stringify(element).length + 1
      if (cost > remaining) continue
      bounded.elements.push(element)
      remaining -= cost
    }
    const omitted = elements.length - bounded.elements.length
    bounded.returned_element_count = bounded.elements.length
    bounded.omitted_element_count = omitted + Number(result['omitted_element_count'] || 0)
    bounded.elements_complete = omitted === 0 && result['elements_complete'] !== false
    return { ...output, [field]: bounded }
  }

  private describeModelCoordinateSpace(
    result: Record<string, unknown>,
    transform: ComputerUseImageTransform | null,
    setOfMark: ComputerUseSetOfMarkAnnotation[] = []
  ): Record<string, unknown> {
    const bounds = asRecord(result['window_bounds'])
    const marks = new Map(setOfMark.map(({ key, mark }) => [key, mark]))
    const elements = Array.isArray(result['elements'])
      ? result['elements'].map((value: unknown) => {
          const element = asRecord(value)
          if (!element) return value
          const { screen_frame: screenFrame, ...compact } = element
          const key = getComputerUseSetOfMarkKey(element)
          const mark = key ? marks.get(key) : undefined
          if (mark !== undefined) {
            compact['som_mark'] = mark
          }
          const frame = asRecord(screenFrame)
          if (!transform || !bounds || !frame) return compact
          const x = Number(frame['x']) + Number(frame['w']) / 2 - Number(bounds['x'])
          const y = Number(frame['y']) + Number(frame['h']) / 2 - Number(bounds['y'])
          const width = Number(bounds['width'])
          const height = Number(bounds['height'])
          if (
            ![x, y, width, height].every(Number.isFinite) ||
            Number(frame['w']) <= 1 || Number(frame['h']) <= 1 ||
            width <= 0 || height <= 0 ||
            x < 0 || y < 0 || x >= width || y >= height
          ) return compact
          return {
            ...compact,
            pixel_center: {
              x: Math.round(x / width * (transform.model.width - 1)),
              y: Math.round(y / height * (transform.model.height - 1))
            },
            pixel_bounds: {
              x: Math.round(Math.max(0, x - Number(frame['w']) / 2) / width * (transform.model.width - 1)),
              y: Math.round(Math.max(0, y - Number(frame['h']) / 2) / height * (transform.model.height - 1)),
              width: Math.round((Math.min(width, x + Number(frame['w']) / 2) - Math.max(0, x - Number(frame['w']) / 2)) / width * (transform.model.width - 1)),
              height: Math.round((Math.min(height, y + Number(frame['h']) / 2) - Math.max(0, y - Number(frame['h']) / 2)) / height * (transform.model.height - 1))
            }
          }
        })
      : undefined

    const observation = {
      ...result,
      ...(elements ? {
        elements,
        hint: [
          result['hint'],
          setOfMark.length > 0
            ? 'Numbered labels in the attached image match elements[].som_mark.'
            : '',
          'pixel_center uses the attached image\'s pixels; use it if AX activation has no effect. Raw log frames are not click coordinates.'
        ].filter(Boolean).join(' ')
      } : {})
    }
    if (!transform) return observation

    return {
      ...observation,
      screenshot_width: transform.model.width,
      screenshot_height: transform.model.height,
      source_screenshot_width: transform.source.width,
      source_screenshot_height: transform.source.height,
      coordinate_space: 'attached_model_image',
      image_kind: transform.fromZoom ? 'zoom_crop' : bounds ? 'full_window' : 'desktop',
      ...(!transform.fromZoom && !bounds ? {
        capture_target: { kind: 'desktop', display_id: 'primary' },
        text_extraction_hint: 'Use this desktop image to locate the source, not to transcribe exact text or URLs. Next inspect accessibility with get_window_state(include_screenshot=false), then if the text is missing right-click the source using these desktop pixels and target={kind:"desktop",display_id:"primary"}; inspect the menu and use copy_text on Copy. A failed window capture does not prevent this desktop Copy path. OCR is the fallback after accessibility and copying fail, not the next step after this screenshot.'
      } : {}),
      ...(transform.fromZoom ? {
        zoomed: true,
        zoom_hint: 'This is a window crop. When present, yellow x/y guides label actual crop pixels, not controls. Locate the target center against these guides before clicking; do not guess from the earlier image. Pass crop pixels directly with the same pid/window_id, including inside copy_text. Do not calculate scale/offset or convert to window coordinates; Leon already maps the crop. For unsupported pixel actions or another zoom, first get a full-window screenshot.'
      } : {}),
      coordinate_hint: `Use only this attached image's pixels: x=0..${transform.model.width - 1}, y=0..${transform.model.height - 1}. Use current elements or pixel_center; never source dimensions, old images or normalized coordinates.`,
      // Ground uncertain positions before delivery rather than relying on
      // post-action no-op detection to correct a guessed click.
      ...(!transform.fromZoom && bounds ? {
        grounding_hint: 'Locate controls in this image; layout changes invalidate old positions. Re-locate ineffective typing before retrying. Use zoom for small controls, not as the default text-extraction step; pass crop pixels with capture_target directly without conversion.'
      } : {})
    }
  }

  private async captureStateAfterAction(
    runtime: ManagedComputerUseRuntime,
    input: ToolExecutionContext,
    actionParameters: Record<string, unknown>,
    action: string,
    verifyWindow = false,
    treePreference?: ActionObservationOptions['treePreference'],
    expectedTitle?: string
  ): Promise<CapturedComputerUseState | null> {
    const target = asRecord(actionParameters['target'])
    // The caller explicitly selects desktop scope for menus and popups.
    const isDesktop = actionParameters['scope'] === 'desktop' || target?.['kind'] === 'desktop'
    const pid = actionParameters['pid'] ?? target?.['pid']
    const windowId = actionParameters['window_id'] ?? target?.['window_id']
    const captureAction = isDesktop ? 'get_desktop_state' : 'get_window_state'
    if (
      !isDesktop &&
      (typeof pid !== 'number' || typeof windowId !== 'number')
    ) {
      return null
    }

    input.onProgress?.({
      source: 'log',
      message: 'Capturing the resulting interface state.'
    })
    const session = actionParameters['session']
    const accessibilityOnly = !isDesktop &&
      runtime.driver.desktopSetup === CuaDesktopSetupState.AccessibilityOnly
    const captureParameters: Record<string, unknown> = isDesktop
      ? {}
      : this.applyObservationDefaults('get_window_state', {
          pid,
          window_id: windowId,
          include_screenshot: !accessibilityOnly
        })
    if (
      typeof session === 'string' &&
      runtime.sessionAwareActions.has(captureAction)
    ) {
      captureParameters['session'] = session
    }

    // A GTK button can acknowledge a press before the accessibility tree
    // changes. Even the cursor can change the PNG. Re-read the same window
    // for a bounded time before offering another decision, never replay input.
    const baseline = runtime.driver.desktopSetup === CuaDesktopSetupState.GnomeWindows &&
      action === 'click' && hasText(actionParameters['element_token']) &&
      this.gnomeTree?.view === this.getSnapshotView(input, captureParameters)
      ? this.gnomeTree.digest : undefined
    const deadline = performance.now() + COMPUTER_USE_OBSERVATION_SETTLE_MAX_MS
    let captureResult: CuaToolResult
    let structuredResult: Record<string, unknown> | null
    for (;;) {
      captureResult = await this.callAction(runtime.driver, input, captureAction, captureParameters)
      structuredResult = parseJsonRecord(captureResult.structuredJson) || parseJsonRecord(captureResult.rawJson)
      const tree = structuredResult?.['tree_markdown']
      if (!baseline || hasCuaError(captureResult) || !structuredResult || !hasText(tree) ||
          structuredResult['pid'] !== pid || structuredResult['window_id'] !== windowId ||
          createHash('sha256').update(tree).digest('hex') !== baseline || performance.now() >= deadline) {
        break
      }
      await delay(COMPUTER_USE_WINDOW_CHANGE_TIMEOUT_MS, undefined, { signal: input.signal })
    }

    const failure = this.resultCompactor.getStructuredFailure(structuredResult)
    if (hasCuaError(captureResult) || failure) {
      const code = failure?.code || captureResult.errorCode || COMPUTER_USE_CAPTURE_FAILED_ERROR_CODE
      return this.failedCapture(input, captureParameters, code,
        failure?.message || captureResult.text,
        structuredResult?.['screenshot_frame_valid'] === false
          ? { screenshot_error: structuredResult['screenshot_error'] }
          : structuredResult || {})
    }
    if ((verifyWindow || action === 'bring_to_front') &&
      (structuredResult?.['pid'] !== pid || structuredResult?.['window_id'] !== windowId)) {
      return this.failedCapture(input, captureParameters, COMPUTER_USE_CAPTURE_FAILED_ERROR_CODE,
        'The capture did not identify the intended window. Observe it before using its pixels.')
    }
    // A closed dialog can return stale elements. Only a complete, exact
    // accessibility read may stand alone when visual capture is disabled.
    const verifiedTree = accessibilityOnly && structuredResult?.['elements_complete'] === true &&
      structuredResult['truncated'] === false && hasWindowTree(structuredResult, captureParameters)

    if (!verifiedTree && (structuredResult?.['screenshot_frame_valid'] === false || !captureResult.images.length)) {
      return this.failedCapture(input, captureParameters,
        COMPUTER_USE_CAPTURE_FAILED_ERROR_CODE,
        'The resulting interface has no valid screenshot. Refresh the current target before using its pixels or element tokens.')
    }
    const elements = structuredResult?.['elements']
    const editor = treePreference === 'editor' && Array.isArray(elements) &&
      elements.some((item) => {
        const field = asRecord(item)
        // macOS may omit AXEnabled on a document's text area. This only
        // selects the preview. Sheet input still requires verified focus.
        if (field?.['role'] === 'AXTextArea') return field['enabled'] !== false
        return field?.['enabled'] === true && field['role'] === 'AXTextField' &&
          asRecord(elements[0])?.['role'] === 'AXSheet'
      })
    if (!isDesktop && structuredResult) {
      await this.rememberSnapshot(input, captureParameters, structuredResult, runtime.driver)
    }

    const compactedResult = structuredResult
      ? this.resultCompactor.compact(input, captureAction, structuredResult)
      : null
    // Keep the full frame for recovery. Only omit the model copy when
    // the fresh tree itself shows the value and no menu or sheet covers it.
    const value = actionParameters['value']
    const matchingValue = treePreference === 'value' && !verifyWindow && hasText(value) &&
      hasText(compactedResult?.result['tree_markdown']) && compactedResult.result['tree_markdown'].includes(value) &&
      Array.isArray(elements) && !elements.some((item) => {
        const role = asRecord(item)?.['role']
        return role === 'AXSheet' || role === 'AXMenu'
      }) && elements.filter((item) => {
        const field = asRecord(item)
        return (field?.['role'] === 'AXPopUpButton' || field?.['role'] === 'AXTextField') &&
          field['value'] === value && field['enabled'] !== false && field['visible'] !== false
      }).length === 1
    const preferTree = editor || matchingValue || (treePreference === 'window' &&
      (!verifyWindow || (expectedTitle !== undefined && structuredResult?.['window_title'] === expectedTitle)))
    const treeOnly = preferTree && !isDesktop && !captureResult.degraded &&
      structuredResult?.['screenshot_frame_valid'] === true && structuredResult['truncated'] === false &&
      hasWindowTree(structuredResult, captureParameters) &&
      Number(structuredResult['returned_element_count']) > 1 &&
      hasText(compactedResult?.result['tree_markdown'])
    const persistedImages = await this.artifactStore.persistImages(
      input,
      captureAction,
      structuredResult,
      captureResult,
      this.setOfMarkModeResolver(input),
      !treeOnly
    )
    this.rememberVisualTransform(
      input,
      captureAction,
      captureParameters,
      persistedImages.transform, structuredResult
    )
    this.rememberVisualStateId(
      input,
      captureAction,
      captureParameters,
      persistedImages.visualStateId
    )
    const observation = this.describeModelCoordinateSpace(
      {
        ...(compactedResult?.result || {
          text: this.artifactStore.buildTextPreview(captureResult.text)
        }),
        ...(persistedImages.visualStateId
          ? { visual_state_id: persistedImages.visualStateId }
          : {})
      },
      persistedImages.transform,
      persistedImages.setOfMark
    )
    if (isDesktop) {
      // Native menus are composited outside a window capture on macOS.
      // Label the new coordinate space so it cannot be used as window pixels.
      observation['capture_target'] = { kind: 'desktop', display_id: 'primary' }
      observation['hint'] = 'Use target={kind:"desktop",display_id:"primary"} for these image pixels, not window coordinates. For a small menu row, use zoom(scope="desktop",purpose="act") first, then click its centre with copy_text if copying. A highlighted row alone does not prove execution.'
    } else if (verifyWindow || action === 'bring_to_front') {
      observation['capture_target'] = { kind: 'window', pid, window_id: windowId }
    }
    // Post-action captures are tutorial evidence too; bind annotation geometry
    // to their own screenshot rather than the pre-action snapshot.
    await this.artifactStore.persistCaptureMetadata(persistedImages, observation)
    return {
      result: observation,
      artifacts: persistedImages.artifacts,
      modelFiles: persistedImages.modelFiles,
      visualStateId: persistedImages.visualStateId
    }
  }

  /**
   * Retains capture failures as evidence without reclassifying delivered input.
   */
  private failedCapture(
    input: ToolExecutionContext,
    parameters: Record<string, unknown>,
    code: string,
    message: string,
    result: Record<string, unknown> = {}
  ): CapturedComputerUseState {
    this.forgetVisualState(input, parameters)
    return {
      result: {
        ...result, success: false, error_code: code, message,
        recovery: this.getActionRecovery(result, parameters, code)
      },
      artifacts: [], modelFiles: [], visualStateId: null
    }
  }

  private getSuccessMessage(result: Record<string, unknown>): string {
    if (isComputerUseEffectUncertain(result['effect'])) {
      return 'Input was delivered, but its intended effect is unverified. Observe the target before deciding whether to retry.'
    }
    return 'Computer-use action completed.'
  }

  private failure(message: string): ToolRuntimeResult {
    return {
      success: false,
      message,
      output: {
        success: false,
        error: message
      }
    }
  }
}
