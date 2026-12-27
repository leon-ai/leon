export const DESKTOP_SCHEME = 'leon'
export const SETUP_SCHEME = 'leon-setup'
export const DESKTOP_SIGN_IN_HEADER = 'x-leon-desktop-sign-in'

/**
 * Browser returns can only activate Leon. Never navigate to a caller-supplied URL.
 */
export function desktopSignInURL(scheme) {
  if (scheme === DESKTOP_SCHEME || scheme === SETUP_SCHEME) {
    return `${scheme}://sign-in-return`
  }

  return undefined
}
