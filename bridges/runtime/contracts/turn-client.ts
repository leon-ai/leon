import { WEB_THEMES, type WebTheme } from './desktop-client.js'

export const TURN_CLIENT_TYPE_HEADER = 'x-leon-client-type'
export const TURN_CLIENT_OS_HEADER = 'x-leon-client-os'
export const TURN_CLIENT_ACCENT_HEADER = 'x-leon-client-accent'
export const TURN_CLIENT_COLOR_SCHEME_HEADER = 'x-leon-client-color-scheme'
export const DEFAULT_ARTIFACT_ACCENT_COLOR = '#1c75db'

const ACCENT_COLOR_PATTERN = /^#[0-9a-f]{6}$/i

/**
 * Accepts a resolved color suitable for embedding in a standalone artifact.
 */
export function normalizeTurnAccentColor(value: unknown): string | undefined {
  return typeof value === 'string' && ACCENT_COLOR_PATTERN.test(value)
    ? value.toLowerCase()
    : undefined
}

/**
 * A snapshot of the client palette for artifacts authored during a turn.
 */
export interface TurnAppearance {
  accentColor?: string
  colorScheme?: WebTheme
}

/**
 * Accepts resolved light and dark schemes from clients and tool arguments.
 */
export function normalizeTurnColorScheme(value: unknown): WebTheme | undefined {
  return WEB_THEMES.find((theme) => theme === value)
}

/**
 * Validates appearance across HTTP, device and tool-worker boundaries.
 */
export function normalizeTurnAppearance(
  input?: { accentColor?: unknown, colorScheme?: unknown }
): TurnAppearance {
  const accentColor = normalizeTurnAccentColor(input?.accentColor)
  const colorScheme = normalizeTurnColorScheme(input?.colorScheme)

  return {
    ...(accentColor ? { accentColor } : {}),
    ...(colorScheme ? { colorScheme } : {})
  }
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
