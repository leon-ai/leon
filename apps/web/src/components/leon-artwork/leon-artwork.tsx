import { createElement, useEffect, useRef } from 'react'

import { getPublicAssetPath } from '@/config'
import { Icon } from '@/components/icon'
import { observeAnimationVisibility } from '@/utils/animation-visibility'

import './leon-artwork.sass'

const ARTWORK_PATH = getPublicAssetPath('artwork/leon-logo.js')

/**
 * Load Website 2.0's self-contained Three.js element only for visible artwork.
 * The element manages its own render loop and WebGL fallback once registered.
 */
export function LeonArtwork() {
  const element = useRef<HTMLElement>(null)

  useEffect(() => {
    if (!element.current || customElements.get('leon-logo')) {
      return
    }

    return observeAnimationVisibility(element.current, (visible) => {
      if (!visible || customElements.get('leon-logo') || document.querySelector('script[data-leon-artwork]')) {
        return
      }
      // The local standalone bundle registers its element once for the whole document.
      const script = document.createElement('script')
      script.dataset['leonArtwork'] = ''
      script.src = ARTWORK_PATH
      script.onerror = () => script.remove()
      document.head.append(script)
    })
  }, [])

  return createElement('leon-logo', { ref: element, 'aria-hidden': true },
    <Icon name="leon-logo" className="leon-artwork-fallback" />)
}
