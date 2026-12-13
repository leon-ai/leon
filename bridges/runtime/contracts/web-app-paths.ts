export const PREVIOUS_WEB_APP_PATH = '/web-app'

const SERVICE_PATHS = new Set(['api', '__desktop', 'socket.io'])

/**
 * Keep service endpoints out of frontend fallbacks and Desktop navigation.
 */
export function isWebAppPath(pathname: string): boolean {
  const segment = pathname.split('/', 2)[1]

  return pathname.startsWith('/') && !pathname.startsWith('//') && !pathname.startsWith('/\\') &&
    !SERVICE_PATHS.has(segment ?? '')
}

/**
 * Preserve bookmarked paths and queries without redirecting to another origin.
 */
export function webAppRedirect(url: string): string | null {
  const pathname = url.split('?')[0] ?? ''
  if (pathname !== PREVIOUS_WEB_APP_PATH && !pathname.startsWith(`${PREVIOUS_WEB_APP_PATH}/`)) {
    return null
  }

  const target = pathname.slice(PREVIOUS_WEB_APP_PATH.length) || '/'

  return isWebAppPath(target) ? target + url.slice(pathname.length) : '/'
}
