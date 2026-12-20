import { setTimeout as delay } from 'node:timers/promises'

import type { ToolRuntimeResult } from '@sdk/tool-runtime-types'

import type { CuaExecutionContext as ToolExecutionContext, ManagedComputerUseRuntime } from '../types'
import { findGnomeFileChooser } from '../cua/linux/gnome/folder'
import { matchRegisteredApplications } from '../computer-use-application-launcher'
import {
  COMPUTER_USE_OBSERVATION_SETTLE_MAX_MS,
  COMPUTER_USE_CAPTURE_AFTER_PARAMETER,
  COMPUTER_USE_DIALOG_POLL_INTERVAL_MS,
  COMPUTER_USE_OPEN_APP_POLL_INTERVAL_MS
} from '../constants'
import { getVisualTransformKey } from '../computer-use-coordinate-mapper'
import { CuaDesktopSetupState, isCuaWaylandSession } from '../cua/cua-desktop-setup'
import {
  asRecord,
  getFrontWindow,
  isVisibleWindow,
  hasCuaError,
  hasText,
  isWindowId,
  parseJsonRecord
} from '../utils'
import type { RuntimeContext } from './cua-runtime-context'
import { ForegroundChangedError, failure } from './cua-runtime-recovery'
import { readApplicationInventory, readWindowInventory, callDriverAction } from './cua-runtime-driver'

/**
 * Menu ellipses indicate an expected dialog transition.
 */
export function opensDialog(labels: unknown): boolean {
  const leaf = Array.isArray(labels) ? labels.at(-1) : undefined
  return hasText(leaf) && (leaf.endsWith('…') || leaf.endsWith('...'))
}

/**
 * Locate the exact visible window used to position the overlay.
 */
export function windowBounds(
  windows: Record<string, unknown>[],
  target: Record<string, unknown>
): Record<string, unknown> | null {
  const match = windows.find((item) => item['pid'] === target['pid'] &&
    item['window_id'] === target['window_id'] && isVisibleWindow(item))
  return asRecord(match?.['bounds'])
}

/**
 * Stop delivery if the target moved while the overlay was travelling.
 */
export function verifyPointerBounds(before: Record<string, unknown> | null, after: Record<string, unknown> | null): void {
  if (!before || !after || ['x', 'y', 'width', 'height'].some((key) => before[key] !== after[key])) {
    throw new Error('The target window moved or resized. Observe again. No input was sent.')
  }
}

/**
 * Retire the watcher after two confirmed zero-input point refusals. Never replay the batch.
 */
export async function refreshRefusedWindow(
  context: RuntimeContext,
  input: ToolExecutionContext,
  target: Record<string, unknown>,
  receipt: ToolRuntimeResult
): Promise<ToolRuntimeResult> {
  await context.state.closeLive()
  const { pid, window_id } = target
  const window = { kind: 'window', pid, window_id }
  const observation = await observeExactWindow(context, input, { pid, window_id, include_screenshot: true })
  const state = asRecord(observation.output['result'])
  // Never return the retired handle or its image alongside a native capture.
  const counts = { ...receipt.output }
  delete counts['capture_target']
  delete counts['post_action_state']
  delete counts['artifacts']
  if (!observation.success || !state || state['screenshot_frame_valid'] !== true ||
      !observation.modelFiles?.length || state['degraded']) {
    context.state.forgetVisualState(input, window)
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

/**
 * Track the verified owner while a portal chooser has foreground focus.
 */
export async function gnomeFileChooser(
  context: RuntimeContext,
  input: ToolExecutionContext,
  owner: Record<string, unknown>,
  windows: Record<string, unknown>[],
  previousIds?: Set<unknown>
): Promise<{ pid: number, window_id: number } | undefined> {
  const chooser = await findGnomeFileChooser(owner, windows, previousIds, input.signal)
  if (!chooser || !isWindowId(owner['pid']) || !isWindowId(owner['window_id'])) {
    return
  }

  context.state.gnomeChooser = {
    key: getVisualTransformKey(input, chooser), pid: owner['pid'], window_id: owner['window_id']
  }
  return chooser
}

/**
 * Resolve and inspect the requested window in one read-only operation.
 */
export async function observeWindow(
  context: RuntimeContext,
  input: ToolExecutionContext,
  parameters: Record<string, unknown>
): Promise<ToolRuntimeResult> {
  const {
    pid, window_id: windowId, app_name: appName, window_title: title, include_screenshot: screenshot
  } = parameters
  const exact = pid !== undefined || windowId !== undefined
  if ((exact && (!isWindowId(pid) || !isWindowId(windowId) || appName !== undefined || title !== undefined)) ||
      (appName !== undefined && !hasText(appName)) || (title !== undefined && !hasText(title))) {
    return failure('Choose an app or window title, or supply both observed pid and window_id.')
  }
  const options = {
    ...(hasText(parameters['query']) ? { query: parameters['query'] } : {}),
    ...(hasText(parameters['since']) ? { since: parameters['since'] } : {}),
    ...(typeof screenshot === 'boolean' ? { include_screenshot: screenshot } : {})
  }
  if (exact) {
    // A direct ID can also refer to a covered window. Keep the inspection
    // passive and never infer permission to activate from an unknown order.
    const windows = process.platform === 'darwin' || wantsLive(input)
      ? await readWindowInventory(context, await context.runtimeManager.get(input), input, { on_screen_only: true }).catch(() => [])
      : []
    const target = input.functionName === 'get_window_state' ? parameters : { ...options, pid, window_id: windowId }
    return observeExactWindow(context, input, target, undefined,
      getFrontWindow(windows.filter(isVisibleWindow)))
  }
  const name = hasText(appName) ? appName.trim().toLowerCase() : undefined
  const runtime = await context.runtimeManager.get(input)
  // Only an authorized observe call can start this work. If listing needs
  // no session, resolve its target while the driver starts the named session.
  // Drain both operations on failure before releasing the serial driver.
  const [inventory, session] = await Promise.allSettled([
    readWindowInventory(context, runtime, input, { on_screen_only: true }),
    runtime.sessionAwareActions.has('get_window_state') && !runtime.sessionAwareActions.has('list_windows')
      ? context.runtimeManager.ensureSession(runtime, input) : undefined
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
        runtime.driver, await readApplicationInventory(context, runtime, input), [], 'name', name, input.signal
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
      current = await readWindowInventory(context, runtime, input, { on_screen_only: true })
      windows = current.filter(matchesWindow)
    }
  }
  if (title !== undefined && windows.length !== 1) {
    return failure('The title must identify one visible window. Inspect list_windows before continuing.')
  }
  if (name && windows.length === 0) {
    if (registered?.length) {
      return failure('The application is registered but has no visible window. Observation cannot launch it. If opening it was requested, use open_app with the same app_name.')
    }
    return failure(`No visible window matched ${JSON.stringify(appName)}. Use list_apps or list_windows to locate it.`)
  }
  // Array position is not a stacking-order guarantee. Missing or tied z-order
  // requires explicit discovery; never guess a target or activate an app.
  if (windows.length === 0 || ((name === undefined || windows.length > 1) &&
      windows.some((window) => !Number.isSafeInteger(window['z_index'])))) {
    return failure('A unique frontmost window could not be established. Use list_windows, then get_window_state with the intended pid/window_id.')
  }
  const window = getFrontWindow(windows)
  if (!window) {
    return failure('Frontmost window order is ambiguous. Use list_windows, then inspect the intended pid/window_id.')
  }

  const front = getFrontWindow(current.filter(isVisibleWindow))
  // An app-level search can land on a separate, empty popup surface.
  // Resolve its AX host once. Never redirect exact window or live requests.
  if (process.platform === 'darwin' && name && title === undefined && front === window &&
      !hasText(window['title']) && windows.length > 1 && !parameters['since'] && parameters['live'] !== true) {
    const host = await readPopoverHost(context, runtime, input, window).catch(() => undefined)
    input.signal?.throwIfAborted()
    if (isWindowId(host) && host !== window['window_id'] &&
        windows.some((item) => item['pid'] === window['pid'] && item['window_id'] === host)) {
      // A filtered tree drops sibling controls. A host read must never grant
      // permission to raise the parent over the active popup.
      return observeExactWindow(context, input, {
        pid: window['pid'], window_id: host, include_screenshot: screenshot ?? false
      })
    }
  }
  return observeExactWindow(context, input, {
    ...options,
    pid: window['pid'],
    window_id: window['window_id']
  }, typeof title === 'string' ? title : undefined, front)
}

/**
 * Only the driver's exact popup observation can identify an AX host.
 */
async function readPopoverHost(
  context: RuntimeContext,
  runtime: ManagedComputerUseRuntime, input: ToolExecutionContext, front: Record<string, unknown>
): Promise<unknown> {
  const args = await context.runtimeManager.prepareParameters(runtime, input, 'get_window_state', {
    pid: front['pid'], window_id: front['window_id'], include_screenshot: false
  })
  const observed = await callDriverAction(context, runtime.driver, 'get_window_state', args, input.signal)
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
export async function prepareWindowInput(
  context: RuntimeContext,
  runtime: ManagedComputerUseRuntime, input: ToolExecutionContext, target: Record<string, unknown>, popoverInput = false
): Promise<Record<string, unknown>[] | undefined> {
  if (process.platform !== 'darwin' || !isWindowId(target['window_id'])) {
    return
  }
  const interaction = context.state.getInteractionWindow(input)
  if (!interaction || interaction.pid !== target['pid']) {
    return
  }

  const windows = (await readWindowInventory(context, runtime, input, { on_screen_only: true })).filter(isVisibleWindow)
  const front = getFrontWindow(windows)
  const passive = interaction.passive
  delete interaction.passive
  const matches = (window: Record<string, unknown>): boolean =>
    window['pid'] === target['pid'] && window['window_id'] === target['window_id']
  if (front && matches(front)) {
    return windows
  }
  // A macOS popover can own the foreground while its controls belong to
  // the parent AX window. Confirm the live host without raising the parent.
  if (popoverInput && front && front['pid'] === target['pid'] && isWindowId(front['window_id']) && windows.some(matches)) {
    if (await readPopoverHost(context, runtime, input, front) === target['window_id']) {
      const current = (await readWindowInventory(context, runtime, input, { on_screen_only: true })).filter(isVisibleWindow)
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
      await readPopoverHost(context, runtime, input, front) === target['window_id']) {
    throw new ForegroundChangedError('The popover is still in front of its parent. No input was sent.')
  }
  const activation = await context.executeAction(input, 'bring_to_front', {
    pid: target['pid'], window_id: target['window_id'], [COMPUTER_USE_CAPTURE_AFTER_PARAMETER]: false
  })
  if (!activation.success) {
    throw new Error(activation.message)
  }
  const current = (await readWindowInventory(context, runtime, input, { on_screen_only: true })).filter(isVisibleWindow)
  const raised = getFrontWindow(current)
  if (!raised || !matches(raised)) {
    throw new Error('The exact window did not come forward. No input was sent.')
  }
  return current
}

/**
 * Retain passive SDK reads for diffs, accessibility and compositor captures.
 */
function wantsLive(input: ToolExecutionContext): input is ToolExecutionContext & {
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
async function canObserveLive(context: RuntimeContext, input: ToolExecutionContext): Promise<boolean> {
  const runtime = await context.runtimeManager.get(input)

  return runtime.recordingSessionId === undefined &&
    (!isCuaWaylandSession(process.platform, process.env) ||
      runtime.driver.desktopSetup === CuaDesktopSetupState.GnomeLive)
}

/**
 * Binds the observation to the window resolved by this call.
 */
export async function observeExactWindow(
  context: RuntimeContext,
  input: ToolExecutionContext,
  parameters: Record<string, unknown>,
  expectedTitle?: string,
  front?: Record<string, unknown>
): Promise<ToolRuntimeResult> {
  const requestedPid = parameters['pid']
  const requestedWindow = parameters['window_id']
  // A screenshot refresh must not silently drop native custom actions.
  // Explicit live requests still opt into the live driver's smaller action set.
  const nativeActions = context.state.observedControls?.customActions &&
    context.state.observedControls.window === getVisualTransformKey(input, parameters)
  if (wantsLive(input) && (!nativeActions || input.parameters['live'] === true) &&
      isWindowId(requestedPid) && isWindowId(requestedWindow) &&
      front?.['pid'] === requestedPid && front['window_id'] === requestedWindow &&
      await canObserveLive(context, input)) {
    try {
      // Load MCP only for an eligible foreground window on the executing device.
      const { CuaLive } = await import('../cua/cua-live')
      const binary = await input.getDriverPath('live')
      await checkSequenceWindow(context, input, parameters, expectedTitle, false)
      context.state.forgetVisualState(input, parameters)
      context.state.live = new CuaLive(
        binary, input.profileName, input.conversationSessionId,
        requestedPid, requestedWindow, context.artifactStore
      )
      return await context.state.live.observe(input)
    } catch {
      // Only the passive read can fall back. Never retry a dispatched edit.
      await context.state.closeLive()
      input.signal?.throwIfAborted()
      input.onProgress?.({
        source: 'log', message: 'I could not start live observation. I will read the window directly.'
      })
    }
  }
  const observation = await context.executeAction({ ...input, parameters }, 'get_window_state', parameters, {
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
    context.state.forgetVisualState(input, parameters)
    return failure('The observation did not identify the exact requested window. Refresh the window list.')
  }

  if (process.platform === 'darwin' && isWindowId(pid) && isWindowId(windowId)) {
    const passive = front && isWindowId(front['pid']) && isWindowId(front['window_id']) &&
      (front['pid'] !== pid || front['window_id'] !== windowId)
      ? {
          windowId,
          front: getVisualTransformKey(input, front),
          hasPopover: !!context.state.revisions.get(getVisualTransformKey(input, parameters))?.popoverTokens
        } : undefined
    context.state.rememberInteractionWindow(input, { pid, passive })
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
 * Wait for navigation on the original front window. Never follow a new sheet or another app.
 */
export async function checkSequenceWindow(
  context: RuntimeContext,
  input: ToolExecutionContext,
  target: Record<string, unknown>,
  title?: string,
  wait = true
): Promise<Record<string, unknown>> {
  const runtime = await context.runtimeManager.get(input)
  const deadline = performance.now() + COMPUTER_USE_OBSERVATION_SETTLE_MAX_MS
  do {
    input.signal?.throwIfAborted()
    const windows = await readWindowInventory(context, runtime, input, { on_screen_only: true })
    const front = getFrontWindow(windows.filter(isVisibleWindow))
    if (!front || front['pid'] !== target['pid'] || front['window_id'] !== target['window_id'] ||
        (title !== undefined && front['focused'] === false)) {
      throw new Error('The target window lost foreground or became ambiguous. Inspect it before continuing.')
    }
    if (title === undefined || front['title'] === title) {
      return front
    }
    if (!wait) {
      break
    }
    await delay(COMPUTER_USE_DIALOG_POLL_INTERVAL_MS, undefined, { signal: input.signal })
  } while (performance.now() < deadline)
  throw new Error('The expected title was not verified on the original window. Inspect before continuing.')
}
