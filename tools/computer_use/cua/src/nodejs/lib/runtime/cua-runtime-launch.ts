import { setTimeout as delay } from 'node:timers/promises'

import type { ToolRuntimeResult } from '@sdk/tool-runtime-types'

import type { CuaExecutionContext as ToolExecutionContext, ManagedComputerUseRuntime } from '../types'
import { openLinuxFolder } from '../cua/linux/gnome/folder'
import {
  COMPUTER_USE_BUTTONS_NAME,
  COMPUTER_USE_FOCUSED_SEQUENCE_NAME,
  expandKeyboardStep
} from '../action-contract'
import { matchRegisteredApplications } from '../computer-use-application-launcher'
import {
  COMPUTER_USE_CAPTURE_AFTER_PARAMETER,
  COMPUTER_USE_OPEN_APP_POLL_INTERVAL_MS,
  COMPUTER_USE_OPEN_APP_WAIT_MS,
  CUA_GNOME_CAPTURE_UNAVAILABLE,
  CUA_SURFACE_IDENTITY_UNPROVEN
} from '../constants'
import { getVisualTransformKey } from '../computer-use-coordinate-mapper'
import { linuxAppSuggestions } from '../cua/linux/application-launcher'
import { assertOpenableBundle } from '../cua/macos/applications'
import { CuaDesktopSetupState } from '../cua/cua-desktop-setup'
import {
  asRecord,
  getApplicationIdentity,
  getFrontWindow,
  isVisibleWindow,
  hasCuaError,
  hasText,
  hasWindowTree,
  isWindowId,
  parseJsonRecord
} from '../utils'
import type { RuntimeContext } from './cua-runtime-context'
import { failure } from './cua-runtime-recovery'
import { readApplicationInventory, readWindowInventory, applyObservationDefaults, callAction } from './cua-runtime-driver'
import { gnomeFileChooser, observeExactWindow } from './cua-runtime-windows'

const TABLE_POLL_INTERVAL_MS = 500
const MACOS_INITIAL_WINDOW_CHECKS = 3
const MACOS_INITIAL_WINDOW_INTERVAL_MS = 25
const LAUNCH_HANDOFF_TIMEOUT = 'launch_handoff_timeout'

/**
 * Opens a registered app once and resolves its live window independently of the launch PID.
 */
export async function openApplication(
  context: RuntimeContext,
  input: ToolExecutionContext,
  parameters: Record<string, unknown>
): Promise<ToolRuntimeResult> {
  if (parameters['folder_path'] !== undefined) {
    if (Object.keys(parameters).some((key) => key !== 'folder_path')) {
      return failure('Use folder_path alone to open a folder in the Linux file manager.')
    }
    return openLinuxFolder(parameters['folder_path'], input.signal)
  }

  const appName = parameters['app_name']
  const requestedBundle = parameters['bundle_id']
  const selector = hasText(requestedBundle) ? 'bundle_id' : 'name'
  const requested = hasText(requestedBundle) ? requestedBundle : appName
  if (!hasText(requested) || (hasText(appName) && hasText(requestedBundle))) {
    return failure('Supply one exact app_name or bundle_id to open.')
  }

  const runtime = await context.runtimeManager.get(input)
  const mac = process.platform === 'darwin'
  const windowOnly = runtime.driver.desktopSetup === CuaDesktopSetupState.GnomeWindows
  // Read both inventories inside the authorized call. Drain both before
  // releasing the serial driver, including on cancellation or failure.
  const [inventory, views] = await Promise.allSettled([
    readApplicationInventory(context, runtime, input),
    mac || windowOnly ? readWindowInventory(context, runtime, input, { on_screen_only: !windowOnly }) : []
  ])
  input.signal?.throwIfAborted()
  if (inventory.status === 'rejected') {
    throw inventory.reason
  }
  if (views.status === 'rejected') {
    throw views.reason
  }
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
      return failure('No registered application matched. No launch was sent. Use list_apps to find the exact application name.' +
        linuxAppSuggestions(applications, requested))
    }
    return failure('No registered application matched. Use list_apps to find the exact application name.')
  }

  // Linux lists a desktop entry once per process. Its helpers can run
  // without windows, so keep their PIDs until we can check window ownership.
  const registration = linux && hasText(bundleId) ? getApplicationIdentity(application) : null
  if (matches.length > 1 &&
      (!registration || matches.some((app) => getApplicationIdentity(app) !== registration))) {
    if (linux) {
      return failure('More than one application matched. Choose an exact bundle_id.' +
        linuxAppSuggestions(matches))
    }
    return failure('More than one application matched. Use list_apps to find a unique registered identity.')
  }

  const launchPath = application['launch_path']
  const registeredIdentity = hasText(bundleId) ? { bundle_id: bundleId } : { name }

  const destination = parameters['menu_destination']
  const newDocument = parameters['new_document'] === true
  const shortcut = parameters['shortcut']
  const macAction = destination != null || newDocument
  const launchAction = macAction || shortcut != null
  if (macAction && (!mac || shortcut != null || (destination != null && (!hasText(destination) || newDocument)))) {
    return failure('Use a folder destination or new document alone on macOS.')
  }
  if (launchAction && (parameters[COMPUTER_USE_CAPTURE_AFTER_PARAMETER] === false || parameters['wait_for_rows'] === true)) {
    return failure('Launch actions require capture and cannot wait for rows.')
  }
  if (shortcut != null && expandKeyboardStep({ keys: shortcut })?.['action'] !== 'hotkey') {
    return failure('Supply one shortcut as an array of modifiers and a key.')
  }

  input.signal?.throwIfAborted()
  const pid = application['pid']
  if (mac) {
    if (hasText(bundleId)) {
      assertOpenableBundle(bundleId)
    }
    // A unique name alone does not make a duplicated launch ID safe.
    if (applications.some((app) => app !== application && (
      (hasText(bundleId) && app['bundle_id'] === bundleId) || (isWindowId(pid) && app['pid'] === pid)
    )) || (isWindowId(pid) && application['running'] === false)) {
      return failure('Application identity is ambiguous. Inspect list_apps and list_windows before continuing.')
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
    return failure('The app has no unique front window. Inspect list_windows and select the intended window.')
  }
  const previousFront = getFrontWindow(visible)
  const active = existing && application['active'] === true && previousFront === existing
  let handoffFailure: string | undefined
  if (windowOnly && existing) {
    // A modal panel can block activation of its owner. Inspect the
    // existing request without replaying a launch shortcut in the panel.
    if (ownedWindows.length === 1 && previousFront && previousFront !== existing) {
      const chooser = await gnomeFileChooser(context, input, existing, visible)
      if (chooser) {
        if (parameters[COMPUTER_USE_CAPTURE_AFTER_PARAMETER] === false) {
          return failure('A file chooser is already open for this application. Inspect its window before continuing.')
        }
        const panel = await observeExactWindow(context, input, chooser)
        if (panel.success) {
          panel.message = 'A file chooser is already open for this application. No shortcut was sent.'
        }
        return panel
      }
    }
    const raised = await context.executeAction(input, 'bring_to_front', {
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
        const current = await readWindowInventory(context, runtime, input, { on_screen_only: true })
        const front = getFrontWindow(current.filter(isVisibleWindow))
        if (front?.['pid'] === pid && front?.['window_id'] === existing['window_id']) {
          break
        }
        if (!front || !previousFront || front['pid'] !== previousFront['pid'] ||
            front['window_id'] !== previousFront['window_id'] || attempt >= MACOS_INITIAL_WINDOW_CHECKS) {
          return failure('The requested window did not come forward. Inspect list_windows before continuing.')
        }
        await delay(MACOS_INITIAL_WINDOW_INTERVAL_MS, undefined, { signal: input.signal })
      }
    }
  } else if (!active) {
    const action = 'launch_app'
    // Linux desktop IDs identify inventory entries, but the launcher ignores them.
    const linuxIdentity = hasText(launchPath) ? { launch_path: launchPath } : { name }
    const args = await context.runtimeManager.prepareParameters(
      runtime,
      input,
      action,
      linux ? linuxIdentity : registeredIdentity
    )
    const result = await callAction(context, runtime.driver, input, action, args)

    if (hasCuaError(result)) {
      const message = result.text || 'The application open request failed.'
      const error = parseJsonRecord(result.structuredJson) ?? parseJsonRecord(result.rawJson)
      const code = error?.['code'] ?? result.errorCode
      if (!windowOnly || !registration || code !== LAUNCH_HANDOFF_TIMEOUT) {
        return failure(message)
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
      const windows = existing ? [existing] : await readWindowInventory(context, runtime, input, {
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
        if (waitForRows) {
          await waitForWindowRows(context, runtime, input, target, deadline)
        }
        const observation = await observeExactWindow(context, input, {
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
        if (existing && !observation.success) {
          return observation
        }
        if (observation.success && (observation.modelFiles?.length ||
            hasWindowTree(asRecord(observation.output['result']), target))) {
          if (launchAction) {
            const state = asRecord(observation.output['result'])
            if (state && hasWindowTree(state, target) && !state['truncated'] && isWindowId(target.pid)) {
              const result = await tryLaunchAction(context, runtime, input, { ...target, pid: target.pid },
                state, hasText(destination) ? destination : undefined, shortcut)
              if (result) {
                return result
              }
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

    if (existing) {
      break
    }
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
    const currentApplications = await readApplicationInventory(context, runtime, input).catch(() => null)
    if (!currentApplications) {
      break
    }
    running = currentApplications.filter((app) =>
      registration ? getApplicationIdentity(app) === registration : app[identity] === application[identity]
    )
  } while (performance.now() < deadline)

  input.signal?.throwIfAborted()
  if (handoffFailure) {
    return failure(handoffFailure)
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

/**
 * Resolve one optional launch action against the observed window, then reuse normal input checks.
 */
async function tryLaunchAction(
  context: RuntimeContext,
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
    if (!Array.isArray(paths) || !paths.length) {
      return null
    }
    // A translation is only a lookup key. Never invent a menu path or
    // fall back to a different command if the exact match was ambiguous.
    const find = (title: string): string[][] => paths.filter((path) =>
      Array.isArray(path) && path.length === 2 && path[1] === title)
    let title = destination
    let matches = find(title)
    if (!matches.length) {
      const localized = await runtime.driver.localizeFolderTitle?.(title, input.signal).catch(() => null)
      if (!localized) {
        return null
      }
      title = localized
      matches = find(title)
    }
    if (matches.length !== 1 || state['window_title'] === title) {
      return null
    }
    action = 'invoke_menu'
    args = { ...target, path: matches[0], wait_for_title: title }
  } else {
    const button = await runtime.driver.readNewDocumentButton?.(target.pid, input.signal).catch(() => null)
    if (!button) {
      return null
    }
    action = COMPUTER_USE_BUTTONS_NAME
    args = { ...target, buttons: [button] }
  }

  // Never redirect input to a different window that took focus during launch.
  const windows = await readWindowInventory(context, runtime, input, { on_screen_only: true }).catch(() => [])
  const front = getFrontWindow(windows.filter(isVisibleWindow))
  if (front?.['pid'] !== target.pid || front['window_id'] !== target.window_id) {
    return null
  }
  if (shortcut != null && (front['focused'] === false || front['role'] === 'AXSheet' ||
      front['subrole'] === 'AXDialog' || context.state.sheet?.window === getVisualTransformKey(input, target))) {
    return null
  }
  return context.executeAction({ ...input, parameters: args }, action, args)
}

/**
 * Wait for native rows, then let a fresh frame show the actual sort and values.
 */
async function waitForWindowRows(
  context: RuntimeContext,
  runtime: ManagedComputerUseRuntime,
  input: ToolExecutionContext,
  target: Record<string, unknown>,
  deadline: number
): Promise<void> {
  const remaining = Math.ceil(deadline - performance.now())
  if (remaining <= 0) {
    return
  }
  // If macOS cannot identify a single table window, fall back to exact
  // window captures within the same deadline.
  if (runtime.driver.waitForTableRows && isWindowId(target['pid'])) {
    const ready = await runtime.driver.waitForTableRows(target['pid'], remaining, input.signal).catch(() => false)
    input.signal?.throwIfAborted()
    if (ready || performance.now() >= deadline) {
      return
    }
  }
  const args = await context.runtimeManager.prepareParameters(runtime, input, 'get_window_state', {
    ...applyObservationDefaults('get_window_state', target),
    include_screenshot: false, tree_format: 'elements'
  })
  while (performance.now() < deadline) {
    const result = await callAction(context, runtime.driver, input, 'get_window_state', args)
    context.state.forgetVisualState(input, target)
    const state = parseJsonRecord(result.structuredJson) || parseJsonRecord(result.rawJson)
    if (hasCuaError(result) || !state || state['pid'] !== target['pid'] ||
        state['window_id'] !== target['window_id'] || !Array.isArray(state['elements']) ||
        state['elements'].some((item) => asRecord(item)?.['role'] === 'AXRow')) {
      return
    }
    await delay(TABLE_POLL_INTERVAL_MS, undefined, { signal: input.signal })
  }
}
