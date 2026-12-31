import type { ToolRuntimeResult } from '@sdk/tool-runtime-types'

import { isComputerUseEffectUncertain, TEXT_FOCUS_UNVERIFIED } from '../action-contract'
import { UnsupportedControlActionError } from '../computer-use-action-sequence'
import {
  COMPUTER_USE_CAPTURE_FAILED_ERROR_CODE,
  CUA_SCREENSHOT_CONTEXT_MISSING_ERROR_CODE,
  CUA_GNOME_CAPTURE_UNAVAILABLE,
  CUA_SURFACE_IDENTITY_UNPROVEN,
  CUA_SESSION_ENDED_ERROR_CODE,
  CUA_WINDOW_CAPTURE_OCCLUDED_ERROR_CODE
} from '../constants'
import { CuaDesktopSetupPendingError, CuaDesktopSetupState, CuaWindowAccessError } from '../cua/cua-desktop-setup'
import { asRecord, isWindowId } from '../utils'

const PASTE_RECOVERY = 'Paste was not sent. Focus or selection may have changed. Inspect the field first. If authorized, use direct typing for the remaining text without replaying earlier inputs.'

/**
 * A clipboard failure stops paste before any shortcut is sent.
 */
export class ClipboardWriteError extends Error {}

/**
 * The observed window lost focus before the action could be sent.
 */
export class ForegroundChangedError extends Error {}

/**
 * A focus click may have landed, but no text or selection shortcut was sent.
 */
export class TextFocusError extends Error {
  public constructor() {
    super('I could not verify keyboard focus on the intended field. I did not send any text.')
  }
}

/**
 * Type-select can change a popup before the driver declines to open its menu.
 */
export function isPopupRefusal(result: Record<string, unknown>, code?: string): boolean {
  return code === 'background_unavailable' && result['effect'] === 'refused' &&
    result['reason'] === 'popup_menu_would_raise_window'
}

/**
 * Provides one recovery decision for both individual and batched actions.
 */
export function getActionRecovery(
  result: Record<string, unknown>,
  parameters: Record<string, unknown>,
  failureCode?: string,
  windowOnly = false
): string | null {
  if (failureCode === CUA_SESSION_ENDED_ERROR_CODE) {
    return 'Automatic session recovery failed. Report this technical blocker and preserve completed work; do not ask the owner to restart an unspecified computer-use session.'
  }
  const exactWindow = asRecord(asRecord(result['background_input'])?.['exact_window'])
  const host = result['ax_host_window_id']
  const pid = result['pid']
  if (process.platform === 'darwin' && isWindowId(host) && isWindowId(pid) &&
      pid === parameters['pid'] && result['window_id'] === parameters['window_id'] &&
      isWindowId(result['window_id']) && host !== result['window_id']) {
    const args = JSON.stringify({ pid, window_id: host, live: false })

    return `The popup controls belong to the parent window. Call observe with exactly ${args}. Use its capture_target and fresh element_token for the popup control. Verify completed edits before continuing.`
  }
  if (failureCode === CUA_SCREENSHOT_CONTEXT_MISSING_ERROR_CODE ||
    exactWindow?.['status'] === 'ax_unresolved') {
    if (windowOnly) {
      return 'This GNOME window image is observation-only. Use verified accessibility controls or inspect the active dialog with observe.'
    }
    return 'The window image is observation-only; the driver has no reliable window input frame. Do not repeat a pixel action against this window image. If foreground interaction is permitted, bring the intended window forward, inspect a fresh get_desktop_state screenshot, and use its desktop target and pixels. If activation fails, inspect the current desktop and target the visible task dialog before continuing. Never convert the window image coordinates to desktop coordinates.'
  }
  if (failureCode === 'delivery_failed') {
    return 'Input delivery failed or was partial. Inspect the resulting field before retrying. Target the actual dialog if one is open. For unreliable character entry, use type_text with method=paste and mode=replace on the verified field; do not append another copy or start a shell clipboard helper.'
  }
  if (failureCode === CUA_GNOME_CAPTURE_UNAVAILABLE) {
    return 'Only verified accessibility controls are available. Do not retry screenshots, send raw input or reopen the app.'
  }
  if (failureCode === CUA_SURFACE_IDENTITY_UNPROVEN) {
    return 'The compositor cannot establish this window\'s pixel geometry. Do not repeat the capture or use its bounds for clicks. Use verified accessibility controls or inspect the active window.'
  }
  if (failureCode === CUA_WINDOW_CAPTURE_OCCLUDED_ERROR_CODE) {
    return 'Inspect covering_windows. If Leon or another clearly unrelated window is covering the target and foreground interaction is permitted, use bring_to_front with the exact target pid and window_id. Use its returned frame directly. A task dialog may instead need its own window target or fresh desktop pixels. If foreground input is unavailable, use semantic observation without a screenshot.'
  }
  if (failureCode === COMPUTER_USE_CAPTURE_FAILED_ERROR_CODE) {
    return 'Post-action capture failed. Input may already have landed; obtain a valid observation and verify the intended effect before retrying.'
  }
  if (isPopupRefusal(result, failureCode)) {
    return 'The popup menu was blocked, but the selection may have changed. Check the latest window state first. Only if needed and authorized, use bring_to_front on this window. Verify the value before retrying set_value with a fresh token.'
  }
  const escalation = asRecord(result['escalation'])
  // Unconfirmed background input needs final verification, not a route change.
  if (
    escalation &&
    !(result['effect'] === 'unverifiable' &&
      escalation['reason'] === 'delivery_failed')
  ) {
    return 'Inspect the resulting state first: input may already have landed. If the intended result is absent, follow escalation.recommended with a grounded target instead of repeating the ineffective route. Preserve foreground and owner permission boundaries.'
  }
  if (!isComputerUseEffectUncertain(result['effect'])) {
    return null
  }
  if (windowOnly) {
    return 'Inspect the resulting window before continuing. Do not submit the same operation again with another key or button. If a dialog opened, use its exact target.'
  }

  const windowTarget = parameters['window_id'] != null ||
    asRecord(parameters['target'])?.['kind'] === 'window'
  return 'Inspect the post-action state before retrying; unverified delivery alone does not mean failure.' +
    (windowTarget && result['effect'] === 'suspected_noop'
      ? ' If the intended change is absent and foreground interaction is permitted, expose the target, take a fresh get_desktop_state screenshot, and use a desktop target with that image\'s coordinates. Never reuse window coordinates or element tokens on the desktop. Verify the change before continuing.'
      : '')
}

/**
 * Keep native refusals and setup instructions distinct from ordinary action failures.
 */
export function executionFailure(error: unknown): ToolRuntimeResult {
  if (error instanceof UnsupportedControlActionError) {
    const failed = failure(error.message)
    failed.output['error_code'] = 'unsupported_control_action'
    failed.output['effect'] = 'not_sent'
    return failed
  }
  if (error instanceof ForegroundChangedError) {
    const failed = failure(error.message)
    failed.output['error_code'] = 'foreground_changed'
    failed.output['recovery'] = 'Do not repeat the blocked input. If the item already reflects every requested edit and no save or other step is required, finish without dismissing the editor. Otherwise inspect the foreground before continuing.'
    return failed
  }
  if (error instanceof TextFocusError) {
    const failed = failure(error.message)
    failed.output['error_code'] = TEXT_FOCUS_UNVERIFIED
    failed.output['recovery'] = 'Observe the window and check the focused field before typing. Do not replay a completed click.'
    return failed
  }
  if (error instanceof ClipboardWriteError) {
    const failed = failure(error.message)
    failed.output['error_code'] = 'clipboard_write_failed'
    failed.output['recovery'] = PASTE_RECOVERY
    return failed
  }
  if (error instanceof CuaWindowAccessError) {
    const failed = failure(error.message)
    failed.output['error_code'] = 'computer_use_setup_pending'
    failed.output['setup_state'] = error.state
    failed.output['guidance'] = 'Stop desktop interaction and explain the window access issue. Do not retry or use shell commands to capture or control the desktop.'
    return failed
  }
  if (error instanceof CuaDesktopSetupPendingError) {
    return {
      success: false,
      message: error.message,
      output: {
        success: false,
        error_code: 'computer_use_setup_pending',
        setup_state: CuaDesktopSetupState.ActivationPending,
        error: error.message,
        // Supply setup facts so the LLM can explain the next step naturally.
        setup: {
          component: error.component,
          purpose: 'computer use on Wayland',
          installed: true,
          activation_requires: 'a new GNOME desktop session',
          owner_steps: ['save work', 'log out and back in', 'retry the request'],
          initial_setup: true
        },
        guidance: 'Explain the setup and required owner steps in a friendly message in your own words. Pause computer use until activation is complete.'
      }
    }
  }
  return failure(error instanceof Error ? error.message : String(error))
}

/**
 * Distinguish a delivery receipt from evidence of an interface change.
 */
export function getSuccessMessage(result: Record<string, unknown>): string {
  if (isComputerUseEffectUncertain(result['effect'])) {
    return 'Input was delivered, but its intended effect is unverified. Observe the target before deciding whether to retry.'
  }
  return 'Computer-use action completed.'
}

/**
 * Return the same failure shape for individual actions and interrupted sequences.
 */
export function failure(message: string): ToolRuntimeResult {
  return {
    success: false,
    message,
    output: {
      success: false,
      error: message
    }
  }
}
