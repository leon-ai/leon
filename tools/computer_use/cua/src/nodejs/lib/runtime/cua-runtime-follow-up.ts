import { setTimeout as delay } from 'node:timers/promises'

import type { CuaExecutionContext as ToolExecutionContext, CapturedComputerUseState } from '../types'
import { hasPortalRequest } from '../cua/linux/gnome/folder'
import { COMPUTER_USE_BUTTONS_NAME, isComputerUseEffectUncertain, REFUSED_CONTROL_CODES } from '../action-contract'
import {
  COMPUTER_USE_OBSERVATION_SETTLE_MAX_MS,
  COMPUTER_USE_CAPTURE_FAILED_ERROR_CODE,
  COMPUTER_USE_DIALOG_POLL_INTERVAL_MS,
  COMPUTER_USE_WINDOW_CHANGE_TIMEOUT_MS
} from '../constants'
import { getVisualTransformKey } from '../computer-use-coordinate-mapper'
import { asRecord, getFrontWindow, isVisibleWindow, hasText, isWindowId } from '../utils'
import type { ActionDelivery, ActionObservationOptions, RuntimeContext } from './cua-runtime-context'
import { isPopupRefusal } from './cua-runtime-recovery'
import { readWindowInventory } from './cua-runtime-driver'
import { opensDialog, gnomeFileChooser } from './cua-runtime-windows'
import { captureStateAfterAction, failedCapture } from './cua-runtime-capture'
import type { PreparedAction } from './cua-runtime-prepare'

/**
 * Observe the destination after delivery. A missing popup or a closed
 * sheet can change the capture target, but must never replay the input.
 */
export async function observeAfterAction(
  context: RuntimeContext,
  input: ToolExecutionContext,
  action: string,
  observationOptions: ActionObservationOptions,
  prepared: PreparedAction,
  delivery: ActionDelivery,
  primaryResult: Record<string, unknown>
): Promise<{
  capturedState: CapturedComputerUseState | null
  focusChanged: boolean
  visualStateUnchanged: boolean
}> {
  const { runtime, actionParameters, captureActivatedWindow, captureAfter, recording, menuTitle, settleMs,
    foreground, windowBaseline, followWindowPid, menu, previousVisualStateId, windowOnly } = prepared
  const { actionFailed, structuredFailure, result, structuredResult } = delivery
  const source = asRecord(actionParameters['target'])
  const observeMenuWindow = hasText(menuTitle)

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
    const windows = await readWindowInventory(context, runtime, input, { on_screen_only: true }).catch(() => [])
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
    const windows = await readWindowInventory(context, runtime, input, { on_screen_only: true }).catch(() => [])
    const front = getFrontWindow(windows.filter(isVisibleWindow))
    if (front && front['pid'] === source['pid'] && front['window_id'] === source['window_id']) {
      captureParameters = actionParameters
    }
  }
  // Hide the input overlay before capturing evidence, not just when the
  // tool returns; its animation otherwise makes unchanged screens differ.
  const recoverObservation = actionFailed && action === 'get_window_state' && Number(settleMs) > 0
  if (captureAfter || recoverObservation) {
    await context.runtimeManager.finishExecution(input)
  }
  // Wait after delivery, so an asynchronous destination can replace the
  // source window before capture. Never replay the input while waiting.
  if (captureAfter && !actionFailed && settleMs > 0) {
    await delay(settleMs)
  }
  // A popup can extend beyond its parent window or own a separate surface.
  const menuAction = (action === 'invoke_menu' && !observeMenuWindow) || (action === 'click' &&
    (actionParameters['button'] === 'right' || actionParameters['action'] === 'show_menu'))
  const capture = (targetParameters: Record<string, unknown>, verifyWindow = false): Promise<CapturedComputerUseState | null> =>
    captureStateAfterAction(context, runtime, input,
      menuAction && !actionFailed && !verifyWindow && !windowOnly
        ? { scope: 'desktop', session: actionParameters['session'] } : targetParameters, action,
      verifyWindow || popup || (observeMenuWindow && !actionFailed),
      recording || actionFailed || menuAction || process.platform !== 'darwin'
        ? undefined : observeMenuWindow ? 'window' : observationOptions.treePreference,
      observeMenuWindow ? menuTitle : undefined)
      .catch((error: unknown) => failedCapture(
        context,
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
        const windows = await readWindowInventory(context, runtime, input, { on_screen_only: true }).catch(() => [])
        if (panel) {
          const front = getFrontWindow(windows.filter(isVisibleWindow))
          if (!front || front['pid'] !== panel['pid']) {
            break
          }
          if (front['window_id'] === panel['window_id']) {
            capturedState = await capture({ target: panel, session: actionParameters['session'] }, true)
            break
          }
          if (front['window_id'] !== source?.['window_id']) {
            break
          }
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
          if (!window || window['title'] === menuTitle) {
            break
          }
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
        const windows = await readWindowInventory(context, runtime, input,
          requireFront ? { on_screen_only: true } : { pid: followWindowPid }).catch(() => [])
        const candidates = windows.filter((window) => window['pid'] === followWindowPid &&
          isVisibleWindow(window) && isWindowId(window['window_id']) &&
          window['window_id'] !== source?.['window_id'] && !previousIds.has(window['window_id']))
        const front = requireFront ? getFrontWindow(windows.filter(isVisibleWindow)) : undefined
        if (windowOnly && source && front && front['pid'] !== followWindowPid &&
            getFrontWindow(windowBaseline.filter(isVisibleWindow))?.['window_id'] === originId) {
          const chooser = await gnomeFileChooser(context, input, source, windows, previousIds)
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
    const chooser = context.state.gnomeChooser
    if (windowOnly && !actionFailed && chooser && chooser.key === getVisualTransformKey(input, actionParameters)) {
      const windows = await readWindowInventory(context, runtime, input).catch(() => [])
      const front = getFrontWindow(windows.filter(isVisibleWindow))
      if (front?.['pid'] === chooser.pid && front['window_id'] === chooser.window_id &&
          !windows.some((item) => item['window_id'] === capturedWindowId)) {
        context.state.gnomeChooser = undefined
        destination = await capture({
          pid: chooser.pid, window_id: chooser.window_id, session: actionParameters['session']
        }, true)
      }
    }
    if (process.platform === 'darwin' && !actionFailed && source?.['kind'] === 'window') {
      // Closing a sheet can invalidate its window ID. Prefer the newly
      // exposed parent to desktop pixels only after the source is gone.
      const windows = await readWindowInventory(context, runtime, input, { on_screen_only: true }).catch(() => [])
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

  return { capturedState, focusChanged, visualStateUnchanged }
}
