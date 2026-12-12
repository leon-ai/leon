import type { CuaToolResult } from './types'

export { isComputerUseEffectUncertain } from './action-contract'

const WINDOW_SHARING_INDICATOR_KIND = 'window_sharing_indicator'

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
