export const TURN_CLIENT_TYPE_HEADER = 'x-leon-client-type'
export const TURN_CLIENT_OS_HEADER = 'x-leon-client-os'
export const TURN_CLIENT_ACCENT_HEADER = 'x-leon-client-accent'

const ACCENT_COLOR_PATTERN = /^#[0-9a-f]{6}$/i

/**
 * Accepts a resolved color suitable for embedding in a standalone artifact.
 */
export function normalizeTurnAccentColor(value: unknown): string | undefined {
  return typeof value === 'string' && ACCENT_COLOR_PATTERN.test(value)
    ? value.toLowerCase()
    : undefined
}

export enum TurnClientType {
  Web = 'web',
  Desktop = 'desktop',
  Mobile = 'mobile',
  Other = 'other',
  Unknown = 'unknown'
}

export enum TurnClientOS {
  Windows = 'windows',
  MacOS = 'macos',
  Linux = 'linux',
  IOS = 'ios',
  Android = 'android',
  ChromeOS = 'chromeos',
  Other = 'other',
  Unknown = 'unknown'
}

export interface TurnClient {
  type: TurnClientType
  os: TurnClientOS
}
