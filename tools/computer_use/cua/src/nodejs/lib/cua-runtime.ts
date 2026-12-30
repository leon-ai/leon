import type { ToolRuntimeResult } from '@sdk/tool-runtime-types'

import type {
  CuaExecutionContext as ToolExecutionContext,
  ComputerUseDriverFactory,
  ComputerUseActivityOverlayResolver,
  ComputerUseSetOfMarkModeResolver,
  PreferredApplicationsResolver
} from './types'
import { ComputerUseArtifactStore } from './computer-use-artifact-store'
import {
  COMPUTER_USE_DRAG_ELEMENTS_NAME,
  COMPUTER_USE_FOCUSED_SEQUENCE_NAME,
  COMPUTER_USE_OPEN_APP_NAME,
  getComputerUseWindowBatch
} from './action-contract'
import { checkControlAction } from './computer-use-action-sequence'
import { ComputerUseApplicationLauncher } from './computer-use-application-launcher'
import {
  COMPUTER_USE_ACTIONS,
  COMPUTER_USE_ACTION_SEQUENCE_NAME,
  COMPUTER_USE_COPY_ACTIONS,
  COMPUTER_USE_COPY_SETTLE_MS
} from './constants'
import { getVisualTransformKey } from './computer-use-coordinate-mapper'
import { ComputerUseResultCompactor } from './computer-use-result-compactor'
import { ComputerUseRuntimeManager } from './computer-use-runtime-manager'
import {
  resolveComputerUseActivityOverlay,
  resolveComputerUseSetOfMarkMode,
  resolvePreferredApplications
} from './computer-use-settings'
import { MacPermissions } from './cua/macos/permissions'
import { createCuaDriverAdapter } from './cua/cua-driver-adapter'
import { asRecord, isWindowId } from './utils'
import type { ActionObservationOptions, RuntimeContext } from './runtime/cua-runtime-context'
import { ObservationState } from './runtime/cua-runtime-observation-state'
import { executionFailure, failure } from './runtime/cua-runtime-recovery'
import { observeWindow } from './runtime/cua-runtime-windows'
import { executeLiveSequence } from './runtime/cua-runtime-live'
import { openApplication } from './runtime/cua-runtime-launch'
import { executeActionSequence } from './runtime/cua-runtime-sequences'
import { executeDriverAction } from './runtime/cua-runtime-action'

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
  private readonly permissions = process.platform === 'darwin' ? new MacPermissions() : undefined
  private readonly context: RuntimeContext
  private executionTail: Promise<void> = Promise.resolve()

  public constructor(
    driverFactory: ComputerUseDriverFactory = createCuaDriverAdapter,
    preferredApplicationsResolver: PreferredApplicationsResolver =
      resolvePreferredApplications,
    activityOverlayResolver: ComputerUseActivityOverlayResolver =
      resolveComputerUseActivityOverlay,
    setOfMarkModeResolver: ComputerUseSetOfMarkModeResolver =
      resolveComputerUseSetOfMarkMode
  ) {
    const artifactStore = new ComputerUseArtifactStore()
    this.context = {
      artifactStore,
      state: new ObservationState(),
      runtimeManager: new ComputerUseRuntimeManager(driverFactory, activityOverlayResolver, artifactStore),
      resultCompactor: new ComputerUseResultCompactor(preferredApplicationsResolver),
      applicationLauncher: new ComputerUseApplicationLauncher(),
      activityOverlayResolver,
      setOfMarkModeResolver,
      executeAction: this.executeAction.bind(this)
    }
  }

  /**
   * Serialize actions and clean up the overlay once the entire turn finishes.
   */
  public async execute(
    input: ToolExecutionContext
  ): Promise<ToolRuntimeResult> {
    const action = input.functionName
    if (!COMPUTER_USE_ACTIONS.has(action)) {
      return failure('The requested computer-use action is not supported.')
    }

    // Desktop actions share one cursor and focus, so profile-scoped driver
    // state must still execute serially on a shared physical computer.
    const execution = this.executionTail.then(async () => {
      try {
        await this.permissions?.ensure(input)
        const target = asRecord(input.parameters['target'])
        // Dropping live_view must not turn a guarded edit into native input.
        if (target && (target['live_view'] !== undefined ||
            (action === COMPUTER_USE_FOCUSED_SEQUENCE_NAME && this.context.state.live?.matches(input, target)))) {
          return await executeLiveSequence(this.context, input, target)
        }
        // Native operations can invalidate the watched surface, even when
        // the PID and window ID survive. Never reuse a view across routes.
        await this.context.state.closeLive()
        // Direct window reads and observe must establish the same passive
        // target. Internal captures must never authorize a later activation.
        const directWindow = process.platform === 'darwin' && action === 'get_window_state' && !input.signal?.aborted &&
          isWindowId(input.parameters['pid']) && isWindowId(input.parameters['window_id']) &&
          (await this.context.runtimeManager.get(input)).supportsWindowActivation
        const operation = action === COMPUTER_USE_DRAG_ELEMENTS_NAME ? 'drag' : action
        return await this.executeAction(input, directWindow ? 'observe' : operation, input.parameters)
      } catch (error) {
        await this.context.state.closeLive()
        return executionFailure(error)
      } finally {
        // Keep the cursor through a batch, then hide it even on failure or when
        // the owner stopped the agent while native input was completing.
        await this.context.runtimeManager.finishExecution(input)
      }
    })
    this.executionTail = execution.then(
      () => undefined,
      () => undefined
    )
    return execution
  }

  /**
   * Drain queued input before releasing captures, live views and drivers.
   */
  public async dispose(): Promise<void> {
    await this.executionTail
    await this.context.state.closeLive()
    this.context.state.clear()
    await this.context.runtimeManager.dispose()
  }

  private async executeAction(
    input: ToolExecutionContext,
    action: string,
    parameters: Record<string, unknown>,
    observationOptions: ActionObservationOptions = {}
  ): Promise<ToolRuntimeResult> {
    if (input.signal?.aborted) {
      return failure('Computer-use execution canceled before this action.')
    }
    if (action === 'click' && this.context.state.observedControls?.window === getVisualTransformKey(input, parameters)) {
      checkControlAction(parameters, this.context.state.observedControls)
    }
    if (action === 'observe' || action === COMPUTER_USE_OPEN_APP_NAME || action === 'bring_to_front') {
      // A new request supersedes a passive observation, even if it fails.
      const previous = this.context.state.getInteractionWindow(input)
      if (previous) {
        delete previous.passive
      }
    }
    if (action === 'observe') {
      return observeWindow(this.context, input, parameters)
    }
    if (action === COMPUTER_USE_OPEN_APP_NAME) {
      return openApplication(this.context, input, parameters)
    }
    if (action === COMPUTER_USE_ACTION_SEQUENCE_NAME) {
      return executeActionSequence(this.context, input, parameters)
    }
    const batch = getComputerUseWindowBatch(action, parameters)
    if (batch) {
      return this.executeAction(input, COMPUTER_USE_FOCUSED_SEQUENCE_NAME, batch)
    }
    if (action === COMPUTER_USE_FOCUSED_SEQUENCE_NAME) {
      return executeActionSequence(this.context, input, parameters, true)
    }
    if (action === 'copy_text') {
      return this.copyText(input, parameters)
    }
    return executeDriverAction(this.context, input, action, parameters, observationOptions)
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
      return failure('copy_text requires the source pid/window_id and an observed Copy action (click, hotkey or invoke_menu) with its usual parameters.')
    }
    const before = await this.executeAction(input, 'clipboard_read', { include_text: true })
    if (!before.success) {
      return before
    }
    const delivered = await this.executeAction(input, action, {
      ...actionParameters, capture_after: true,
      settle_ms: actionParameters['settle_ms'] ?? COMPUTER_USE_COPY_SETTLE_MS
    })
    // Preserve the input failure (for example, out-of-crop coordinates).
    // A clipboard check cannot diagnose an action that failed to execute.
    if (input.signal?.aborted || !delivered.success) {
      return delivered
    }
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
}
