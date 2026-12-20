import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

import type {
  CuaExecutionContext as ToolExecutionContext,
  CapturedComputerUseState,
  CuaToolResult,
  ManagedComputerUseRuntime
} from '../types'
import {
  COMPUTER_USE_DIALOG_POLL_INTERVAL_MS,
  COMPUTER_USE_OBSERVATION_SETTLE_MAX_MS,
  COMPUTER_USE_CAPTURE_FAILED_ERROR_CODE,
  COMPUTER_USE_WINDOW_CHANGE_TIMEOUT_MS
} from '../constants'
import { getVisualTransformKey } from '../computer-use-coordinate-mapper'
import { CuaDesktopSetupState } from '../cua/cua-desktop-setup'
import { asRecord, hasCuaError, hasText, hasWindowTree, parseJsonRecord } from '../utils'
import type { ActionObservationOptions, RuntimeContext } from './cua-runtime-context'
import { getActionRecovery } from './cua-runtime-recovery'
import { describeModelCoordinateSpace } from './cua-runtime-observation-output'
import { applyObservationDefaults, callAction } from './cua-runtime-driver'

/**
 * Observe the selected surface without repeating the action that changed it.
 */
export async function captureStateAfterAction(
  context: RuntimeContext,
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
    : applyObservationDefaults('get_window_state', {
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
    context.state.gnomeTree?.view === context.state.getSnapshotView(input, captureParameters)
    ? context.state.gnomeTree.digest : undefined
  const token = actionParameters['element_token']
  const menuSelection = action === 'click' && hasText(token) &&
    context.state.revisions.get(getVisualTransformKey(input, actionParameters))?.menuItems?.has(token)
  const deadline = performance.now() + (menuSelection
    ? COMPUTER_USE_WINDOW_CHANGE_TIMEOUT_MS : COMPUTER_USE_OBSERVATION_SETTLE_MAX_MS)
  let captureResult: CuaToolResult
  let structuredResult: Record<string, unknown> | null
  for (;;) {
    captureResult = await callAction(context, runtime.driver, input, captureAction, captureParameters)
    structuredResult = parseJsonRecord(captureResult.structuredJson) || parseJsonRecord(captureResult.rawJson)
    const tree = structuredResult?.['tree_markdown']
    if ((!baseline && !menuSelection) || hasCuaError(captureResult) || !structuredResult ||
        structuredResult['pid'] !== pid || structuredResult['window_id'] !== windowId ||
        performance.now() >= deadline) {
      break
    }
    // Re-read only while the native popup is still in the returned tree.
    // A changed field value alone does not mean the next control is exposed.
    const menuOpen = menuSelection && Array.isArray(structuredResult['elements']) &&
      structuredResult['elements'].some((item) => asRecord(item)?.['role'] === 'AXMenu')
    if (!menuOpen && (!baseline || !hasText(tree) || createHash('sha256').update(tree).digest('hex') !== baseline)) {
      break
    }
    await delay(menuOpen ? COMPUTER_USE_DIALOG_POLL_INTERVAL_MS : COMPUTER_USE_WINDOW_CHANGE_TIMEOUT_MS,
      undefined, { signal: input.signal })
  }

  const failure = context.resultCompactor.getStructuredFailure(structuredResult)
  if (hasCuaError(captureResult) || failure) {
    const code = failure?.code || captureResult.errorCode || COMPUTER_USE_CAPTURE_FAILED_ERROR_CODE
    return failedCapture(context, input, captureParameters, code,
      failure?.message || captureResult.text,
      structuredResult?.['screenshot_frame_valid'] === false
        ? { screenshot_error: structuredResult['screenshot_error'] }
        : structuredResult || {})
  }
  if ((verifyWindow || action === 'bring_to_front') &&
    (structuredResult?.['pid'] !== pid || structuredResult?.['window_id'] !== windowId)) {
    return failedCapture(context, input, captureParameters, COMPUTER_USE_CAPTURE_FAILED_ERROR_CODE,
      'The capture did not identify the intended window. Observe it before using its pixels.')
  }
  // A closed dialog can return stale elements. Only a complete, exact
  // accessibility read may stand alone when visual capture is disabled.
  const verifiedTree = accessibilityOnly && structuredResult?.['elements_complete'] === true &&
    structuredResult['truncated'] === false && hasWindowTree(structuredResult, captureParameters)

  if (!verifiedTree && (structuredResult?.['screenshot_frame_valid'] === false || !captureResult.images.length)) {
    return failedCapture(context, input, captureParameters,
      COMPUTER_USE_CAPTURE_FAILED_ERROR_CODE,
      'The resulting interface has no valid screenshot. Refresh the current target before using its pixels or element tokens.')
  }
  const elements = structuredResult?.['elements']
  const editor = treePreference === 'editor' && Array.isArray(elements) &&
    elements.some((item) => {
      const field = asRecord(item)
      // macOS may omit AXEnabled on a document's text area. This only
      // selects the preview. Sheet input still requires verified focus.
      if (field?.['role'] === 'AXTextArea') {
        return field['enabled'] !== false
      }
      return field?.['enabled'] === true && field['role'] === 'AXTextField' &&
        asRecord(elements[0])?.['role'] === 'AXSheet'
    })
  if (!isDesktop && structuredResult) {
    await context.state.rememberSnapshot(input, captureParameters, structuredResult, runtime.driver)
  }

  const compactedResult = structuredResult
    ? context.resultCompactor.compact(input, captureAction, structuredResult)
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
  const persistedImages = await context.artifactStore.persistImages(
    input,
    captureAction,
    structuredResult,
    captureResult,
    context.setOfMarkModeResolver(input),
    !treeOnly
  )
  context.state.rememberVisualTransform(
    input,
    captureAction,
    captureParameters,
    persistedImages.transform, structuredResult
  )
  context.state.rememberVisualStateId(
    input,
    captureAction,
    captureParameters,
    persistedImages.visualStateId
  )
  const observation = describeModelCoordinateSpace(
    {
      ...(compactedResult?.result || {
        text: context.artifactStore.buildTextPreview(captureResult.text)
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
  await context.artifactStore.persistCaptureMetadata(persistedImages, observation)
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
export function failedCapture(
  context: RuntimeContext,
  input: ToolExecutionContext,
  parameters: Record<string, unknown>,
  code: string,
  message: string,
  result: Record<string, unknown> = {}
): CapturedComputerUseState {
  context.state.forgetVisualState(input, parameters)
  return {
    result: {
      ...result, success: false, error_code: code, message,
      recovery: getActionRecovery(result, parameters, code)
    },
    artifacts: [], modelFiles: [], visualStateId: null
  }
}
