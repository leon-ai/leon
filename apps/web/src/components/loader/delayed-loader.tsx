import { useEffect, useState, type ComponentProps } from 'react'

import { Loader } from '../../../../../aurora/src/v2/components/loader/loader'

const LOADER_DELAY_MS = 150

/**
 * Skip transient loading announcements without delaying content or errors.
 */
export function DelayedLoader(props: ComponentProps<typeof Loader>) {
  const [visible, setVisible] = useState(false)

  useEffect(() => {
    const timer = window.setTimeout(() => setVisible(true), LOADER_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [])

  return visible ? <Loader {...props} /> : null
}
