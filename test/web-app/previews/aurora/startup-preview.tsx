import { useEffect, useState } from 'react'

import { Button } from '@/components/button'
import { DesktopSetupView, SetupPhase, type SetupState } from '@/components/desktop-setup/desktop-setup'
import { useAnimationVisibility } from '@/hooks/use-animation-visibility'

const STEPS = [
  { id: 'release', label: 'Finding my server...' },
  { id: 'download', label: 'Downloading server...', file: 'server.tar.gz' },
  { id: 'verifying', label: 'Verifying my server...' },
  { id: 'extracting', label: 'Unpacking my server...' },
  { id: 'python', label: 'Downloading Python...', file: 'python.tar.gz', program: 'python' },
  { id: 'install', label: 'Installing Python...', program: 'python' },
  { id: 'tools', label: 'Checking my tools and skills...' },
  { id: 'start', label: 'Starting my server...' }
]
const STEP_MS = 1_800
const DOWNLOAD_TICKS = 40
const TICK_MS = 100

/** Exercises the compact launcher without starting a server. */
export default function StartupPreview() {
  const animate = useAnimationVisibility()
  const [setupPhase, setSetupPhase] = useState(SetupPhase.Running)
  const [index, setIndex] = useState(1)
  const [tick, setTick] = useState(0)
  const [playing, setPlaying] = useState(animate)
  const [external, setExternal] = useState(false)
  const step = STEPS[index]!

  // Desktop updates a binary's existing row when installation starts.
  const steps: SetupState['steps'] = []
  for (const item of STEPS.slice(0, index + 1)) {
    if (item.program && item.file && item !== step) {
      continue
    }
    steps.push({
      id: item.program ? `binary:${item.program}` : item.id,
      label: item.program ?? item.label,
      phase: item === step ? SetupPhase.Running : SetupPhase.Complete,
      details: [],
      ...(item.program && { group: 'provisioning' }),
      ...(item.file && { sublabel: item.file, value: playing ? tick : DOWNLOAD_TICKS / 2, total: DOWNLOAD_TICKS })
    })
  }
  const setup: SetupState = { phase: setupPhase, external, service: false, logAvailable: true,
    steps: setupPhase === SetupPhase.Running ? steps : [],
    error: setupPhase === SetupPhase.Failed ? 'I could not finish setup. My completed downloads and profiles are preserved.' : null }

  useEffect(() => {
    if (!playing || !animate || setupPhase !== SetupPhase.Running) {
      return
    }

    const downloading = step.file && tick < DOWNLOAD_TICKS
    const timer = window.setTimeout(() => {
      if (downloading) {
        setTick(tick + 1)
      } else if (index === STEPS.length - 1) {
        setPlaying(false)
      } else {
        setTick(0)
        setIndex(index + 1)
      }
    }, step.file ? TICK_MS : STEP_MS)

    return () => window.clearTimeout(timer)
  }, [animate, index, playing, setupPhase, step.file, tick])

  function replay(): void {
    setExternal(false)
    setSetupPhase(SetupPhase.Running)
    setIndex(0)
    setTick(0)
    setPlaying(animate)
  }

  return <div className="demo-stack">
    <h2>Desktop startup</h2>
    <div className="demo-controls">
      <label>Setup state <select aria-label="Setup state" value={setupPhase} onChange={(event) => {
        setExternal(false)
        setSetupPhase(event.target.value as SetupPhase)
      }}>
        {Object.values(SetupPhase).map((value) => <option key={value}>{value}</option>)}
      </select></label>
      {setupPhase === SetupPhase.Running && <label>Startup step <select value={step.id} onChange={(event) => {
        setPlaying(false)
        setIndex(STEPS.findIndex(({ id }) => id === event.target.value))
      }}>
        {STEPS.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
      </select></label>}
      <label><input type="checkbox" checked={external} onChange={(event) => {
        setExternal(event.target.checked)
        setSetupPhase(event.target.checked ? SetupPhase.Complete : SetupPhase.Running)
      }} />Connect to an already running server</label>
      <Button variant="secondary" onClick={replay}>Replay from start</Button>
    </div>
    <div className="desktop-startup-frame">
      <DesktopSetupView data={setup} pending={false} onStart={replay} onLogs={() => undefined} />
    </div>
  </div>
}
