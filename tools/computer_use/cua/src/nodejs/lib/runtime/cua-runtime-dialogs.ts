import { setTimeout as delay } from 'node:timers/promises'

import type { ToolRuntimeResult } from '@sdk/tool-runtime-types'

import type { CuaExecutionContext as ToolExecutionContext } from '../types'
import { hasSequenceSelector, type DialogContinuation } from '../computer-use-action-sequence'
import { COMPUTER_USE_OBSERVATION_SETTLE_MAX_MS, COMPUTER_USE_DIALOG_POLL_INTERVAL_MS } from '../constants'
import { asRecord, getFrontWindow, isVisibleWindow, hasText, isWindowId } from '../utils'
import type { RuntimeContext } from './cua-runtime-context'
import { executionFailure, failure } from './cua-runtime-recovery'
import { boundWindowObservation } from './cua-runtime-observation-output'
import { readWindowInventory } from './cua-runtime-driver'
import { OPEN_PANEL_ID } from '../cua/macos/automation/save-panel'
import { resolveSequenceTarget, readSequenceElements, selectSequenceElement } from './cua-runtime-controls'

/**
 * A parent window can include the Open sheet in its tree. Match that
 * sheet to exactly one visible foreground window before sending a shortcut.
 */
export async function resolveOpenPanel(
  context: RuntimeContext,
  input: ToolExecutionContext, target: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const elements = await readSequenceElements(context, input, target)
  const sheets = elements.map(asRecord).filter((item) => item?.['role'] === 'AXSheet')
  const frame = asRecord(sheets[0]?.['frame'])
  if (sheets.length !== 1 || sheets[0]?.['automation_id'] !== OPEN_PANEL_ID || !frame) {
    throw new Error('Observe the active Open sheet before using open_path. No input was sent.')
  }
  const runtime = await context.runtimeManager.get(input)
  const visible = (await readWindowInventory(context, runtime, input, { on_screen_only: true })).filter(isVisibleWindow)
  const front = getFrontWindow(visible)
  const matches = visible.filter((item) => {
    const bounds = asRecord(item['bounds'])
    return item['pid'] === target['pid'] && bounds && Number(bounds['width']) > 0 && Number(bounds['height']) > 0 &&
      frame['x'] === bounds['x'] && frame['y'] === bounds['y'] &&
      frame['w'] === bounds['width'] && frame['h'] === bounds['height']
  })
  if (!front || matches.length !== 1 || matches[0] !== front || !isWindowId(front['window_id']) ||
      !visible.some((item) => item['pid'] === target['pid'] && item['window_id'] === target['window_id'])) {
    throw new Error('The Open sheet is not uniquely in front. Observe the frontmost window. No input was sent.')
  }
  return { kind: 'window', pid: target['pid'], window_id: front['window_id'] }
}

/**
 * Wait for one new, untitled sheet above the same file panel.
 */
export async function waitForFolderSheet(
  context: RuntimeContext,
  input: ToolExecutionContext,
  parent: Record<string, unknown>,
  baseline: Set<unknown>
): Promise<Record<string, unknown>> {
  const runtime = await context.runtimeManager.get(input)
  const deadline = performance.now() + COMPUTER_USE_OBSERVATION_SETTLE_MAX_MS
  do {
    const windows = (await readWindowInventory(context, runtime, input, { on_screen_only: true })).filter(isVisibleWindow)
    const front = getFrontWindow(windows)
    if (!front || front['pid'] !== parent['pid']) {
      break
    }
    if (front['window_id'] !== parent['window_id']) {
      const added = windows.filter((item) => item['pid'] === parent['pid'] && !baseline.has(item['window_id']))
      if (added.length !== 1 || front !== added[0] || hasText(front['title']) ||
          !isWindowId(front['window_id']) || !windows.some((item) => item['pid'] === parent['pid'] &&
            item['window_id'] === parent['window_id'])) {
        break
      }
      return { kind: 'window', pid: front['pid'], window_id: front['window_id'] }
    }
    await delay(COMPUTER_USE_DIALOG_POLL_INTERVAL_MS, undefined, { signal: input.signal })
  } while (performance.now() < deadline)
  throw new Error('The folder sheet did not become unambiguous. Inspect the window before continuing.')
}

/**
 * Opens one expected dialog and edits exact live fields without submitting. The new window
 * must belong to the original process and remain frontmost through dispatch.
 */
export async function executeDialogContinuation(
  context: RuntimeContext,
  input: ToolExecutionContext,
  dialog: DialogContinuation,
  captureAfter: boolean
): Promise<ToolRuntimeResult> {
  const { parent, open, edits, title } = dialog
  const opener = open.parameters
  const runtime = await context.runtimeManager.get(input)
  const list = (): Promise<Record<string, unknown>[]> => readWindowInventory(context, runtime, input)
  const front = (windows: Record<string, unknown>[]): Record<string, unknown> | undefined => {
    const visible = windows.filter(isVisibleWindow)
    const top = getFrontWindow(visible)
    if (!top || !Number.isSafeInteger(top['z_index']) || top['focused'] === false) {
      return undefined
    }
    const focused = visible.filter((window) => window['focused'] === true)
    if (focused.length && (focused.length !== 1 || focused[0] !== top)) {
      return undefined
    }

    return top
  }
  const same = (window: Record<string, unknown> | undefined, target: Record<string, unknown>): boolean =>
    window?.['pid'] === target['pid'] && window?.['window_id'] === target['window_id']
  const matchesDialog = (window: Record<string, unknown>): boolean =>
    window['pid'] === parent['pid'] && window['title'] === title
  const parentReady = (windows: Record<string, unknown>[]): boolean => {
    const active = front(windows)
    return same(active, parent) && !windows.some(matchesDialog) &&
      (open['wait_for_title'] === undefined || active?.['title'] === open['wait_for_title'])
  }
  const baseline = await list()
  if (!parentReady(baseline)) {
    return failure('The parent is not uniquely frontmost or the expected dialog already exists. The opener was not sent.')
  }

  const resolved = hasSequenceSelector(opener)
    ? await resolveSequenceTarget(context, input, open.action, opener)
    : undefined
  if (resolved) {
    const current = await list()
    if (!parentReady(current)) {
      return failure('The parent changed or the dialog already exists. The opener was not sent.')
    }
  }
  const opened = await context.executeAction(input, open.action, {
    ...(resolved?.parameters ?? opener),
    capture_after: false,
    settle_ms: 0
  }, resolved?.gnomeClick ? { gnomeClick: resolved.gnomeClick } : {})
  const results: Array<Record<string, unknown>> = [
    { action: open.action, success: opened.success, result: opened.output['result'] }
  ]
  if (!opened.success) {
    return {
      ...opened,
      output: {
        ...opened.output,
        completed_action_count: 0,
        steps: results,
        recovery: 'The opening action may have landed. Inspect the interface before repeating it.'
      }
    }
  }

  let target: Record<string, unknown> | undefined
  let edited = false
  try {
    const deadline = performance.now() + COMPUTER_USE_OBSERVATION_SETTLE_MAX_MS
    do {
      const windows = await list()
      const foreground = front(windows)
      const candidates = windows.filter(matchesDialog)
      if (candidates.length > 1 || !foreground ||
        (!same(foreground, parent) && (candidates.length !== 1 || foreground !== candidates[0]))) {
        throw new Error('The foreground changed to an unexpected or ambiguous window.')
      }
      if (foreground === candidates[0] && Number.isSafeInteger(foreground['window_id']) && Number(foreground['window_id']) > 0 &&
        !baseline.some((window) => same(window, foreground))) {
        target = { kind: 'window', pid: foreground['pid'], window_id: foreground['window_id'] }
        break
      }
      await delay(COMPUTER_USE_DIALOG_POLL_INTERVAL_MS, undefined, { signal: input.signal })
    } while (performance.now() < deadline)
    if (!target) {
      throw new Error('The expected new dialog did not become ready.')
    }

    // One fresh tree verifies the previous edit and grounds the next one.
    // For multiple fields, read the full dialog so later edits cannot
    // silently invalidate a value we already verified.
    let elements = await readSequenceElements(context, input, target, { dialogTitle: title })
    for (const [index, edit] of edits.entries()) {
      const field = edit.parameters
      const selector = { ...field, target }
      const element = selectSequenceElement(elements, edit.action, selector, true)
      const latest = await list()
      const matches = latest.filter(matchesDialog)
      if (!same(front(latest), target) || matches.length !== 1 || !same(matches[0], target)) {
        throw new Error('The dialog lost foreground or became ambiguous before input.')
      }
      if (element['value'] === field['value']) {
        results.push({ action: edit.action, success: true, skipped: true, resolved_target: target })
        continue
      }
      edited = true
      const delivery = await context.executeAction(input, edit.action, {
        target,
        element_token: element['element_token'],
        value: field['value'],
        capture_after: false
      }, { verifyValue: true, ...(element['role'] === 'AXTextField' ? { namedTextTarget: selector } : {}) })
      const receipt = { action: edit.action, success: false, resolved_target: target, result: delivery.output['result'] }
      results.push(receipt)
      if (!delivery.success) {
        throw new Error(delivery.message)
      }
      elements = await readSequenceElements(context, input, target, { dialogTitle: title })
      for (const previous of edits.slice(0, index + 1)) {
        const verified = selectSequenceElement(elements, previous.action, previous.parameters, true)
        if (verified['value'] !== previous.parameters['value']) {
          throw new Error('A dialog field value was not verified.')
        }
      }
      receipt.success = true
    }
  } catch (error) {
    return {
      success: false,
      message: `Dialog continuation stopped. ${executionFailure(error).message}`,
      output: boundWindowObservation({
        success: false, steps: results,
        completed_action_count: results.filter((step) => step['success'] && !step['skipped']).length,
        recovery: edited
          ? 'The edit may have landed. Inspect the dialog before retrying. Do not repeat the opening action.'
          : 'The opening action was sent once. Inspect the interface before continuing. Do not repeat it automatically.',
        ...(target ? { resolved_target: target } : {})
      })
    }
  }

  const observation = captureAfter ? await context.executeAction(input, 'get_window_state', {
    pid: target['pid'], window_id: target['window_id']
  }) : undefined

  return {
    success: true,
    message: 'Opened the expected dialog and verified the requested values.',
    output: boundWindowObservation({
      completed_action_count: results.filter((step) => !step['skipped']).length,
      steps: results, verified: true, capture_target: target,
      ...(observation ? { post_action_state: observation.output['result'], artifacts: observation.output['artifacts'] } : {})
    }),
    ...(observation?.modelFiles ? { modelFiles: observation.modelFiles } : {})
  }
}
