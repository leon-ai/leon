import type { ToolRuntimeResult } from '@sdk/tool-runtime-types'

import type { CuaExecutionContext as ToolExecutionContext } from '../types'
import { COMPUTER_USE_FOCUSED_SEQUENCE_NAME } from '../action-contract'
import { prepareActionSequence } from '../computer-use-action-sequence'
import { connectDesktopPointer, getPointerEvent } from '../cua-desktop-pointer'
import { asRecord, hasText } from '../utils'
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
      !hasText(target['live_view']) || input.parameters['finish_if_verified'] ||
      input.parameters['capture_after'] === false || input.parameters['follow_new_window'] ||
      input.parameters['select'] != null || input.parameters['file_panel'] != null ||
      input.parameters['open_path'] != null) {
    throw new Error('Observe again with live=false for this operation. No input was sent.')
  }
  const { steps } = prepareActionSequence(input, input.parameters, true)
  const front = await checkSequenceWindow(context, input, target, undefined, false)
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
  } finally {
    pointer?.close()
  }
}
