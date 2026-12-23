import { setTimeout as delay } from 'node:timers/promises'

import type { ToolRuntimeResult } from '@sdk/tool-runtime-types'

import {
  ComputerUseZoomPurpose,
  type CuaExecutionContext as ToolExecutionContext,
  type ManagedComputerUseRuntime
} from '../types'
import type { PopoverPicker } from '../cua/macos/automation/popover-time'
import { assertOpenableBundle } from '../cua/macos/applications'
import { matchRegisteredApplications } from '../computer-use-application-launcher'
import { DIALOG_OPENING_ACTIONS, normalizeActionArguments, resolveSettleMs } from '../computer-use-action-sequence'
import {
  COMPUTER_USE_FOLLOW_NEW_WINDOW_PARAMETER,
  CUA_FOREGROUND_DELIVERY_MODE,
  CUA_POST_ACTION_WAIT_PARAMETER,
  CUA_SKIP_POST_ACTION_WAIT,
  COMPUTER_USE_APP_QUERY_PARAMETER,
  COMPUTER_USE_APP_QUERIES_PARAMETER,
  COMPUTER_USE_CAPTURE_ACTIONS,
  COMPUTER_USE_CAPTURE_AFTER_PARAMETER
} from '../constants'
import { getVisualTransformKey } from '../computer-use-coordinate-mapper'
import { CuaDesktopSetupState } from '../cua/cua-desktop-setup'
import { asRecord, hasText, getFrontWindow, isWindowId } from '../utils'
import type { ActionObservationOptions, RuntimeContext } from './cua-runtime-context'
import { failure } from './cua-runtime-recovery'
import { applyObservationDefaults, readApplicationInventory, readWindowInventory } from './cua-runtime-driver'
import { refreshPopoverButton } from './cua-runtime-controls'
import { opensDialog, prepareWindowInput } from './cua-runtime-windows'
import type { PopoverTokens, SnapshotRevision } from './cua-runtime-observation-state'

interface ActionParameters {
  runtime: ManagedComputerUseRuntime
  actionParameters: Record<string, unknown>
  captureActivatedWindow: boolean
  captureAfter: boolean
  recording: boolean
  menuTitle: unknown
  settleMs: number
}

export interface PreparedAction extends ActionParameters {
  binding?: SnapshotRevision
  popoverTokens?: PopoverTokens
  picker?: PopoverPicker
  popoverInput: boolean
  missingBaseline: boolean
  previousVisualStateId?: string
  launchWindowBaseline: Map<string, Record<string, unknown>> | null
  windowOnly: boolean
  menu: boolean
  followWindowPid: unknown
  foreground?: Record<string, unknown>[]
  windowBaseline: Record<string, unknown>[] | null
}

/**
 * Validate capture options and translate the model's coordinates before
 * any input. A crop or a required fresh observation can finish here.
 */
export async function prepareParameters(
  context: RuntimeContext,
  input: ToolExecutionContext,
  action: string,
  parameters: Record<string, unknown>,
  timings: Record<string, number>,
  startedAt: number
): Promise<ActionParameters | ToolRuntimeResult> {
  const captureOption = parameters[COMPUTER_USE_CAPTURE_AFTER_PARAMETER]
  const activatesWindow = action === 'bring_to_front'
  const hasExactWindow = activatesWindow &&
    Number.isSafeInteger(parameters['pid']) && Number(parameters['pid']) > 0 &&
    Number.isSafeInteger(parameters['window_id']) && Number(parameters['window_id']) > 0
  // Explicit activation already changes focus. Capture the exact window
  // while it is available, unless the caller only needs to raise it.
  const captureActivatedWindow = activatesWindow && (captureOption ?? hasExactWindow) === true
  if (captureActivatedWindow && !hasExactWindow) {
    return failure('Focusing and capturing requires the exact observed pid and window_id. No input was sent.')
  }

  const runtime = await context.runtimeManager.get(input)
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
  if (action === 'invoke_menu') {
    delete driverParameters['wait_for_title']
  }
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
    return failure('zoom requires scope=desktop without window identifiers, or an exact pid/window_id, and a nonnegative, nonempty rectangle from that target’s latest screenshot.')
  }
  if (action === 'zoom') {
    const transform = context.state.visualTransforms.get(getVisualTransformKey(input, driverParameters))
    if (!transform || transform.fromZoom || transform.sourceOffset) {
      // A desktop or previous crop uses different axes. Return the missing
      // full-window observation, but never reinterpret the requested rectangle.
      const observation = await context.executeAction(input, desktopZoom ? 'get_desktop_state' : 'get_window_state', desktopZoom ? {} : {
        pid: driverParameters['pid'], window_id: driverParameters['window_id'], include_screenshot: true
      })
      if (!observation.success) {
        return observation
      }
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
  const coordinateSafeParameters = applyObservationDefaults(
    action,
    context.state.mapCoordinatesToSource(
      input,
      action,
      driverParameters,
      runtime
    )
  )
  if (zoomPurpose === ComputerUseZoomPurpose.Read || desktopZoom) {
    const key = getVisualTransformKey(input, driverParameters)
    const transform = context.state.visualTransforms.get(key)!
    const crop = await context.artifactStore.createReadingCrop(
      input, coordinateSafeParameters, transform
    )
    // Reading changes the image, not the target. Keep its exact offset so
    // the next click uses this crop rather than stale full-image pixels.
    context.state.visualTransforms.set(key, {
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
  const actionParameters = await context.runtimeManager.prepareParameters(
    runtime,
    input,
    action,
    coordinateSafeParameters
  )

  return { runtime, actionParameters, captureActivatedWindow, captureAfter, recording, menuTitle, settleMs }
}

/**
 * Bind controls to the current snapshot and check the active surface before
 * showing the pointer. Retain the window inventory for post-action verification.
 */
export async function prepareDelivery(
  context: RuntimeContext,
  input: ToolExecutionContext,
  action: string,
  observationOptions: ActionObservationOptions,
  prepared: ActionParameters
): Promise<PreparedAction | ToolRuntimeResult> {
  const { runtime, actionParameters, recording, captureAfter, menuTitle } = prepared
  const observeMenuWindow = hasText(menuTitle)
  const edit = observationOptions.popoverSequence?.edit
  if (edit) {
    if (!edit.confirmed) {
      throw new Error('Verify the previous edit before continuing. No click was sent.')
    }
    actionParameters['element_token'] = await refreshPopoverButton(context, input, actionParameters, edit.tokens)
  }
  const binding = context.state.revisions.get(getVisualTransformKey(input, actionParameters))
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
        typeof actionParameters['value'] === 'string' && (popoverTokens.textFields.has(token) || !!picker?.value)))
  const checkedClick = observationOptions.verifyClickInSequence &&
    (actionParameters['delivery_mode'] !== CUA_FOREGROUND_DELIVERY_MODE || observationOptions.nextNamedClick)
  const pointerContinuation = observationOptions.pointerBatch && observationOptions.pointerBatch !== 'last'
  // Return in Go to Folder is followed by our own wait for the original
  // panel. A generic driver delay cannot verify that specific transition.
  if ((checkedClick || observationOptions.returnPanel || observationOptions.verifyValue ||
      pointerContinuation) && runtime.actionsWithOptionalWait.has(action)) {
    actionParameters[CUA_POST_ACTION_WAIT_PARAMETER] = CUA_SKIP_POST_ACTION_WAIT
  }

  const since = actionParameters['since']

  if (action === 'get_window_state' && hasText(since)) {
    context.state.resolveSnapshotBaseline(input, actionParameters, since)
  }

  const previousVisualStateId = context.state.visualStateIds.get(
    getVisualTransformKey(input, actionParameters)
  )
  const launchBundle = actionParameters['bundle_id']
  if (process.platform === 'darwin' && action === 'launch_app' && hasText(launchBundle)) {
    assertOpenableBundle(launchBundle)
    const apps = await readApplicationInventory(context, runtime, input)
    const matches = await matchRegisteredApplications(runtime.driver, apps, [], 'bundle_id', launchBundle)
    if (matches.length !== 1) {
      return failure('No unique registered bundle ID. Use open_app with the application name. No launch was sent.')
    }
  }
  const launchWindowBaseline =
    action === 'launch_app'
      ? await context.applicationLauncher.captureWindowBaseline(runtime.driver)
      : null
  const source = asRecord(actionParameters['target'])
  const windowOnly = runtime.driver.desktopSetup === CuaDesktopSetupState.GnomeWindows
  const checkDialog = windowOnly && DIALOG_OPENING_ACTIONS.has(action) &&
    input.parameters[COMPUTER_USE_FOLLOW_NEW_WINDOW_PARAMETER] !== false
  const panel = context.state.gnomeChooser
  if (windowOnly && panel && source?.['pid'] === panel.pid && source['window_id'] === panel.window_id &&
      COMPUTER_USE_CAPTURE_ACTIONS.has(action)) {
    const windows = await readWindowInventory(context, runtime, input, { on_screen_only: true })
    if (windows.some((item) => getVisualTransformKey(input, item) === panel.key)) {
      throw new Error('The file chooser is still open. Observe its window before continuing. No input was sent.')
    }
    context.state.gnomeChooser = undefined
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
    throw new Error('Use a verified date (YYYY-MM-DD) or time (HH:mm) picker. Inspect the current controls. No input was sent.')
  }
  if (edit && !popoverInput) {
    throw new Error('The refreshed control is unavailable. No click was sent.')
  }
  const foreground = COMPUTER_USE_CAPTURE_ACTIONS.has(action)
    ? await prepareWindowInput(context, runtime, input, source ?? actionParameters, popoverInput) : undefined
  if (edit && (!foreground || getFrontWindow(foreground)?.['window_id'] !== edit.windowId)) {
    throw new Error('The edited popover changed. No click was sent.')
  }
  const windowBaseline = isWindowId(followWindowPid)
    ? foreground ?? await readWindowInventory(context, runtime, input,
      windowOnly ? { on_screen_only: true } : { pid: followWindowPid }
    ).catch(() => null)
    : null

  return {
    ...prepared,
    binding,
    popoverTokens,
    picker,
    popoverInput: !!popoverInput,
    missingBaseline: hasText(since) && !actionParameters['since'],
    previousVisualStateId,
    launchWindowBaseline,
    windowOnly,
    menu,
    followWindowPid,
    foreground,
    windowBaseline
  }
}
