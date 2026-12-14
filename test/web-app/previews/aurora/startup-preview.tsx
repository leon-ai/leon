import { useState } from 'react'

import { DesktopSetupView, SetupPhase, type SetupState } from '@/components/desktop-setup/desktop-setup'
import { DesktopStartupView } from '@/components/desktop-setup/desktop-startup'

/** Exercises the compact launcher without starting a server. */
export default function StartupPreview() {
  const [setupPhase, setSetupPhase] = useState(SetupPhase.Running)
  const [external, setExternal] = useState(false)
  const setup: SetupState = { phase: setupPhase, external, service: false, logAvailable: true,
    error: setupPhase === SetupPhase.Failed ? 'I could not finish setup. My completed downloads and profiles are preserved.' : null,
    steps: [{ id: 'download', label: 'Downloading my server', phase: setupPhase === SetupPhase.Running ? SetupPhase.Running : setupPhase,
      value: 64 * 1_024 ** 2, total: 128 * 1_024 ** 2, details: ['My platform archive is selected.', 'My download can resume after an interruption.'] }] }

  return <div className="demo-stack">
    <h2>Desktop startup</h2>
    <label>Setup state <select aria-label="Setup state" value={setupPhase} onChange={(event) => setSetupPhase(event.target.value as SetupPhase)}>
      {Object.values(SetupPhase).map((value) => <option key={value}>{value}</option>)}
    </select></label>
    <label><input type="checkbox" checked={external} onChange={(event) => {
      setExternal(event.target.checked)
      setSetupPhase(SetupPhase.Complete)
    }} />Connect to an already running server</label>
    <div className="desktop-startup-frame">
      {setupPhase === SetupPhase.Complete ? <DesktopStartupView /> :
        <DesktopSetupView data={setup} pending={false} onStart={() => setSetupPhase(SetupPhase.Running)} onLogs={() => undefined} />}
    </div>
  </div>
}
