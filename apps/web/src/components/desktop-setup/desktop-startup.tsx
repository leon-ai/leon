import { Icon } from '@/components/icon'
import { useAnimationVisibility } from '@/hooks/use-animation-visibility'

import './desktop-startup.sass'

/**
 * Keep the logo in place as the current startup step changes.
 */
export function DesktopStartupView({ status = 'I’m getting ready…' }: { status?: string | undefined }) {
  const animate = useAnimationVisibility()

  return <div className="desktop-startup" data-animate={animate}>
    <Icon name="leon-logo" className="desktop-startup-logo" />
    <div className="desktop-startup-status" role="status">{status}</div>
  </div>
}
