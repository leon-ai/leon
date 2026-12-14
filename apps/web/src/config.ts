import { version } from '../../../package.json'

declare const LEON_BUILD_VERSION_LABEL: string

/**
 * Keeps the installed web app's version aligned with the root release manifest.
 */
export const LEON_VERSION = version

export const LEON_DISPLAY_VERSION = typeof LEON_BUILD_VERSION_LABEL === 'string' ? LEON_BUILD_VERSION_LABEL : LEON_VERSION

/**
 * Development uses Vite's same-origin API proxy, preserving profile cookies.
 */
export const LEON_SERVER_URL = ''

export const TELEMETRY_GUIDE = 'https://github.com/leon-ai/leon/blob/develop/docs/reference/TELEMETRY.md'

/**
 * Resolve a public asset against Vite's development or production base path.
 */
export function getPublicAssetPath(assetPath: string): string {
  const relativeAssetPath = assetPath.startsWith('/')
    ? assetPath.slice(1)
    : assetPath

  return `${import.meta.env.BASE_URL}${relativeAssetPath}`
}
