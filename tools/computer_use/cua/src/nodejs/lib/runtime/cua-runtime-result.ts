import type { ToolRuntimeResult } from '@sdk/tool-runtime-types'

import type { CuaExecutionContext as ToolExecutionContext } from '../types'
import { CUA_SCREENSHOT_CONTEXT_MISSING_ERROR_CODE } from '../constants'
import { asRecord, getFrontWindow, hasText, hasWindowTree, isWindowId } from '../utils'
import type { ActionDelivery, ActionObservationOptions, RuntimeContext } from './cua-runtime-context'
import { getActionRecovery, getSuccessMessage } from './cua-runtime-recovery'
import { boundWindowObservation, describeModelCoordinateSpace } from './cua-runtime-observation-output'
import type { PreparedAction } from './cua-runtime-prepare'
import { observeAfterAction } from './cua-runtime-follow-up'

const POPOVER_COMPLETION = 'Compare the requested changes with the updated item outside the editor. If all changes are reflected and no explicit save or other step is required, finish now. Leave the popover open. Do not click outside, press Escape or clear a search just to confirm an edit.'

/**
 * Preserve the original evidence before a follow-up capture can replace the
 * current frame. Return the most recent image with the delivery receipt.
 */
export async function collectActionResult(
  context: RuntimeContext,
  input: ToolExecutionContext,
  action: string,
  observationOptions: ActionObservationOptions,
  prepared: PreparedAction,
  delivery: ActionDelivery,
  timings: Record<string, number>,
  driverStartedAt: number
): Promise<ToolRuntimeResult> {
  const { runtime, actionParameters, foreground, windowOnly, popoverInput, popoverTokens } = prepared
  const { result, structuredResult, structuredFailure, launchResolution, actionFailed, treeOnly } = delivery
  let menuPaths: Promise<string[][]> | undefined
  if (!actionFailed && action === 'get_window_state' && structuredResult) {
    if (prepared.missingBaseline) {
      structuredResult['since_status'] = 'no_baseline'
    }
    const labels = await context.state.rememberSnapshot(input, actionParameters, structuredResult, runtime.driver)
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
    context.state.forgetVisualState(input, actionParameters)
  }
  timings['driver'] = Math.round(performance.now() - driverStartedAt)
  const artifactsStartedAt = performance.now()
  const images = context.artifactStore.persistImages(
    input,
    action,
    structuredResult,
    result,
    context.setOfMarkModeResolver(input)
  )
  const [persistedImages, paths] = await Promise.all([images, menuPaths])
  if (menuPaths) {
    input.signal?.throwIfAborted()
  }
  if (structuredResult && paths?.length) {
    structuredResult['menu_paths'] = paths
  }
  const compactedResult = structuredResult
    ? context.resultCompactor.compact(input, action, structuredResult)
    : null
  context.state.rememberVisualTransform(
    input,
    action,
    actionParameters,
    persistedImages.transform, structuredResult, compactedResult?.result
  )
  context.state.rememberVisualStateId(
    input,
    action,
    actionParameters,
    persistedImages.visualStateId
  )
  let primaryResult = describeModelCoordinateSpace(
    {
      ...(compactedResult?.result || {
        text: context.artifactStore.buildTextPreview(result.text)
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
  const { capturedState, focusChanged, visualStateUnchanged } = await observeAfterAction(
    context, input, action, observationOptions, prepared, delivery, primaryResult
  )
  timings['post_action_capture'] = Math.round(performance.now() - captureStartedAt)
  if (visualStateUnchanged) {
    primaryResult = { ...primaryResult, effect: 'suspected_noop' }
  }
  await context.artifactStore.persistCaptureMetadata(persistedImages, primaryResult)
  const structuredArtifact =
    structuredResult && compactedResult?.changed
      ? await context.artifactStore.persistStructuredResult(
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

    if (isWindowId(windowId) && windowId !== (asRecord(actionParameters['target']) ?? actionParameters)['window_id']) {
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
    context.state.forgetVisualState(input, actionParameters)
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
      : getSuccessMessage(primaryResult)
  const selectionHint = windowOnly && capturedState?.result['selection_pending']
    ? capturedState.result['input_hint'] : undefined
  const recovery = treeOnly
    ? 'Use the current accessibility tree and element tokens. Window pixels are unavailable.'
    : selectionHint || capturedState?.result['recovery'] ||
      getActionRecovery(primaryResult, actionParameters, failureCode, windowOnly)

  return {
    success: succeeded,
    message: succeeded
      ? successMessage
      : failureMessage,
    output: boundWindowObservation({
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
        ? { summary: context.artifactStore.buildTextPreview(succeeded ? result.text : failureMessage) }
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
}
