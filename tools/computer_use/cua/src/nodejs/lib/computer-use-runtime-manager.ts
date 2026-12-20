import { type CuaExecutionContext as ToolExecutionContext,
  type ComputerUseActivityOverlayResolver,
  type ComputerUseDriver,
  type ComputerUseDriverFactory,
  type ManagedComputerUseRuntime
} from './types'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { LogHelper } from '@/helpers/log-helper'

import { ComputerUseArtifactStore } from './computer-use-artifact-store'
import { startCuaSession } from './cua/cua-cursor-theme'
import {
  COMPUTER_USE_CAPTURE_ACTIONS,
  CUA_FOREGROUND_DELIVERY_MODE,
  CUA_POST_ACTION_WAIT_PARAMETER,
  CUA_SKIP_POST_ACTION_WAIT
} from './constants'
import { asRecord, hasCuaError, hasText } from './utils'

const CURSOR_MIN_VISIBLE_MS = 600
// Cua colors motion effects from the numeric session suffix. Its ninth
// palette entry is blue, independent of the conversation's identity.
const CUA_BLUE_PALETTE_SLOT = 9
const CUA_EXECUTABLE_TOKEN_PATTERN = /^[^"\s]+$/u

function hasPointerTarget(action: string, parameters: Record<string, unknown>): boolean {
  if (action === 'run_steps') {
    const steps = parameters['steps']
    return Array.isArray(steps) && steps.some((step) => asRecord(step)?.['tool'] === 'click')
  }
  return COMPUTER_USE_CAPTURE_ACTIONS.has(action) &&
    (action === 'drag' || hasText(parameters['element_token']) ||
      (Number.isFinite(parameters['x']) && Number.isFinite(parameters['y'])))
}

/**
 * Owns persistent driver instances and host-managed runtime parameters.
 */
export class ComputerUseRuntimeManager {
  private readonly runtimes = new Map<
    string,
    Promise<ManagedComputerUseRuntime>
  >()

  public constructor(
    private readonly driverFactory: ComputerUseDriverFactory,
    private readonly activityOverlayResolver: ComputerUseActivityOverlayResolver,
    private readonly artifactStore: ComputerUseArtifactStore
  ) {}

  public async get(
    input: ToolExecutionContext
  ): Promise<ManagedComputerUseRuntime> {
    const { profileName } = input
    const existingRuntime = this.runtimes.get(profileName)
    if (existingRuntime) return existingRuntime

    // Keep native loading lazy so Leon starts on unsupported hosts.
    const runtimePromise = this.driverFactory(input).then(async (driver) => {
      if (!driver.isAvailable()) {
        await driver.shutdown()
        driver.uniffiDestroy()
        throw new Error('Computer use is not available on this computer.')
      }

      return {
        driver,
        initializedSessions: new Set<string>(),
        activityOverlaySessions: new Map<string, boolean>(),
        ...(await this.getActionCapabilities(driver))
      }
    })
    this.runtimes.set(profileName, runtimePromise)

    try {
      return await runtimePromise
    } catch (error) {
      this.runtimes.delete(profileName)
      throw error
    }
  }

  public async dispose(): Promise<void> {
    const runtimes = await Promise.allSettled(this.runtimes.values())
    this.runtimes.clear()

    await Promise.all(
      runtimes.map(async (result) => {
        if (result.status !== 'fulfilled') {
          return
        }
        try {
          await this.hideActivityOverlays(result.value)
          await result.value.driver.shutdown()
        } finally {
          result.value.driver.uniffiDestroy()
        }
      })
    )
  }

  /**
   * Hides activity after a serialized call without ending reusable Cua sessions.
   */
  public async finishExecution(input: ToolExecutionContext): Promise<void> {
    const pending = this.runtimes.get(input.profileName)
    if (!pending) return
    const runtime = await pending.catch(() => null)
    if (!runtime) {
      return
    }

    await this.waitForOverlay(runtime, input)
    await this.hideActivityOverlays(runtime)
  }

  private async waitForOverlay(runtime: ManagedComputerUseRuntime, input: ToolExecutionContext): Promise<void> {
    const remaining = (runtime.overlayVisibleUntil ?? 0) - performance.now()
    delete runtime.overlayVisibleUntil
    if (remaining > 0 && !input.signal?.aborted) {
      await delay(remaining, undefined, { signal: input.signal }).catch(() => undefined)
    }
  }

  private async hideActivityOverlays(runtime: ManagedComputerUseRuntime): Promise<void> {
    // Native input can reveal its cursor even when the owner setting is off.
    // Hide every touched session instead of trusting cached visibility.
    for (const session of runtime.activityOverlaySessions.keys()) {
      if (!runtime.driver.setAgentCursorEnabled) continue
      try {
        const result = await runtime.driver.setAgentCursorEnabled({ session, enabled: false })
        if (hasCuaError(result)) throw new Error(result.text || result.errorCode)
        runtime.activityOverlaySessions.delete(session)
      } catch (error) {
        // Cleanup must not turn delivered input into a retryable action failure.
        // Retain the session so shutdown or the next call retries cleanup.
        LogHelper.warning(`Computer-use overlay cleanup failed: ${String(error)}`)
      }
    }
  }

  /**
   * Reapplies owner visibility after Cua revives an expired session.
   */
  public async restoreActivityOverlay(
    driver: ComputerUseDriver,
    input: ToolExecutionContext,
    session: string
  ): Promise<void> {
    // A Desktop-rendered action must keep the native overlay hidden even
    // if the session expired between preflight and input.
    const runtime = await this.get(input)
    await this.setActivityOverlay(
      driver,
      input,
      session,
      runtime.activityOverlaySessions.get(session) ?? false
    )
  }

  public async prepareParameters(
    runtime: ManagedComputerUseRuntime,
    input: ToolExecutionContext,
    action: string,
    parameters: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    let managedParameters = { ...parameters }
    if (action === 'launch_app' && process.platform === 'darwin' &&
        hasText(managedParameters['launch_path'])) {
      // macOS accepts observed .app paths through name, not launch_path.
      managedParameters['name'] = managedParameters['launch_path']
      delete managedParameters['launch_path']
    }
    const launchPath = managedParameters['launch_path']
    if (action === 'launch_app' && process.platform === 'linux' &&
        typeof launchPath === 'string' && launchPath.startsWith('"') && launchPath.endsWith('"')) {
      const executable = launchPath.slice(1, -1)
      // The Linux driver splits Exec text on whitespace. Round-trip a
      // standalone quoted path when the executable fits in one token.
      if (path.isAbsolute(executable) && CUA_EXECUTABLE_TOKEN_PATTERN.test(executable) &&
          (await fs.promises.stat(executable).catch(() => null))?.isFile()) {
        managedParameters['launch_path'] = executable
      }
    }
    if (action === 'verify_state' && Array.isArray(managedParameters['expect'])) {
      // Preserve the predicate's meaning when the model flattens its selector.
      // Conflicting selectors must never be silently overwritten.
      managedParameters['expect'] = managedParameters['expect'].map((value: unknown) => {
        const predicate = asRecord(value)
        const element = asRecord(predicate?.['element'])
        if (!element) return value
        const normalized = { ...element }
        const selector = { ...asRecord(element['selector']) }
        for (const key of ['role', 'label_contains']) {
          if (element[key] === undefined) continue
          if (selector[key] !== undefined && selector[key] !== element[key]) {
            throw new Error(`Conflicting verify_state selector ${key}.`)
          }
          selector[key] = element[key]
          delete normalized[key]
        }
        return { ...predicate, element: { ...normalized, selector } }
      })
    }
    const hasElement = typeof managedParameters['element_token'] === 'string' &&
      managedParameters['element_token'].length > 0
    if (action === 'click' && managedParameters['action'] !== undefined &&
        !runtime.supportsExplicitClickAction) {
      // Drivers without an action selector can only perform their default press.
      if (managedParameters['action'] !== 'press') {
        throw new Error('This driver does not support the requested accessibility click action. No input was sent.')
      }
      delete managedParameters['action']
    }
    if (['click', 'type_text', 'press_key', 'hotkey', 'scroll'].includes(action)) {
      const hasPixels = managedParameters['x'] != null || managedParameters['y'] != null
      if (hasElement && hasPixels) {
        throw new Error('Choose one target: a current element token or screenshot pixels.')
      }
    }
    const target = asRecord(managedParameters['target'])
    if (['type_text', 'press_key', 'hotkey'].includes(action)) {
      const pid = target?.['pid'] ?? managedParameters['pid']
      const windowId = target?.['window_id'] ?? managedParameters['window_id']
      const validPid = Number.isInteger(pid) && Number(pid) > 0
      const validWindow = Number.isInteger(windowId) && Number(windowId) > 0
      const validTarget = target
        ? (target['kind'] === 'window' && validPid && validWindow) ||
          (target['kind'] === 'desktop' && typeof target['display_id'] === 'string' && Boolean(target['display_id']))
        : managedParameters['scope'] === 'desktop' ||
          ((validPid || validWindow) && (pid === undefined || validPid) && (windowId === undefined || validWindow))
      if (!validTarget) {
        throw new Error('Keyboard input requires an explicit target from the latest observation. Supply target={kind:"window",pid,window_id}; do not rely on global focus or pid 0.')
      }
    }
    if (hasElement) {
      const pid = target?.['pid'] ?? managedParameters['pid']
      const windowId = target?.['window_id'] ?? managedParameters['window_id']
      // A snapshot token is not a process target. Require the observed window
      // explicitly rather than guessing from whichever application is active.
      if (!Number.isInteger(pid) || Number(pid) <= 0 ||
          !Number.isInteger(windowId) || Number(windowId) <= 0) {
        throw new Error('Element input requires pid and window_id from the same fresh get_window_state observation. Supply those fields (or an exact window target) with the current element token.')
      }
    }
    if (target?.['kind'] === 'window') {
      // Cua accepts either target or legacy window fields, never both.
      // Models sometimes repeat the same target in both representations.
      for (const key of ['pid', 'window_id']) {
        const legacyValue = managedParameters[key]
        if (legacyValue != null && legacyValue !== target[key]) {
          throw new Error(
            `Conflicting computer-use ${key}; select one exact window.`
          )
        }
        delete managedParameters[key]
      }
      if (managedParameters['scope'] === 'desktop') {
        throw new Error('A window target cannot use desktop coordinates.')
      }
      delete managedParameters['scope']
      managedParameters['target'] = {
        kind: 'window',
        pid: target['pid'],
        window_id: target['window_id']
      }
    }
    if (target?.['kind'] === 'desktop') {
      // Accept duplicate representations only when they identify the same
      // desktop; never silently reinterpret window coordinates as global input.
      if ((managedParameters['scope'] != null && managedParameters['scope'] !== 'desktop') ||
          ['pid', 'window_id'].some((key) =>
            managedParameters[key] != null || target[key] != null) || hasElement) {
        throw new Error('A desktop target cannot include window scope, identifiers, or element selectors.')
      }
      if (managedParameters['display_id'] != null &&
          managedParameters['display_id'] !== target['display_id']) {
        throw new Error('Conflicting computer-use display_id; select one exact desktop.')
      }
      delete managedParameters['scope']
      delete managedParameters['display_id']
    }
    if (managedParameters['element_token'] === '') {
      delete managedParameters['element_token']
    }
    if (action === 'set_value' && target?.['kind'] === 'window') {
      // The native setter accepts legacy window fields rather than target.
      managedParameters['pid'] = target['pid']
      managedParameters['window_id'] = target['window_id']
      delete managedParameters['target']
    }
    if (action === 'clipboard_write' && typeof managedParameters['text'] === 'string') {
      for (const key of ['file_path', 'image_path']) {
        if (managedParameters[key] === '') delete managedParameters[key]
      }
    }
    if (action === 'list_windows' && managedParameters['pid'] === 0) {
      delete managedParameters['pid']
    }
    // Delivery is host-owned, even for calls retained from older profiles.
    if (runtime.foregroundCapableActions.has(action)) {
      managedParameters['delivery_mode'] = CUA_FOREGROUND_DELIVERY_MODE
    } else {
      delete managedParameters['delivery_mode']
    }

    if (action === 'start_recording') {
      const recordingDirectory = path.join(
        this.artifactStore.getArtifactDirectory(input),
        'recordings',
        `${Date.now()}-${randomUUID()}`
      )
      await fs.promises.mkdir(recordingDirectory, { recursive: true })
      managedParameters = {
        ...managedParameters,
        output_dir: recordingDirectory
      }
    }

    if (!runtime.sessionAwareActions.has(action)) {
      return managedParameters
    }

    const session = await this.ensureSession(runtime, input)
    if (!COMPUTER_USE_CAPTURE_ACTIONS.has(action)) {
      await this.configureActivityOverlay(runtime, input, session, action, managedParameters)
    }

    return { ...managedParameters, session }
  }

  /**
   * Prepare the conversation's driver session without activating any window
   * or changing the activity overlay before the target is known.
   */
  public async ensureSession(
    runtime: ManagedComputerUseRuntime,
    input: ToolExecutionContext
  ): Promise<string> {
    input.signal?.throwIfAborted()
    // One stable hidden label resumes Cua state throughout the conversation.
    const sessionSource =
      input.conversationSessionId || `${input.profileName}:unscoped`
    const conversationKey = createHash('sha256')
      .update(sessionSource)
      .digest('base64url')
      .slice(0, 10)
    const session = `leon-${conversationKey}-${CUA_BLUE_PALETTE_SLOT}`
    if (!runtime.initializedSessions.has(session)) {
      const sessionResult = await startCuaSession(runtime.driver, session)
      if (hasCuaError(sessionResult)) {
        throw new Error(
          sessionResult.text ||
            sessionResult.errorCode ||
            'Unable to start the computer-use session.'
        )
      }
      runtime.initializedSessions.add(session)
    }

    return session
  }

  /** Reveal the cursor only for input that passed the window checks. */
  public async configureActivityOverlay(
    runtime: ManagedComputerUseRuntime,
    input: ToolExecutionContext,
    session: string,
    action: string,
    parameters: Record<string, unknown>,
    desktop = false,
    desktopScale?: number
  ): Promise<void> {
    const visible = runtime.activityOverlaySessions.get(session)
    if (!runtime.driver.setAgentCursorEnabled) {
      return
    }

    // Cua otherwise places a keyboard-only action at the last mouse point,
    // even if that point belonged to another application.
    const enabled = !desktop && hasPointerTarget(action, parameters) && this.activityOverlayResolver(input)
    if (visible && !enabled) {
      // A keyboard step or an observation can follow a pointer step in the
      // same batch. Let the last glide finish before hiding its surface.
      await this.waitForOverlay(runtime, input)
    }
    if (visible !== enabled) {
      runtime.activityOverlaySessions.set(session, enabled)
      const applied = await this.setActivityOverlay(runtime.driver, input, session, enabled)
      if (!applied) {
        runtime.activityOverlaySessions.set(session, false)
        return
      }
    }
    if (enabled && input.getDriverPath) {
      const { x, y } = parameters
      const target = asRecord(parameters['target'])
      if (runtime.driver.moveAgentPointer && !runtime.recordingSessionId &&
          (parameters['scope'] === 'desktop' || (target?.['kind'] === 'desktop' && target['display_id'] === 'primary')) &&
          (action === 'move_cursor' || action === 'scroll') && desktopScale &&
          typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y)) {
        // The public action uses screenshot pixels, the overlay uses screen points.
        await runtime.driver.moveAgentPointer(session, x / desktopScale, y / desktopScale)
          .catch(() => undefined)
        input.signal?.throwIfAborted()
      }
      runtime.overlayVisibleUntil = performance.now() + CURSOR_MIN_VISIBLE_MS
    }
  }

  private async setActivityOverlay(
    driver: ComputerUseDriver,
    input: ToolExecutionContext,
    session: string,
    enabled: boolean
  ): Promise<boolean> {
    if (!driver.setAgentCursorEnabled) {
      return false
    }

    const result = await driver.setAgentCursorEnabled({ session, enabled })
    if (hasCuaError(result)) {
      input.onProgress?.({
        source: 'log',
        message: 'The computer-use activity overlay is unavailable on this host.'
      })
      return false
    }
    return true
  }

  private async getActionCapabilities(
    driver: ComputerUseDriver
  ): Promise<
    Pick<
      ManagedComputerUseRuntime,
      'sessionAwareActions' | 'foregroundCapableActions' | 'zoomCapableActions' |
      'supportsExplicitClickAction' | 'actionsWithOptionalWait' | 'revisionActions' | 'supportsCaptureId' | 'supportsWindowActivation'
    >
  > {
    const catalog = asRecord(JSON.parse(await driver.listToolsJson()))
    const tools = Array.isArray(catalog?.['tools']) ? catalog['tools'] : []
    const sessionAwareActions = new Set<string>()
    const foregroundCapableActions = new Set<string>()
    const zoomCapableActions = new Set<string>()
    const revisionActions = new Set<string>()
    let listsWindows = false
    let activatesWindow = false
    let supportsCaptureId = false
    let supportsExplicitClickAction = false
    const actionsWithOptionalWait = new Set<string>()

    for (const tool of tools) {
      const toolRecord = asRecord(tool)
      const inputSchema = asRecord(toolRecord?.['inputSchema'])
      const properties = asRecord(inputSchema?.['properties'])
      const name = toolRecord?.['name']
      if (typeof name !== 'string') {
        continue
      }
      if (name === 'list_windows') listsWindows = true
      if (name === 'bring_to_front') activatesWindow = Boolean(properties?.['window_id'])
      if (properties?.['session']) {
        sessionAwareActions.add(name)
      }
      if (properties?.['delivery_mode']) {
        foregroundCapableActions.add(name)
      }
      if (properties?.['from_zoom']) {
        zoomCapableActions.add(name)
      }
      if (properties?.['ui_tree_revision']) revisionActions.add(name)
      if (name === 'click') {
        supportsCaptureId = Boolean(properties?.['capture_id'])
        supportsExplicitClickAction = Boolean(properties?.['action'])
      }
      const waitModes = asRecord(properties?.[CUA_POST_ACTION_WAIT_PARAMETER])?.['enum']
      if (Array.isArray(waitModes) && waitModes.includes(CUA_SKIP_POST_ACTION_WAIT)) {
        actionsWithOptionalWait.add(name)
      }
    }

    return {
      sessionAwareActions, foregroundCapableActions, zoomCapableActions,
      supportsWindowActivation: listsWindows && activatesWindow,
      supportsExplicitClickAction, actionsWithOptionalWait, revisionActions, supportsCaptureId
    }
  }
}
