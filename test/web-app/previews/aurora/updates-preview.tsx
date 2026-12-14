import { useState } from 'react'

import { SidebarUpdateButton } from '@/layout/sidebar/sidebar-update-button'
import { RestartDialog } from '@/components/update-dialog/restart-dialog'
import { UpdateDialog } from '@/components/update-dialog/update-dialog'
import { DesktopSetupView, SetupPhase, type SetupState } from '@/components/desktop-setup/desktop-setup'
import { DesktopStartupView } from '@/components/desktop-setup/desktop-startup'
import { PREVIEW_UPDATE } from './release-preview'

const noop = (): void => undefined

/**
 * Uses production views with owner-controlled states, without installers,
 * background timers, credentials or release-network requests in the gallery.
 */
export default function UpdatesPreview() {
  const [open, setOpen] = useState(false)
  const [view, setView] = useState('update')
  const [stage, setStage] = useState('available')
  const [setupPhase, setSetupPhase] = useState(SetupPhase.Running)
  const [external, setExternal] = useState(false)
  const [manual, setManual] = useState(false)
  const ready = stage === 'ready'
  const restart = (): void => {
    setManual(false)
    setStage('restarting')
  }
  const setup: SetupState = { phase: setupPhase, external, service: false, logAvailable: true,
    error: setupPhase === SetupPhase.Failed ? 'I could not finish setup. My completed downloads and profiles are preserved.' : null,
    steps: [{ id: 'download', label: 'Downloading my server', phase: setupPhase === SetupPhase.Running ? SetupPhase.Running : setupPhase,
      value: 64 * 1_024 ** 2, total: 128 * 1_024 ** 2, details: ['My platform archive is selected.', 'My download can resume after an interruption.'] }] }

  return <div className="demo-stack">
    <h2>Updates</h2>
    <label>Preview <select aria-label="Update preview" value={view} onChange={(event) => {
      setOpen(false)
      setManual(false)
      setView(event.target.value)
    }}>
      <option value="update">Update Leon</option><option value="setup">Server setup</option><option value="startup">Desktop startup</option>
    </select></label>
    {view === 'update' && <>
      <div className="demo-controls">
        <label>Update state <select aria-label="Update state" value={stage} onChange={(event) => {
          if (event.target.value !== 'ready') {
            setManual(false)
          }
          setStage(event.target.value)
        }}>
          <option value="available">Available</option>
          <option value="downloading">Downloading</option>
          <option value="preparing">Preparing</option>
          <option value="ready">Ready to restart</option>
          <option value="restarting">Restarting</option>
        </select></label>
        <SidebarUpdateButton available={stage === 'available'} ready={ready}
          activity={stage === 'restarting' ? 'updating' : stage === 'downloading' || stage === 'preparing' ? stage : undefined}
          onClick={ready ? restart : () => setOpen(true)} />
      </div>
      <UpdateDialog check={PREVIEW_UPDATE} open={open} onClose={() => setOpen(false)} onAfterClose={noop}
        onUpdate={() => {
          setOpen(false)
          setManual(true)
          setStage('downloading')
        }} />
      <RestartDialog open={ready && manual} onLater={() => setManual(false)} onRestart={restart} />
    </>}
    {view === 'setup' && <>
    <h2>Server setup</h2>
    <label>Setup state <select aria-label="Setup state" value={setupPhase} onChange={(event) => setSetupPhase(event.target.value as SetupPhase)}>
      {Object.values(SetupPhase).map((value) => <option key={value}>{value}</option>)}
    </select></label>
    <label><input type="checkbox" checked={external} onChange={(event) => {
      setExternal(event.target.checked)
      setSetupPhase(SetupPhase.Complete)
    }} />Connect to an already running server</label>
    </>}
    {(view === 'setup' || view === 'startup') && <div className="desktop-startup-frame">
      {view === 'startup' ? <DesktopStartupView /> :
        <DesktopSetupView data={setup} pending={false} onStart={() => setSetupPhase(SetupPhase.Running)} onLogs={noop} />}
    </div>}
  </div>
}
