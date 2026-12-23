import type { ToolRuntimeResult } from '@sdk/tool-runtime-types'

import type { CuaExecutionContext as ToolExecutionContext } from '../types'
import { UnsupportedLiveActionError } from '../cua/cua-live'
import { COMPUTER_USE_FOCUSED_SEQUENCE_NAME, LIVE_INPUT_NOT_SENT } from '../action-contract'
import { prepareActionSequence } from '../computer-use-action-sequence'
import { connectDesktopPointer, getPointerEvent } from '../cua-desktop-pointer'
import { asRecord } from '../utils'
import type { RuntimeContext } from './cua-runtime-context'
import { verifyPointerBounds, refreshRefusedWindow, checkSequenceWindow } from './cua-runtime-windows'

/**
 * Keep Live edits tied to the watched frame. A stale or missing view must
 * never fall through to ordinary native input.
 */
export async function executeLiveSequence(
  context: RuntimeContext,
  input: ToolExecutionContext,
  target: Record<string, unknown>
): Promise<ToolRuntimeResult> {
  const { live } = context.state
  if (input.functionName !== COMPUTER_USE_FOCUSED_SEQUENCE_NAME || !live ||
      !live.ownsView(input, target) || input.parameters['capture_after'] === false) {
    throw new Error('Observe again with live=false for this operation. No input was sent.')
  }
  const unsupported = input.parameters['finish_if_verified'] || input.parameters['follow_new_window'] ||
    input.parameters['select'] != null || input.parameters['file_panel'] != null ||
    input.parameters['open_path'] != null
  const front = await checkSequenceWindow(context, input, target, undefined, false)
  // Return fresh evidence only for a known pre-dispatch refusal. The caller
  // must choose a new action against the new target, never replay the batch.
  const refresh = (): Promise<ToolRuntimeResult> => refreshRefusedWindow(context, input, target, {
    success: false,
    message: 'No input was sent.',
    output: { effect: 'not_sent', error_code: LIVE_INPUT_NOT_SENT, completed_action_count: 0 }
  })
  if (unsupported) {
    if (process.platform === 'darwin') return refresh()
    throw new UnsupportedLiveActionError()
  }
  const { steps } = prepareActionSequence(input, input.parameters, true)
  const frame = live.frame
  const previousRefusal = live.refusedPoint
  // Only macOS Live has no native overlay. Project from the original
  // image before delivery, while this live view still owns the frame.
  const first = steps[0]
  const event = process.platform === 'darwin' && first?.action === 'click' &&
    frame && context.activityOverlayResolver(input)
    ? getPointerEvent('click', first.parameters, frame, asRecord(front['bounds'])) : undefined
  const pointer = event ? await connectDesktopPointer(input) : undefined
  try {
    if (event && pointer) {
      await pointer.move(event)
      const current = await checkSequenceWindow(context, input, target, undefined, false)
      verifyPointerBounds(asRecord(front['bounds']), asRecord(current['bounds']))
    }
    const receipt = await live.act(input, target, steps)
    if (receipt.success) {
      await pointer?.finish()
    }
    if (previousRefusal && live.refusedPoint) {
      return await refreshRefusedWindow(context, input, target, receipt)
    }
    return receipt
  } catch (error) {
    if (process.platform === 'darwin' && error instanceof UnsupportedLiveActionError) return await refresh()
    throw error
  } finally {
    pointer?.close()
  }
}
