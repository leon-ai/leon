import { setTimeout as delay } from 'node:timers/promises'

import type { ToolRuntimeResult } from '@sdk/tool-runtime-types'
import { LogHelper } from '@/helpers/log-helper'

import { NativePointerMode, type CuaExecutionContext as ToolExecutionContext, type CuaToolResult } from '../types'
import { clickGnomeControl } from '../cua/linux/gnome/controls'
import { COMPUTER_USE_OPEN_APP_NAME } from '../action-contract'
import {
  COMPUTER_USE_OBSERVATION_SETTLE_MAX_MS,
  COMPUTER_USE_CAPTURE_ACTIONS,
  COMPUTER_USE_CAPTURE_AFTER_PARAMETER,
  COMPUTER_USE_OPEN_APP_POLL_INTERVAL_MS,
  COMPUTER_USE_SCREEN_CAPTURE_ACTIONS,
  CUA_FOREGROUND_DELIVERY_MODE,
  CUA_SURFACE_IDENTITY_UNPROVEN
} from '../constants'
import { getVisualTransformKey } from '../computer-use-coordinate-mapper'
import { connectDesktopPointer, getPointerEvent } from '../cua-desktop-pointer'
import { asRecord, hasCuaError, hasText, hasWindowTree, isWindowId, parseJsonRecord } from '../utils'
import type { ActionObservationOptions, RuntimeContext } from './cua-runtime-context'
import { executionFailure } from './cua-runtime-recovery'
import { hasOnlyWindowChrome } from './cua-runtime-observation-output'
import { readWindowInventory, callAction } from './cua-runtime-driver'
import { windowBounds, verifyPointerBounds, checkSequenceWindow } from './cua-runtime-windows'
import { typeInFocusedSheet, setPopoverValue } from './cua-runtime-controls'
import { prepareParameters, prepareDelivery } from './cua-runtime-prepare'
import { collectActionResult } from './cua-runtime-result'

/**
 * Coordinate a single driver action, from preflight through evidence
 * collection. Keep pointer cleanup scoped to this delivery on every exit.
 */
export async function executeDriverAction(
  context: RuntimeContext,
  input: ToolExecutionContext,
  action: string,
  parameters: Record<string, unknown>,
  observationOptions: ActionObservationOptions
): Promise<ToolRuntimeResult> {
  input.onProgress?.({
    source: 'log',
    message: `Running computer-use action ${action}.`
  })

  const startedAt = performance.now()
  const timings: Record<string, number> = {}
  let pointer: Awaited<ReturnType<typeof connectDesktopPointer>>
  try {
    const args = await prepareParameters(context, input, action, parameters, timings, startedAt)
    if ('success' in args) {
      return args
    }

    const prepared = await prepareDelivery(context, input, action, observationOptions, args)
    if ('success' in prepared) {
      return prepared
    }

    const { runtime, actionParameters, binding, picker, popoverInput, recording,
      windowOnly, foreground, launchWindowBaseline } = prepared
    const token = actionParameters['element_token']
    const source = asRecord(actionParameters['target'])
    const driverStartedAt = performance.now()
    if (!foreground && action === 'click' && actionParameters['button'] === 'right' &&
        actionParameters['delivery_mode'] === CUA_FOREGROUND_DELIVERY_MODE) {
      const target = asRecord(actionParameters['target']) ?? actionParameters
      if (Number.isInteger(target['pid']) && Number.isInteger(target['window_id'])) {
        // Foreground input normally restores the previous app, dismissing
        // context menus before capture. Keep the target in front and
        // capture after opening the menu.
        const activation = await context.executeAction(input, 'bring_to_front', {
          pid: target['pid'], window_id: target['window_id'],
          [COMPUTER_USE_CAPTURE_AFTER_PARAMETER]: false
        })
        if (!activation.success) {
          return activation
        }
      }
    }
    // A foreground refusal dispatches nothing. Keep the current controls for
    // a verified recovery, and reveal the cursor only after preflight.
    const pointerTarget = source ?? actionParameters
    let pointerBounds: Record<string, unknown> | null = null
    let pointerEvent
    if (COMPUTER_USE_CAPTURE_ACTIONS.has(action)) {
      const transform = context.state.visualTransforms.get(getVisualTransformKey(input, actionParameters))
      const element = hasText(token) ? binding?.dragPoints?.get(token) : undefined
      if (input.getDriverPath && runtime.driver.nativePointer !== NativePointerMode.Exclusive &&
          !runtime.driver.desktopSetup && !recording && !popoverInput &&
          transform && !transform.fromZoom && (element || action === 'drag' || actionParameters['x'] != null) &&
          context.activityOverlayResolver(input)) {
        pointer = await connectDesktopPointer(input)
        if (pointer && isWindowId(pointerTarget['window_id'])) {
          // Use the current origin, including for legacy pid/window_id
          // actions. A resized capture no longer defines the same scale.
          const windows = foreground ?? await readWindowInventory(context, runtime, input, { on_screen_only: true })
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
        delete binding.popupChoices
      }
      if (typeof actionParameters['session'] === 'string') {
        await context.runtimeManager.configureActivityOverlay(
          runtime, input, actionParameters['session'], action, actionParameters, !!pointer, transform?.desktopScale
        )
      }
    }
    // Probe only on an unfiltered window observation. Pixel requests, tutorial
    // frames and post-input verification must keep their matching image.
    const probe = observationOptions.preferAccessibility && !recording
    const read = async (args: Record<string, unknown>): Promise<CuaToolResult> =>
      callAction(context, runtime.driver, input, action, args).catch((error: unknown) => {
        if (COMPUTER_USE_SCREEN_CAPTURE_ACTIONS.has(action)) {
          context.state.forgetVisualState(input, actionParameters)
        }
        throw error
      })
    const sheetEdit = (action === 'type_text' || action === 'set_value') && !recording
      ? await typeInFocusedSheet(context, runtime, input, action, actionParameters, observationOptions)
      : null
    if (observationOptions.requireSheet && !sheetEdit) {
      throw new Error('The sheet has no verified focused field. No text was sent.')
    }
    if (observationOptions.gnomeClick && !windowOnly) {
      throw new Error('GNOME window access is unavailable. No click was sent.')
    }
    if (pointer && pointerEvent && !sheetEdit && !picker) {
      await pointer.move({ ...pointerEvent, batch: observationOptions.pointerBatch })
      input.signal?.throwIfAborted()
      if (pointerBounds) {
        const current = foreground
          ? [await checkSequenceWindow(context, input, pointerTarget, undefined, false)]
          : await readWindowInventory(context, runtime, input, { on_screen_only: true })
        verifyPointerBounds(pointerBounds, windowBounds(current, pointerTarget))
      }
    }
    let result = observationOptions.gnomeClick
      ? await clickGnomeControl(
          await readWindowInventory(context, runtime, input, { on_screen_only: true }),
          actionParameters, observationOptions.gnomeClick, input.signal
        )
      : picker
        ? await setPopoverValue(runtime.driver, input, actionParameters, picker, foreground)
        : sheetEdit ?? await read(probe ? { ...actionParameters, include_screenshot: false } : actionParameters)
    let structuredResult =
      parseJsonRecord(result.structuredJson) || parseJsonRecord(result.rawJson)
    if (probe) {
      context.state.forgetVisualState(input, actionParameters)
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
              !await context.artifactStore.hasBlankContent(result, input.signal)) {
            break
          }
          await delay(COMPUTER_USE_OPEN_APP_POLL_INTERVAL_MS, undefined, { signal: input.signal })
        } while (performance.now() < deadline)
      }
    }
    const driverFailed = hasCuaError(result)
    if (driverFailed && COMPUTER_USE_SCREEN_CAPTURE_ACTIONS.has(action)) {
      context.state.forgetVisualState(input, actionParameters)
    }
    const launchResolution =
      action === 'launch_app' && structuredResult && launchWindowBaseline
        ? await context.applicationLauncher.resolve(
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
    const structuredFailure = context.resultCompactor.getStructuredFailure(structuredResult)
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

    // Await the observation before releasing the pointer and logging timings.
    return await collectActionResult(context, input, action, observationOptions, prepared, {
      result, structuredResult, structuredFailure, launchResolution, actionFailed, treeOnly
    }, timings, driverStartedAt)
  } catch (error) {
    if (COMPUTER_USE_SCREEN_CAPTURE_ACTIONS.has(action)) {
      context.state.forgetVisualState(input, parameters)
    }
    return executionFailure(error)
  } finally {
    pointer?.close()
    // Keep stage timings in diagnostic logs; the agent already tracks total
    // tool and model latency, including turns interrupted by the owner.
    LogHelper.debug(`Computer-use ${action} timings (ms): ${JSON.stringify({
      ...timings, total: Math.round(performance.now() - startedAt)
    })}`)
  }
}
