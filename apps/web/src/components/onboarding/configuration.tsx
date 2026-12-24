import type { ReactNode } from 'react'

import { Steps } from '../../../../../aurora/src/v2/components/steps'
import { TELEMETRY_GUIDE } from '@/config'
import { Button } from '@/components/button'
import type { LinuxDistribution, MachineKind } from '../../../../../bridges/runtime/contracts/onboarding'
import type { SetupState } from '../../../../../bridges/runtime/contracts/desktop-setup'
import { installationTasks, SetupPlan, type SetupTask } from './setup-plan'
import { Machine, type ConnectionActivity } from './machine'

import './configuration.sass'

export const CONFIGURATION_STEPS = [
  { id: 'download', label: 'Server', message: 'I’m downloading my server...' },
  { id: 'verifying', label: 'Verification', message: 'I’m checking the download...' },
  { id: 'extracting', label: 'Unpacking', message: 'I’m unpacking my server...' },
  { id: 'provisioning', label: 'Runtimes', message: 'I’m getting the programs I need...' },
  { id: 'prepare', label: 'Profile', message: 'I’m setting myself up on your computer...' },
  { id: 'vibes', label: 'Vibes', message: 'I’m getting the artwork for your space...' },
  { id: 'tools', label: 'Tools and skills', message: 'I’m preparing my tools and skills...' },
  { id: 'start', label: 'Startup', message: 'I’m starting my server...' },
  { id: 'model', label: 'Intelligence' },
  { id: 'ready', label: 'Ready' }
] as const

export type ConfigurationStep = typeof CONFIGURATION_STEPS[number]['id']

interface ConfigurationProps {
  showMetricsNotice?: boolean
  tasks?: SetupTask[]
  busy?: boolean
  failed?: boolean
  machine: MachineKind
  distribution?: LinuxDistribution | undefined
  activity: ConnectionActivity
  step: ConfigurationStep
  children?: ReactNode
  onBack?: () => void
  onFinish?: () => void
}

/** Keep the last real installer milestone visible while its substeps report finer details. */
export function FirstInstall({ data, machine }: {
  data: SetupState
  machine: NonNullable<SetupState['firstRun']>
}) {
  const milestone = CONFIGURATION_STEPS.findLast((step) =>
    // The host also calls its server readiness probe "ready". Only the model flow can finish configuration.
    'message' in step && data.steps.some((item) => item.id === step.id)
  )
  const step = milestone?.id === 'prepare' && data.preparing ? data.preparing : milestone?.id ?? 'download'

  return <ConfigurationView machine={machine.machine} distribution={machine.distribution}
    step={step} tasks={installationTasks(step, data.steps)} activity="checking" />
}

/** Shows first-run progress and leaves connection details to the selected provider. */
export function ConfigurationView({
  step, machine, distribution, activity, showMetricsNotice, tasks, children, onBack, onFinish, busy, failed
}: ConfigurationProps) {
  const current = CONFIGURATION_STEPS.find((item) => item.id === step)!
  const panel = step === 'model' && !children ? 'discovery' : step

  return <section className="configuration" aria-label="Configuration">
    <Steps label="Configuration steps" steps={CONFIGURATION_STEPS} current={step} complete={step === 'ready'} />
    <div className="configuration-body">
      <Machine kind={machine} distribution={distribution} step={step} activity={panel === 'discovery' ? 'discovery' : activity} />
      <div className="configuration-panel" key={panel}>
        {'message' in current ? <>
          <h2 role="status">{current.message}</h2>
          {tasks && tasks.length > 0 && <SetupPlan tasks={tasks} />}
        </> : step === 'model'
          ? children ?? <h2 role="status">I’m looking for AI apps you already use...</h2> : <>
          <h2>I’m ready to meet you.</h2>
          {showMetricsNotice && <p className="configuration-notice">
            I share anonymous setup and usage statistics to help spot problems and improve reliability. I never include your messages, files or API keys.{' '}
            <a className="inline-link" href={TELEMETRY_GUIDE} target="_blank" rel="noreferrer">Learn more</a>
          </p>}
          {failed && <p role="alert">I couldn’t start our conversation. Try again or go back to change the connection.</p>}
          {onFinish && onBack && <div className="configuration-actions">
            <Button disabled={Boolean(busy)} onClick={onBack}>Back</Button>
            <Button disabled={Boolean(busy)} variant="primary" onClick={onFinish}>Meet Leon</Button>
          </div>}
        </>}
      </div>
    </div>
  </section>
}
