import type { ComputerUseImageDimensions, CuaToolResult } from './types'

const PNG_HEADER = Buffer.from('89504e470d0a1a0a', 'hex')
const WINDOW_SHARING_INDICATOR_KIND = 'window_sharing_indicator'

/**
 * Cua identifies processes and windows with positive integer IDs.
 */
export function isWindowId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

/**
 * Wayland can reject the pixels while AT-SPI still identifies the exact window.
 * An application-wide tree or an empty search cannot replace a screenshot.
 */
export function hasWindowTree(
  state: Record<string, unknown> | null,
  parameters: Record<string, unknown>
): boolean {
  if (!state || state['degraded'] === true || state['refusal'] ||
      state['success'] === false || state['status'] === 'error') {
    return false
  }
  if (!isWindowId(state['pid']) || state['pid'] !== parameters['pid'] ||
      !isWindowId(state['window_id']) || state['window_id'] !== parameters['window_id']) {
    return false
  }

  const count = state['returned_element_count'] ?? state['element_count']

  return hasText(state['snapshot_id']) &&
    (hasText(state['tree_markdown']) || hasText(state['tree_diff']) ||
      (process.platform === 'linux' && parameters['tree_format'] === 'elements' && Array.isArray(state['elements']) &&
        state['elements'].length === count)) &&
    typeof count === 'number' && count > 0
}

/** Read the pixel dimensions from the PNG header without decoding the image. */
export function readPngDimensions(image: Buffer): ComputerUseImageDimensions {
  if (image.length < 24 || !image.subarray(0, PNG_HEADER.length).equals(PNG_HEADER)) {
    throw new Error('Capture is not a PNG image.')
  }

  return { width: image.readUInt32BE(16), height: image.readUInt32BE(20) }
}

/**
 * Groups processes belonging to one registered launcher without conflating
 * distinct installations that share a display name.
 */
export function getApplicationIdentity(app: Record<string, unknown>): string {
  return JSON.stringify([app['name'], app['bundle_id'], app['launch_path']])
}

/**
 * Returns candidates for app window selection. macOS also lists capture
 * indicators owned by the app, which have their own window IDs.
 */
export function getApplicationWindows(windows: unknown): Record<string, unknown>[] {
  if (!Array.isArray(windows)) {
    return []
  }

  return windows.map(asRecord).filter((window): window is Record<string, unknown> =>
    window !== null && window['kind'] !== WINDOW_SHARING_INDICATOR_KIND
  )
}

/**
 * Cua also exposes informational activation codes in its errorCode field.
 */
export function hasCuaError(result: CuaToolResult): boolean {
  if (result.isError) return true
  if (!result.errorCode) return false
  const output = parseJsonRecord(result.structuredJson) || parseJsonRecord(result.rawJson)
  return output?.['activated'] !== true && output?.['success'] !== true
}

export function hasText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

/**
 * Returns a plain object view when the input is a JSON record.
 */
export function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/**
 * Parses one optional JSON object without throwing into tool execution.
 */
export function parseJsonRecord(
  value?: string
): Record<string, unknown> | null {
  if (!value) {
    return null
  }

  try {
    return asRecord(JSON.parse(value))
  } catch {
    return null
  }
}

/**
 * Exclude minimized windows and overlays from application targeting.
 */
export function isVisibleWindow(window: Record<string, unknown>): boolean {
  return window['is_on_screen'] === true && window['minimized'] !== true &&
    window['on_current_space'] !== false && (window['layer'] === undefined || window['layer'] === 0)
}

/**
 * Selects an exact visible window only when its front position is unambiguous.
 */
export function getFrontWindow(windows: Record<string, unknown>[]): Record<string, unknown> | undefined {
  if (windows.length < 2) {
    return windows[0]
  }
  if (windows.some((window) => !Number.isSafeInteger(window['z_index']))) {
    return undefined
  }
  const [front, next] = windows.toSorted((left, right) => Number(right['z_index']) - Number(left['z_index']))
  return front?.['z_index'] === next?.['z_index'] ? undefined : front
}
