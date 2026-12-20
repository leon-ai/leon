import type { CuaToolResult } from '../../types'
import { isWindowId, readPngDimensions } from '../../utils'

/**
 * The Windows driver can omit its validity flag. Only infer it from a
 * complete PNG matching the requested window and its reported dimensions.
 */
export function verifyWindowsFrame(
  state: Record<string, unknown>,
  result: CuaToolResult
): void {
  const image = result.images.at(-1)
  if (state['screenshot_frame_valid'] !== undefined ||
      !isWindowId(state['pid']) || !isWindowId(state['window_id']) ||
      image?.mimeType !== 'image/png' || result.degraded || state['degraded'] ||
      state['screenshot_error'] || state['success'] === false || state['status'] === 'error') {
    return
  }

  try {
    // The first 32 base64 characters contain the 24-byte PNG header.
    const { width, height } = readPngDimensions(Buffer.from(image.dataBase64.slice(0, 32), 'base64'))
    if (width && height && width === state['screenshot_width'] && height === state['screenshot_height']) {
      state['screenshot_frame_valid'] = true
      result.structuredJson = JSON.stringify(state)
    }
  } catch {
    // An unrecognized frame must stay unverified.
  }
}
