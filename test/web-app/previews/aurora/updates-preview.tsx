import { useState } from 'react'

import { Button } from '@/components/button'
import { SidebarUpdateCallout } from '@/layout/sidebar/sidebar-update-callout'
import { SidebarUpdateButton } from '@/layout/sidebar/sidebar-update-button'
import { RestartDialog } from '@/components/update-dialog/restart-dialog'
import { InstalledUpdateDialog } from '@/components/update-dialog/installed-update-dialog'
import { UpdateDialog } from '@/components/update-dialog/update-dialog'
import { PREVIEW_UPDATE } from './release-preview'

const noop = (): void => undefined

/**
 * Uses production views with owner-controlled states, without installers,
 * background timers, credentials or release-network requests in the gallery.
 */
export default function UpdatesPreview() {
  const [open, setOpen] = useState(false)
  const [installed, setInstalled] = useState(false)
  const [view, setView] = useState('automatic')
  const [stage, setStage] = useState('downloading')
  const [percent, setPercent] = useState(64)
  const [manual, setManual] = useState(false)
  const ready = stage === 'ready'
  const restart = (): void => {
    setManual(false)
    setStage('restarting')
  }

  return <div className="demo-stack">
    <h2>Updates</h2>
    <label>Preview <select aria-label="Update preview" value={view} onChange={(event) => {
      setOpen(false)
      setManual(false)
      setStage(event.target.value === 'manual' ? 'available' : 'downloading')
      setView(event.target.value)
    }}>
      <option value="automatic">Automatic download</option>
      <option value="manual">Manual update from source</option>
    </select></label>
    <div className="demo-controls">
      <label>Update state <select aria-label="Update state" value={stage} onChange={(event) => {
        if (event.target.value !== 'ready') {
          setManual(false)
        }
        setStage(event.target.value)
      }}>
        {view === 'manual' && <option value="available">Available</option>}
        <option value="downloading">Downloading</option>
        <option value="preparing">Preparing</option>
        <option value="ready">Ready to restart</option>
        <option value="restarting">Restarting</option>
      </select></label>
      {stage === 'downloading' && <label>Download progress <input type="range" min={0} max={100}
        value={percent} onChange={(event) => setPercent(event.target.valueAsNumber)} /></label>}
      <SidebarUpdateButton percent={percent} available={stage === 'available'} ready={ready}
        activity={stage === 'restarting' ? 'updating' : stage === 'downloading' || stage === 'preparing' ? stage : undefined}
        onClick={ready ? restart : () => setOpen(true)} />
      <Button variant="secondary" onClick={() => setInstalled(true)}>Preview installed release notes</Button>
    </div>
    {ready && <SidebarUpdateCallout onRestart={restart} />}
    {installed && <InstalledUpdateDialog release={PREVIEW_UPDATE.release} onShown={noop} onClose={() => setInstalled(false)} />}
    <UpdateDialog check={PREVIEW_UPDATE} open={open} onClose={() => setOpen(false)} onAfterClose={noop}
      onUpdate={() => {
        setOpen(false)
        setManual(true)
        setStage('downloading')
      }} />
    <RestartDialog open={ready && manual} onLater={() => setManual(false)} onRestart={restart} />
  </div>
}
