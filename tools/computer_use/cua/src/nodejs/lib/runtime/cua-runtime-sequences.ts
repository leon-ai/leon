import { setTimeout as delay } from 'node:timers/promises'

import type { ToolRuntimeResult } from '@sdk/tool-runtime-types'
import { LogHelper } from '@/helpers/log-helper'

import {
  ComputerUseTextInputMethod,
  ComputerUseTextInputMode,
  type CuaExecutionContext as ToolExecutionContext,
  type ManagedComputerUseRuntime
} from '../types'
import { panelOutputPath, watchPanelOutput } from '../file-panel-output'
import type { GnomeClick } from '../cua/linux/gnome/controls'
import { MACOS_FOLDER_SHORTCUT, isComputerUseEffectUncertain, isFilePanelPath } from '../action-contract'
import {
  DIALOG_OPENING_ACTIONS,
  hasSequenceSelector,
  prepareActionSequence,
  prepareDialogContinuation,
  resolveSettleMs,
  type SequenceStep
} from '../computer-use-action-sequence'
import { nativeKeys, readBatchReport, resolveRowSelection } from '../native-batch'
import {
  COMPUTER_USE_CAPTURE_ACTIONS,
  COMPUTER_USE_CAPTURE_AFTER_PARAMETER,
  COMPUTER_USE_FOLLOW_NEW_WINDOW_PARAMETER,
  COMPUTER_USE_SELECT_ALL_KEYS
} from '../constants'
import { getVisualTransformKey } from '../computer-use-coordinate-mapper'
import { isCuaWaylandSession } from '../cua/cua-desktop-setup'
import { asRecord, getFrontWindow, hasCuaError, isVisibleWindow, hasText, parseJsonRecord } from '../utils'
import type { RuntimeContext } from './cua-runtime-context'
import { executionFailure, failure } from './cua-runtime-recovery'
import { boundWindowObservation } from './cua-runtime-observation-output'
import { callAction, readWindowInventory } from './cua-runtime-driver'
import { prepareWindowInput, checkSequenceWindow, verifyPointerBounds } from './cua-runtime-windows'
import { resolveSequenceTarget, readSequenceElements, checkSequenceText } from './cua-runtime-controls'
import { resolveOpenPanel, waitForFolderSheet, executeDialogContinuation } from './cua-runtime-dialogs'

const SAVE_PANEL_STAGES = ['filename', 'open_folder', 'directory', 'return_to_panel']

/**
 * Submit only prevalidated, same-window inputs. A failed batch may have delivered a prefix.
 */
async function executeNativeBatch(
  context: RuntimeContext,
  input: ToolExecutionContext,
  runtime: ManagedComputerUseRuntime,
  target: Record<string, unknown>,
  captureAfter: boolean,
  keys?: Record<string, unknown>[],
  names?: string[]
): Promise<ToolRuntimeResult> {
  const { pid, window_id } = target
  const readSelection = async (labels: string[]): Promise<ReturnType<typeof resolveRowSelection>> => resolveRowSelection(
    await readSequenceElements(context, input, { target }, { fullList: true }), labels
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
    const foreground = steps.length ? await prepareWindowInput(context, runtime, input, target) : undefined
    if (selection && !foreground) {
      await checkSequenceWindow(context, input, target, undefined, false)
    }
    if (steps.length) {
      const args = await context.runtimeManager.prepareParameters(runtime, input, 'run_steps', {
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
    await context.runtimeManager.finishExecution(input)
  }
  const frame = captureAfter || message
    ? await context.executeAction(input, 'get_window_state', { pid, window_id }) : undefined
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
    output: boundWindowObservation({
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
function normalizePopoverReplacement(
  context: RuntimeContext,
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
      !context.state.revisions.get(getVisualTransformKey(input, target))?.popoverTokens?.textFields.has(token)) {
    return
  }
  steps.splice(0, steps.length, { action: 'set_value', parameters: { target, element_token: token, value: text } })
}

/**
 * Validate every point against the original screenshot before sending any
 * input. Recheck the window between steps, even when its ID survives a move.
 */
async function preparePointerBatch(
  context: RuntimeContext,
  input: ToolExecutionContext,
  target: Record<string, unknown>,
  steps: SequenceStep[]
): Promise<(index: number) => Promise<void>> {
  const runtime = await context.runtimeManager.get(input)
  const key = getVisualTransformKey(input, target)
  const frame = context.state.visualTransforms.get(key)
  if (!frame?.windowBounds || frame.fromZoom || frame.sourceOffset || context.state.sheet?.window === key) {
    throw new Error('Use observe with live=false and include_screenshot=true on the full window before points. No input was sent.')
  }

  for (const step of steps) {
    context.state.mapCoordinatesToSource(input, step.action, step.parameters, runtime)
  }

  const bounds = frame.windowBounds
  const { pid, window_id } = target
  let title: string | undefined

  return async (index) => {
    // A click consumes its capture. Renew only its window binding locally,
    // without an AX walk, model preview or cursor teardown between points.
    if (index && steps[index]?.action === 'click' && runtime.supportsCaptureId && frame.captureId) {
      const session = runtime.sessionAwareActions.has('get_window_state')
        ? await context.runtimeManager.ensureSession(runtime, input) : undefined
      const capture = await callAction(context, runtime.driver, input, 'get_window_state', {
        pid, window_id, session, include_screenshot: true, include_accessibility_tree: false
      })
      const state = parseJsonRecord(capture.structuredJson) ?? parseJsonRecord(capture.rawJson)
      if (hasCuaError(capture) || capture.degraded || !capture.images.length ||
          state?.['pid'] !== pid || state?.['window_id'] !== window_id ||
          state?.['screenshot_frame_valid'] === false || !hasText(state?.['capture_id']) ||
          state['screenshot_width'] !== frame.source.width || state['screenshot_height'] !== frame.source.height ||
          context.resultCompactor.getStructuredFailure(state)) {
        throw new Error('The window capture could not be renewed. Inspect the window before continuing.')
      }
      verifyPointerBounds(bounds, asRecord(state['window_bounds']))
      frame.captureId = state['capture_id']
    }
    const front = await checkSequenceWindow(context, input, target, title, false)
    verifyPointerBounds(bounds, asRecord(front['bounds']))
    if (typeof front['title'] === 'string') {
      title = front['title']
    }
  }
}

/**
 * Run a validated sequence on the same session, stopping at the first unverified transition.
 */
export async function executeActionSequence(
  context: RuntimeContext,
  input: ToolExecutionContext,
  parameters: Record<string, unknown>,
  focused = false
): Promise<ToolRuntimeResult> {
  const { batchTarget: requestedTarget, steps } = prepareActionSequence(input, parameters, focused, context.state.observedControls)
  if (focused && requestedTarget?.['kind'] === 'window' && process.platform === 'darwin') {
    normalizePopoverReplacement(context, input, requestedTarget, steps)
  }
  const openPanel = focused && parameters['open_path'] != null
  let batchTarget = requestedTarget
  const captureAfter = (parameters[COMPUTER_USE_CAPTURE_AFTER_PARAMETER] ?? true) === true
  const checkPoints = focused && parameters['points'] != null && batchTarget
    ? await preparePointerBatch(context, input, batchTarget, steps) : undefined
  const dialog = prepareDialogContinuation(batchTarget, steps, focused)
  const finalStep = steps.at(-1)!
  const window = batchTarget?.['kind'] === 'window' ? batchTarget : null
  // A plain selection may target either copy of a native popup option.
  // Dispatch once through the owning field, keeping the normal focus and revision checks.
  let verifyFrontWindow = false
  if (process.platform === 'darwin' && focused && window && steps.length === 1 && captureAfter &&
      !parameters[COMPUTER_USE_FOLLOW_NEW_WINDOW_PARAMETER] && finalStep.action === 'click' &&
      finalStep.parameters['target'] === window && Object.keys(finalStep.parameters).length === 2 &&
      hasText(finalStep.parameters['element_token']) &&
      Object.entries(finalStep).every(([key, value]) => key === 'parameters' || key === 'action' || value === undefined)) {
    const binding = context.state.revisions.get(getVisualTransformKey(input, window))
    const choice = binding?.popupChoices?.get(finalStep.parameters['element_token'])
    if (choice) {
      finalStep.action = 'set_value'
      finalStep.parameters = { target: window, ...choice }
      verifyFrontWindow = true
    }
  }
  // A single button or shortcut can open a new window before the old
  // one disappears. Follow only the observation, never redirect input.
  const buttons = Array.isArray(parameters['buttons'])
  const interaction = context.state.getInteractionWindow(input)
  const visibleClick = finalStep.action === 'click' && !buttons && interaction && interaction.pid === batchTarget?.['pid']
  const autoFollow = process.platform === 'darwin' &&
    (finalStep.action === 'hotkey' || (buttons && steps.length === 1) || visibleClick) &&
    !checkPoints && captureAfter && batchTarget?.['kind'] === 'window' && !dialog && !hasText(finalStep['expect'])
  const followNewWindow = focused && (parameters[COMPUTER_USE_FOLLOW_NEW_WINDOW_PARAMETER] ?? autoFollow) === true
  if (followNewWindow && (!captureAfter || batchTarget?.['kind'] !== 'window' || dialog ||
      hasText(finalStep['expect']) || !DIALOG_OPENING_ACTIONS.has(finalStep.action))) {
    return failure('follow_new_window requires capture_after and a final click or key action on an exact window without an expect or wait_for_window check. No input was sent.')
  }
  const selection = focused && Array.isArray(parameters['select']) ? parameters['select'] : undefined
  const popoverSequence = process.platform === 'darwin' && focused && window && steps.length === 2 &&
    steps[0]?.action === 'set_value' && finalStep.action === 'click' &&
    hasText(finalStep.parameters['element_token']) &&
    Object.keys(finalStep.parameters).every((key) => key === 'element_token' || key === 'target')
    ? {} : undefined
  const keys = focused && window && !followNewWindow && !dialog && !context.state.sheet ? nativeKeys(steps) : undefined
  if (selection || keys) {
    const runtime = await context.runtimeManager.get(input)
    if (window && process.platform === 'darwin' && runtime.foregroundCapableActions.has('run_steps') &&
        !runtime.recordingSessionId && !followNewWindow) {
      return executeNativeBatch(context, input, runtime, window, captureAfter, keys, selection)
    }
    if (selection != null) {
      return failure('Selection requires a visible macOS window and native batching.')
    }
  }
  const folderIndex = steps.findIndex((step) => step['wait_for_folder_sheet'] === true)
  // A folder shortcut changes the input target. Reject an unbound
  // continuation before opening the sheet and stranding focus there.
  if (process.platform === 'darwin' && focused && batchTarget && context.state.sheet?.window ===
      getVisualTransformKey(input, batchTarget) && steps.some((step, index) =>
        index < steps.length - 1 && index + 1 !== folderIndex && step.action === 'hotkey' &&
        JSON.stringify(step.parameters['keys']) === JSON.stringify(MACOS_FOLDER_SHORTCUT))) {
    return failure('No input was sent. For a Save sheet use prepare_save with filename and directory. For folder navigation alone set wait_for_folder_sheet on the directory type_text before Return.')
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
            if (key === 'method' && step === edit) {
              return step.parameters[key] !== ComputerUseTextInputMethod.Type
            }
            return !['target', 'keys', 'text', 'mode', 'key', 'settle_ms'].includes(key)
          }))) {
      return failure('Folder navigation requires a visible macOS window and final steps Cmd+Shift+G, type_text with an absolute or ~/ folder path and wait_for_folder_sheet, then Return. No input was sent.')
    }
  }
  if (folderIndex >= 0 && steps.some((step) => step['wait_for_title'] !== undefined)) {
    return failure('wait_for_title follows navigation in the original window only. No input was sent.')
  }
  if (openPanel && batchTarget) {
    batchTarget = await resolveOpenPanel(context, input, batchTarget)
    steps[0]!.parameters['target'] = batchTarget
  }
  // A disappearing export sheet can reveal the original document. Its
  // AXDocument path only identifies the editor, never the exported copy.
  const panel = steps.length === 1 && batchTarget && context.state.sheet?.window === getVisualTransformKey(input, batchTarget)
    ? context.state.sheet : undefined
  const closingPanel = buttons && panel?.savePanel === true
  const closingOpenPanel = panel?.openPanel === true &&
    (finalStep.action === 'click' || finalStep.action === 'press_key')
  // Bind evidence to this exact sheet and one submission. A new snapshot
  // or an intervening edit invalidates the prepared destination.
  const outputPath = closingPanel && context.state.sheet?.outputPath
  const checkOutput = outputPath ? await watchPanelOutput(outputPath) : undefined
  if (context.state.sheet) {
    delete context.state.sheet.outputPath
  }
  const stepResults: Array<Record<string, unknown>> = []
  const artifacts: Array<Record<string, unknown>> = []
  let modelFiles: ToolRuntimeResult['modelFiles'] = []
  let postActionState: unknown
  let recovery: unknown
  let nextStep: unknown
  let failedStep: ToolRuntimeResult | undefined
  let focusWarning: string | undefined

  // An Open panel can report the filenames without the selection. Keep
  // its highlight visible even when the sheet also has a text field.
  const treePreference = openPanel ? undefined
    : buttons && steps.length > 1 && !followNewWindow ? 'window'
      : buttons || followNewWindow || folderIndex >= 0 ? 'editor' : undefined
  let folderBaseline: Set<unknown> | undefined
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
      if (checkPoints) {
        await checkPoints(index)
      }
      if (folderIndex >= 0 && batchTarget && index === folderIndex - 1) {
        const runtime = await context.runtimeManager.get(input)
        // Only this process can supply the new sheet. Keep its offscreen
        // IDs in the baseline without enumerating every app on the machine.
        const pid = Number(batchTarget['pid'])
        const windows = await readWindowInventory(context, runtime, input, { pid })
        const visible = await readWindowInventory(context, runtime, input, { on_screen_only: true })
        const front = getFrontWindow(visible.filter(isVisibleWindow))
        if (front?.['pid'] !== pid || front?.['window_id'] !== batchTarget['window_id'] ||
            !windows.some((item) => item['pid'] === pid && item['window_id'] === front['window_id']) ||
            (!openPanel && !await runtime.driver.readSheetFocus?.(pid, input.signal))) {
          throw new Error('The file panel is not focused. Inspect it before navigating.')
        }
        folderBaseline = new Set(windows.map((window) => window['window_id']))
      }
      if (index === folderIndex && folderBaseline && batchTarget) {
        const target = await waitForFolderSheet(context, input, batchTarget, folderBaseline)
        stepParameters = { target, text: stepParameters['text'], mode: ComputerUseTextInputMode.Replace }
        finalStep.parameters['target'] = target
      }
      if (hasText(title) && batchTarget) {
        await checkSequenceWindow(context, input, batchTarget, title)
      }
      if (step === dialog?.open) {
        const continuation = await executeDialogContinuation(context, input, dialog, captureAfter)
        continuation.output['planned_action_count'] = steps.length
        if (!stepResults.length) {
          return continuation
        }
        // Keep results aligned with the proposed steps, including partial
        // success when a dialog never appeared or a field changed.
        const output = continuation.output
        output['steps'] = stepResults.concat(Array.isArray(output['steps']) ? output['steps'] : [])
        output['completed_action_count'] = stepResults.length + Number(output['completed_action_count'] ?? 0)
        return continuation
      }
      const ready = !previousElements && hasText(step['wait_for'])
        ? await checkSequenceText(context, input, stepParameters, step['wait_for'])
        : undefined
      if (named) {
        const waitForName = focused && batchTarget?.['kind'] === 'window' && index > 0 &&
          stepAction === 'click' && !title && !ready && !previousElements && hasText(stepParameters['name'])
        const resolved = await resolveSequenceTarget(context, input, stepAction, stepParameters,
          ready ? ready.elements : previousElements, waitForName)
        verifyFrontWindow ||= waitForName
        gnomeClick = resolved.gnomeClick
        if (stepAction === 'type_text' || (stepAction === 'set_value' && resolved.role === 'AXTextField')) {
          namedTextTarget = stepParameters
        }
        stepParameters = resolved.parameters
      }
      const checkTarget = asRecord(stepParameters['target'])
      // Resolving a control or waiting for text can outlive the active window.
      if (checkTarget && (hasText(title) ? named || ready : verifyFrontWindow)) {
        await checkSequenceWindow(context, input, checkTarget, hasText(title) ? title : undefined, false)
      }
    } catch (error) {
      failedStep = executionFailure(error)
      failedStep.output['error_code'] = 'sequence_precondition_failed'
      stepResults.push({ action: stepAction, success: false,
        result: failedStep.output, error_code: 'sequence_precondition_failed' })
      const target = asRecord(stepParameters['target'])
      const observed = await context.executeAction(input, 'get_window_state', {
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
    const result = await context.executeAction(
      input,
      stepAction,
      boundedParameters,
      {
        ...(gnomeClick ? { gnomeClick } : {}),
        pointerBatch: checkPoints ? (isLastStep ? 'last' : index === 0 ? 'first' : 'middle') : undefined,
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
        if (state) {
          delete state['input_hint']
        }
        if (!openPanel && context.state.sheet?.savePanel && batchTarget &&
            context.state.sheet.window === getVisualTransformKey(input, batchTarget) && hasText(state?.['save_panel_filename'])) {
          const path = panelOutputPath(asRecord(parameters['file_panel'])?.['directory'], state['save_panel_filename'])
          if (path) {
            context.state.sheet.outputPath = path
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
      failedStep = result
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
        const check = await checkSequenceText(context, input, stepParameters, expected)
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
        failedStep = executionFailure(error)
        stepResults.at(-1)!['success'] = false
        stepResults.at(-1)!['error_code'] = 'sequence_postcondition_failed'
        stepResults.at(-1)!['verification'] = failedStep.output
      }
      if ((isLastStep && captureAfter) || failedStep) {
        const target = asRecord(stepParameters['target'])
        const observed = await context.executeAction(input, 'get_window_state', {
          pid: target?.['pid'] ?? stepParameters['pid'],
          window_id: target?.['window_id'] ?? stepParameters['window_id']
        })
        postActionState = observed.output['result']
        modelFiles = observed.modelFiles ?? []
        if (Array.isArray(observed.output['artifacts'])) {
          artifacts.push(...observed.output['artifacts'])
        }
      }
      if (failedStep) {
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
  const complete = !failedStep && (!focusWarning || stepResults.length === steps.length)
  // Return can trigger a default button even after the edits took effect.
  if (complete && !uncertain && postActionState && asRecord(postActionState)?.['success'] !== false &&
      steps.length > 1 &&
      steps.every((step) => step.action === 'set_value')) {
    nextStep = [nextStep, 'If the edited fields already match, do not press Enter to confirm them.'].filter(Boolean).join(' ')
  }
  const summary = uncertain
    ? 'I sent the input but could not verify its effect. Check the resulting window before continuing.'
    : `Completed ${steps.length} computer-use actions.`

  return {
    success: complete,
    message: failedStep
      ? `Computer-use sequence stopped at step ${stepResults.length}: ${failedStep.message}`
      : focusWarning ?? summary,
    output: boundWindowObservation(context.resultCompactor.compactSequenceRecovery({
      ...(!complete ? { success: false } : {}),
      ...(failedStep && parameters['file_panel'] != null ? {
        file_panel_stage: SAVE_PANEL_STAGES[stepResults.length - 1],
        retry_hint: 'Inspect the active sheet and its window ID. Reuse verified changes. Do not type blindly or confirm an unverified destination.'
      } : {}),
      planned_action_count: steps.length,
      completed_action_count: stepResults.length - (failedStep ? 1 : 0),
      ...(failedStep?.output['error_code'] ? { error_code: failedStep.output['error_code'] } : {}),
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
