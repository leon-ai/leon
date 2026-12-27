import { lazy, Suspense } from 'react'

import type { SetupStep } from '../../../../../bridges/runtime/contracts/desktop-setup'
import { Icon } from '@/components/icon'
import { useAnimationVisibility } from '@/hooks/use-animation-visibility'

import './desktop-startup.sass'

// Keep the activity feed out of the initial web bundle.
const StartupPlan = lazy(() => import('./startup-plan'))

/**
 * Keep the logo in place as the current startup step changes.
 */
export function DesktopStartupView({ steps }: { steps?: SetupStep[] }) {
  const animate = useAnimationVisibility()
  const pending = <div className="desktop-startup-status">Getting ready...</div>

  return <div className="desktop-startup" data-animate={animate} aria-live="polite">
    <Icon name="leon-launcher" className="desktop-startup-logo" />
    {steps?.length ? <Suspense fallback={pending}>
      <StartupPlan steps={steps} />
    </Suspense> : pending}
  </div>
}
