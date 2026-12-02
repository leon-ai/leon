import { useSyncExternalStore } from 'react'

const MOBILE_LAYOUT_QUERY = '(max-width: 960px)'
export const COARSE_POINTER_QUERY = '(pointer: coarse)'

function isMobileLayout(): boolean {
  return window.matchMedia(MOBILE_LAYOUT_QUERY).matches
}

function subscribe(onChange: () => void): () => void {
  const media = window.matchMedia(MOBILE_LAYOUT_QUERY)
  media.addEventListener('change', onChange)
  return () => media.removeEventListener('change', onChange)
}

/**
 * Keeps drawer behavior in step with the responsive app shell.
 */
export function useMobileLayout(): boolean {
  return useSyncExternalStore(subscribe, isMobileLayout)
}
