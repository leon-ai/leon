import { useEffect, useRef, useState } from 'react'

import { Button } from '@/components/button'
import { DesktopSetupView, SetupPhase } from '@/components/desktop-setup/desktop-setup'
import { INSTALLATION_HELP } from '../../../../server/src/core/onboarding/failure'
import { CONFIGURATION_WINDOW } from '../../../../bridges/runtime/contracts/desktop-client'
import { LINUX_DISTRIBUTIONS, type LinuxDistribution, type MachineKind } from '../../../../bridges/runtime/contracts/onboarding'
import type { ConnectionActivity } from '@/components/onboarding/machine'
import { useAnimationVisibility } from '@/hooks/use-animation-visibility'
import {
  CONFIGURATION_STEPS, ConfigurationView, type ConfigurationStep
} from '@/components/onboarding/configuration'
import { installationTasks, type SetupTask } from '@/components/onboarding/setup-plan'
import { CHECK_FAILURES, FELLOWS, IntelligencePreview } from './intelligence-preview'
import { PersonalizationPreview } from './personalization-preview'

const PREVIEW_STEP_MS = 2_400
const PREVIEW_TASK_MS = 800
const PREVIEW_TICKS = 24
// Retry from a representative stage without running the installer or touching a profile.
const INSTALL_FAILURES = {
  connection: ['Connection lost', 'download'],
  timeout: ['Request timed out', 'download'],
  download: ['Download failed', 'download'],
  archive_verification: ['Integrity check failed', 'verifying'],
  archive_extraction: ['Unpacking failed', 'extracting'],
  disk_space: ['Insufficient disk space', 'extracting'],
  runtime_provisioning: ['Runtime setup failed', 'provisioning'],
  permission: ['File access denied', 'prepare'],
  installation_locked: ['Installation locked', 'prepare'],
  registry: ['Registry unavailable', 'tools'],
  dependency_resolution: ['Incompatible dependencies', 'tools'],
  package_install: ['Package installation failed', 'tools'],
  server_startup: ['Server startup failed', 'start'],
  port_in_use: ['Port in use', 'start']
} as const satisfies Partial<Record<keyof typeof INSTALLATION_HELP, [string, ConfigurationStep]>>
type InstallFailure = keyof typeof INSTALL_FAILURES

const PROGRAMS = [
  ['node', 'node-darwin-arm64.tar.gz'], ['pnpm', 'pnpm-darwin-arm64.tar.gz'],
  ['python', 'cpython-aarch64-apple-darwin-install_only.tar.gz'], ['uv', 'uv-aarch64-apple-darwin.tar.gz'],
  ['jq', 'jq-macos-arm64']
] as const
const TASKS = {
  prepare: ['Create profile folders', 'Prepare the environment', 'Configure my settings'],
  tools: ['Set up the Python bridge', 'Create a profile token', 'Secure saved connections',
    'Create an installation ID', 'Apply profile migrations', 'Install tool dependencies',
    'Prepare tool settings', 'Set up skills', 'Index installed skills']
}

function previewTasks(step: ConfigurationStep, progress: number): SetupTask[] {
  // Emit the same sequence as Desktop: past work and one current task.
  function started<T>(items: readonly T[], task: (item: T) => Omit<SetupTask, 'phase'>): SetupTask[] {
    const current = Math.floor(progress * items.length)
    return items.slice(0, current + 1).map((item, index) => ({
      ...task(item), phase: index === current ? SetupPhase.Running : SetupPhase.Complete
    }))
  }

  if (step === 'provisioning') {
    return started(PROGRAMS, ([name, file]) => ({
      group: step, id: name, label: name, sublabel: file,
      value: (progress * PROGRAMS.length) % 1, total: 1
    }))
  }
  if (step === 'tools' || step === 'prepare') {
    return started(TASKS[step], (label) => ({ group: step, id: label, label }))
  }
  if (step === 'start') {
    return started(['Starting my server', 'Waiting for my server'], (label) => ({ id: label, label }))
  }
  const artwork = step === 'vibes'
  return installationTasks(step, [{
    id: step, label: step, ...(artwork ? { group: 'vibes' as const } : {}),
    phase: SetupPhase.Running, value: progress, total: 1,
    sublabel: artwork ? 'winter.zip' : 'leon-server-darwin-arm64.tar.gz'
  }])
}

/** Simulates startup, model setup and the introduction without touching a profile. */
export default function OnboardingPreview() {
  const animate = useAnimationVisibility()
  const [step, setStep] = useState<ConfigurationStep>(animate ? CONFIGURATION_STEPS[0].id : 'model')
  const [machine, setMachine] = useState<MachineKind>('macbook')
  const [activity, setActivity] = useState<ConnectionActivity>('choosing')
  const [phase, setPhase] = useState<'configuration' | 'personalization' | 'home'>('configuration')
  const [distribution, setDistribution] = useState<LinuxDistribution | ''>('ubuntu')
  const [count, setCount] = useState(2)
  const [suggestName, setSuggestName] = useState(true)
  const [failure, setFailure] = useState<keyof typeof CHECK_FAILURES | ''>('')
  const [installFailure, setInstallFailure] = useState<InstallFailure | ''>('')
  const [showLogs, setShowLogs] = useState(false)
  const [meetFailed, setMeetFailed] = useState(false)
  const [replay, setReplay] = useState(0)
  const [playing, setPlaying] = useState(animate)
  const [tick, setTick] = useState(0)
  const frame = useRef<HTMLDivElement>(null)
  const index = CONFIGURATION_STEPS.findIndex((item) => item.id === step)
  // Show the final tool step so the taller configuration window still demonstrates scrolling.
  const sampleProgress = step === 'tools' ? (TASKS.tools.length - 1) / TASKS.tools.length : 0.54

  // Only the gallery simulates elapsed setup time. Manual navigation stops playback.
  useEffect(() => {
    if (!playing || !animate) {
      return
    }
    const count = step === 'tools' ? TASKS.tools.length : step === 'provisioning' ? PROGRAMS.length : 1
    const duration = Math.max(PREVIEW_STEP_MS, count * PREVIEW_TASK_MS)
    const interval = window.setInterval(() => {
      setTick((value) => Math.min(value + 1, PREVIEW_TICKS - 1))
    }, duration / PREVIEW_TICKS)
    const timer = window.setTimeout(() => {
      if (step === 'model') {
        setPlaying(false)
      } else {
        setTick(0)
        setStep(CONFIGURATION_STEPS[index + 1]!.id)
      }
    }, duration)
    return () => {
      window.clearInterval(interval)
      window.clearTimeout(timer)
    }
  }, [animate, index, playing, replay, step])

  function show(next: ConfigurationStep): void {
    setPlaying(false)
    setPhase('configuration')
    setMeetFailed(false)
    setInstallFailure('')
    setShowLogs(false)
    setStep(next)
  }

  function retryInstallation(): void {
    show(step)
    setTick(0)
    setPlaying(animate)
  }

  function restart(): void {
    show(animate ? CONFIGURATION_STEPS[0].id : 'model')
    setTick(0)
    setReplay((previous) => previous + 1)
    setPlaying(animate)
    frame.current?.scrollIntoView({ block: 'center' })
  }

  return <div className="demo-stack onboarding-preview">
    <h2>Onboarding</h2>
    <div className="demo-controls">
      <label>Phase <select value={phase}
        onChange={(event) => {
          show('model')
          setPhase(event.target.value as typeof phase)
        }}>
        <option value="configuration">Configuration</option>
        <option value="personalization">Personalization</option>
        <option value="home">Home</option>
      </select></label>
      {phase === 'configuration' && <>
        <label>Computer <select value={machine} onChange={(event) => setMachine(event.target.value as MachineKind)}>
          <option value="macbook">MacBook Pro</option>
          <option value="imac">iMac</option>
          <option value="windows-laptop">Windows laptop</option>
          <option value="windows-desktop">Windows desktop</option>
          <option value="linux-laptop">Linux laptop</option>
          <option value="linux-desktop">Linux desktop</option>
          <option value="computer">Unknown</option>
        </select></label>
        {machine.startsWith('linux-') && <label>Distribution <select value={distribution}
          onChange={(event) => setDistribution(event.target.value as LinuxDistribution | '')}>
          <option value="">Other</option>
          {Object.entries(LINUX_DISTRIBUTIONS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select></label>}
        <label>Configuration step <select value={step}
          onChange={(event) => show(event.target.value as ConfigurationStep)}>
          {CONFIGURATION_STEPS.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
        </select></label>
        <Button variant="secondary" disabled={index === 0} onClick={() => show(CONFIGURATION_STEPS[index - 1]!.id)}>
          Previous step
        </Button>
        <Button variant="secondary" disabled={index === CONFIGURATION_STEPS.length - 1}
          onClick={() => show(CONFIGURATION_STEPS[index + 1]!.id)}>Next step</Button>
        <label>Installation failure <select value={installFailure} onChange={(event) => {
          const reason = event.target.value as InstallFailure | ''
          show(reason ? INSTALL_FAILURES[reason][1] : step)
          setInstallFailure(reason)
        }}>
          <option value="">None</option>
          {Object.entries(INSTALL_FAILURES).map(([reason, [label]]) =>
            <option key={reason} value={reason}>{label}</option>)}
        </select></label>
        <label>AI fellows <select value={count} onChange={(event) => {
          show('model')
          setCount(Number(event.target.value))
        }}>
          <option value="0">None</option>
          <option value="1">One</option>
          <option value="2">Multiple</option>
          <option value={FELLOWS.length}>Include a saved key</option>
        </select></label>
        <label><input type="checkbox" checked={suggestName} onChange={(event) => setSuggestName(event.target.checked)} />
          Suggest a name</label>
        {step === 'ready'
          ? <label><input type="checkbox" checked={meetFailed} onChange={(event) => setMeetFailed(event.target.checked)} />
            Show conversation startup error</label>
          : <label>Next model check <select value={failure} onChange={(event) => setFailure(event.target.value as typeof failure)}>
            <option value="">Success</option>
            {Object.entries(CHECK_FAILURES).map(([reason, label]) => <option key={reason} value={reason}>{label}</option>)}
          </select></label>}
      </>}
      <Button variant="secondary" onClick={restart}>Replay from start</Button>
    </div>
    {phase !== 'configuration' ? <PersonalizationPreview key={replay} home={phase === 'home'} suggestedName={suggestName ? 'Alex' : undefined}
      onClose={() => show('model')} onRestart={() => {
        setPhase('personalization')
        setReplay(replay + 1)
      }} />
      : <div className="configuration-preview" ref={frame} style={CONFIGURATION_WINDOW}>
        {installFailure ? <DesktopSetupView
          pending={false} onStart={retryInstallation} onLogs={() => setShowLogs(!showLogs)}
          data={{
            phase: SetupPhase.Failed, error: INSTALLATION_HELP[installFailure] ?? null,
            service: false, steps: [], logAvailable: true
          }} /> : <ConfigurationView key={replay} showMetricsNotice failed={meetFailed} step={step} machine={machine} activity={activity}
          tasks={previewTasks(step, playing && animate ? tick / PREVIEW_TICKS : sampleProgress)}
          distribution={machine.startsWith('linux-') && distribution || undefined}
          onBack={() => show('model')} onFinish={() => setPhase('personalization')}>
          {playing && animate ? null : <IntelligencePreview key={count} count={count} failure={failure || undefined} onActivity={setActivity}
            onFailure={() => setFailure('')} onReady={() => setStep('ready')} />}
        </ConfigurationView>}
      </div>}
    {showLogs && installFailure && <pre className="demo-receipt" role="log">Sample setup log · {step} · {installFailure}</pre>}
    <p className="gallery-notice">
      Preview only. Use sample data. No accounts, downloads or profile changes.
    </p>
  </div>
}
