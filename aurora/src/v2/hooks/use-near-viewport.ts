import { useEffect, useRef, useState, type RefObject } from 'react'

const PRELOAD_MARGIN = '200px'

/**
 * Defers optional media work until a mounted element approaches the viewport.
 * Media loads once by default. Resource-heavy views can keep tracking proximity
 * to release resources while offscreen.
 */
export function useNearViewport<T extends HTMLElement>({ once = true } = {}): {
  ref: RefObject<T | null>
  visible: boolean
} {
  const ref = useRef<T>(null)
  const [visible, setVisible] = useState(false)

  useEffect(() => {
    if (!ref.current) {
      return undefined
    }
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true)
      return undefined
    }

    const observer = new IntersectionObserver(([entry]) => {
      setVisible(Boolean(entry?.isIntersecting))
      if (once && entry?.isIntersecting) {
        observer.disconnect()
      }
    }, { rootMargin: PRELOAD_MARGIN })
    observer.observe(ref.current)

    return (): void => observer.disconnect()
  }, [once])

  return { ref, visible }
}
