import { randomUUID } from 'node:crypto'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'

import type { ToolRuntimeResult } from '@sdk/tool-runtime-types'
import type { CuaExecutionContext } from '../types'
import type { ComputerUseArtifactStore } from '../computer-use-artifact-store'
import type { SequenceStep } from '../computer-use-action-sequence'
import {
  COMPUTER_USE_MODEL_OUTPUT_MAX_CHARS, CUA_TELEMETRY_ENABLED_ENV,
  CUA_DISABLE_A11Y_ADVERTISE_ENV, CUA_X11_UINPUT_SAFETY_ENV, CUA_WINDOW_CHANGE_TIMEOUT_ENV
} from '../constants'
import { LIVE_INPUT_NOT_SENT } from '../action-contract'
import { getVisualTransformKey } from '../computer-use-coordinate-mapper'
import { asRecord, hasText, readPngDimensions } from '../utils'
import { isCuaWaylandSession, WAYLAND_ENV } from './cua-desktop-setup'
import { MacLiveTransport } from './macos/live'

const WAYLAND_SOURCE = 'Mutter'
const PREVIEW_RESOURCE = 'cua://live/preview'
const LIVE_META = 'ai.cua/live'
const BATCH_PACING_ENV = 'CUA_DRIVER_BATCH_PACING'
const MAX_MESSAGE_BYTES = 10 * 1_024 * 1_024
/** Raised only during translation, before dispatching any Live input. */
export class UnsupportedLiveActionError extends Error {
  public constructor() {
    super('Use observe with live=false for this action. No input was sent.')
  }
}

/**
 * Translate only inputs with the same semantics in both protocols. Never
 * drop a modifier, a precondition, or a replacement mode from a batch.
 */
function liveAction(step: SequenceStep): Record<string, unknown> {
  const { action, parameters, ...checks } = step
  const { target, name, row, ...args } = parameters
  if (!target || Object.values(checks).some((value) => value !== undefined) ||
      (name != null && !hasText(name))) {
    throw new UnsupportedLiveActionError()
  }

  // Live indices belong to the current view, never to an SDK snapshot.
  const control = hasText(name) ? { name } : row != null ? { row } : null

  const fields = Object.keys(args).length
  if (action === 'click') {
    if (control && !fields) {
      return { click: control }
    }
    if (!control && fields === 2 && Number.isInteger(args['x']) && Number.isInteger(args['y'])) {
      return { click: { point: [args['x'], args['y']] } }
    }
  }
  if (fields === 1) {
    if (action === 'set_value' && control && typeof args['value'] === 'string') {
      return { set: { ...control, value: args['value'] } }
    }
    if (action === 'type_text' && typeof args['text'] === 'string') {
      return control ? { type: { ...control, value: args['text'] } } : { insert: args['text'] }
    }
    if (action === 'press_key' && !control && hasText(args['key'])) {
      return { key: args['key'] === 'return' ? 'enter' : args['key'] }
    }
  }
  throw new UnsupportedLiveActionError()
}

/**
 * A single process-locked, turn-based window watcher. The worker serializes
 * calls and retires this connection on any change of context or native input.
 */
export class CuaLive {
  private readonly client = new Client({ name: 'leon-cua', version: '1.0.0' })
  private readonly wayland = isCuaWaylandSession(process.platform, process.env)
  private view?: number
  public frame?: { key: string, longEdge: number, width: number, height: number }
  public refusedPoint = false
  private handle: string | undefined

  public constructor(
    private readonly binary: string,
    private readonly profile: string,
    private readonly conversation: string,
    private readonly pid: number,
    private readonly windowId: number,
    private readonly artifacts: ComputerUseArtifactStore
  ) {}

  /** Begin observation only after Leon has resolved a visible foreground window. */
  public async observe(input: CuaExecutionContext): Promise<ToolRuntimeResult> {
    // Keep the native driver's safety settings without passing the full
    // worker environment (including credentials) to a subprocess.
    const env: Record<string, string> = {}
    for (const key of [
      CUA_TELEMETRY_ENABLED_ENV, CUA_DISABLE_A11Y_ADVERTISE_ENV, CUA_X11_UINPUT_SAFETY_ENV,
      CUA_WINDOW_CHANGE_TIMEOUT_ENV, BATCH_PACING_ENV, 'DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR',
      'DBUS_SESSION_BUS_ADDRESS', 'WAYLAND_DISPLAY', 'XDG_SESSION_TYPE', 'XDG_CURRENT_DESKTOP', WAYLAND_ENV
    ]) {
      const value = process.env[key]
      if (value !== undefined) {
        env[key] = value
      }
    }
    // Let Cua pace intermediate actions within its focus lease. Single
    // actions and the end of a batch still use the full settling budget.
    const args = ['mcp', '--pid', String(this.pid), '--foreground']
    const transport = process.platform === 'darwin'
      ? new MacLiveTransport(this.binary, args, env, MAX_MESSAGE_BYTES)
      : new StdioClientTransport({ command: this.binary, args, env, maxBufferSize: MAX_MESSAGE_BYTES })
    await this.client.connect(transport, input.signal ? { signal: input.signal } : {})
    const observation = await this.turn(input, [])

    if (this.wayland) {
      // The driver reads changed frames only while the preview has a subscriber.
      await this.client.subscribeResource(
        { uri: PREVIEW_RESOURCE },
        input.signal ? { signal: input.signal } : {}
      )
    }
    return observation
  }

  /** Identify a continuation even when the caller omitted the view handle. */
  public matches(input: CuaExecutionContext, target: Record<string, unknown>): boolean {
    return input.profileName === this.profile && input.conversationSessionId === this.conversation &&
      target['kind'] === 'window' && target['pid'] === this.pid && target['window_id'] === this.windowId
  }

  /** Validate ownership before exchanging a Live view for a native observation. */
  public ownsView(input: CuaExecutionContext, target: Record<string, unknown>): boolean {
    return !!this.handle && target['live_view'] === this.handle && this.matches(input, target) &&
      target['display_id'] == null
  }

  /** Consume the exact returned view once, even if transport fails after dispatch. */
  public async act(
    input: CuaExecutionContext,
    target: Record<string, unknown>,
    steps: SequenceStep[]
  ): Promise<ToolRuntimeResult> {
    if (!this.ownsView(input, target) ||
        steps.some((step) => step.parameters['target'] !== target)) {
      throw new Error('The live view expired or belongs to another window. Observe again. No input was sent.')
    }
    this.handle = undefined
    return this.turn(input, steps)
  }

  private async turn(input: CuaExecutionContext, steps: SequenceStep[]): Promise<ToolRuntimeResult> {
    const actions = steps.map(liveAction)
    input.signal?.throwIfAborted()
    const result = await this.client.callTool({
      name: 'computer',
      arguments: actions.length ? { view: this.view, actions } : { window: this.windowId, query: input.parameters['query'] }
    }, input.signal ? { signal: input.signal } : {}).catch((error: unknown) => {
      if (actions.length) {
        throw new Error('Live input may have run. Inspect the window before retrying.', { cause: error })
      }
      throw error
    })
    const meta = asRecord(result['_meta']?.[LIVE_META])
    const view = meta?.['view']
    const completed = meta?.['completed']
    const sameWindow = meta?.['window'] === this.windowId
    const ok = !result.isError && !meta?.['missing_receipt'] && completed === steps.length
    const images = result.content.flatMap((item) => item.type === 'image'
      ? [{ mimeType: item.mimeType, dataBase64: item.data }] : [])
    const text = result.content.flatMap((item) => item.type === 'text' ? [item.text] : []).join('\n')

    if (this.wayland && meta?.['source'] !== WAYLAND_SOURCE) {
      if (actions.length && meta?.['attempted'] === 0 && meta['missing_receipt'] === false) {
        throw new Error('The GNOME window watch ended. Observe again. No input was sent.')
      }
      throw new Error(actions.length
        ? 'The GNOME window watch ended. Inspect the window before retrying input.'
        : 'Native GNOME window observation is unavailable.')
    }
    if (!sameWindow || typeof view !== 'number' || !Number.isSafeInteger(view) || !images.length ||
        (!steps.length && !ok)) {
      throw new Error(actions.length
        ? 'Live input may have changed the window. Observe again before continuing.'
        : 'Live observation could not verify the requested window.')
    }
    const evidence = await this.artifacts.persistImages(input, 'get_window_state', null, { images })
    // Numeric driver IDs restart at one on each connection. Expose an opaque
    // handle so even a fresh worker cannot accept an old view for the same PID.
    this.handle = randomUUID()
    this.view = view
    const captureTarget = { kind: 'window', pid: this.pid, window_id: this.windowId, live_view: this.handle }
    const image = images.at(-1)
    if (image?.mimeType === 'image/png') {
      const { width, height } = readPngDimensions(Buffer.from(image.dataBase64.slice(0, 32), 'base64'))
      this.frame = { key: getVisualTransformKey(input, captureTarget), longEdge: Math.max(width, height), width, height }
    }
    const state = {
      // Leon can continue from the verified pixels. Live rows are scoped
      // to this view and never constitute a complete SDK accessibility tree.
      pid: this.pid, window_id: this.windowId,
      visual_state_id: evidence.visualStateId, screenshot_frame_valid: true, elements_complete: false,
      capture_target: captureTarget, source: meta?.['source'],
      guidance: 'Copy capture_target including live_view into act.target. Use a live row, exact name, or focus={x,y} with optional steps=[{text:"…"}]. For shortcuts, modified keys, drags, dialogs or custom capture options, observe with live=false first.',
      text: text.slice(0, COMPUTER_USE_MODEL_OUTPUT_MAX_CHARS)
    }
    // Only a complete receipt with zero attempts rules out partial delivery.
    const notSent = !ok && completed === 0 && meta?.['attempted'] === 0 && meta['missing_receipt'] === false
    const first = steps[0]
    this.refusedPoint = notSent && first?.action === 'click' && first.parameters['x'] !== undefined
    const message = ok ? 'Live view updated.' : notSent
      ? 'No input was sent. Inspect the new frame. Use its current target or observe with live=false for changing content.'
      : 'Live input stopped. Check completed steps before continuing.'
    return {
      success: ok, message,
      output: {
        capture_target: captureTarget,
        ...(steps.length ? {
          ...(notSent ? { effect: 'not_sent', error_code: LIVE_INPUT_NOT_SENT } : {}),
          planned_action_count: steps.length, completed_action_count: completed,
          attempted_action_count: meta?.['attempted'], missing_receipt: meta?.['missing_receipt'],
          steps: steps.map((step, index) => ({
            action: step.action, success: typeof completed === 'number' && index < completed,
            ...(notSent && index > 0 ? { skipped: true } : {})
          })),
          post_action_state: state
        } : { result: state }),
        artifacts: evidence.artifacts
      },
      modelFiles: evidence.modelFiles
    }
  }

  /** Closing stdio releases the native capture subscription and invalidates all views. */
  public async close(): Promise<void> {
    this.handle = undefined
    await this.client.close()
  }
}
