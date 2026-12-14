import { lazy, Suspense } from 'react'

import { Button } from '@/components/button'
import { ScrollContainer } from '@/components/scroll-container'
import { SetupPhase, type SetupState } from '../../../../../bridges/runtime/contracts/desktop-setup'
import { DesktopStartupView } from './desktop-startup'

import './desktop-setup.sass'

export { SetupPhase, type SetupState } from '../../../../../bridges/runtime/contracts/desktop-setup'

const FirstInstall = lazy(() => import('../onboarding/configuration').then(({ FirstInstall }) => ({
  default: FirstInstall
})))

interface DesktopSetupViewProps {
  data: SetupState
  pending: boolean
  error?: string | null
  onStart: () => void
  onLogs: () => void
}

/**
 * Keep startup read-only and offer recovery controls if the server stops.
 */
export function DesktopSetupView({ data, pending, error, onStart, onLogs }: DesktopSetupViewProps) {
  const failed = data.phase === SetupPhase.Failed
  const message = error ?? data.error

  // Profile preparation can report a more specific step inside a running parent.
  const current = data.steps.findLast((step) => step.phase === SetupPhase.Running)

  if (data.firstRun && (data.phase === SetupPhase.Idle || data.phase === SetupPhase.Running)) {
    return <main className="setup">
      <Suspense fallback={<DesktopStartupView status={current?.label} />}>
        <FirstInstall data={data} machine={data.firstRun} />
      </Suspense>
    </main>
  }

  return <main className="setup" aria-label="Starting Leon">
    {data.phase === SetupPhase.Running || data.phase === SetupPhase.Complete ?
      <DesktopStartupView status={current?.label} /> : <>
      <ScrollContainer className="setup-content">
        <h1>{failed ? 'I couldn’t finish setup' :
          data.phase === SetupPhase.Cancelled ? 'I stopped setup' : 'My server is stopped'}</h1>
        {message && <p role="alert">{message}</p>}
      </ScrollContainer>
      <div className="setup-actions">
        {failed && data.logAvailable && <Button size="sm" onClick={onLogs}>Open server logs</Button>}
        <Button size="sm" variant="primary" disabled={pending} onClick={onStart}>Retry setup</Button>
      </div>
    </>}
  </main>
}
