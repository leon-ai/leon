import { useEffect } from 'react'

import { Dialog } from '@/components/dialog'
import { Button } from '@/components/button'
import { Callout } from '@/components/callout/callout'
import type { DesktopUpdateSnapshot, InstalledRelease, UpdateCheck } from '../../../../../bridges/runtime/contracts/updates'
import { UpdateReleaseNotes } from './update-release-notes'

import './update-dialog.sass'

interface UpdateDialogProps {
  check: UpdateCheck | null
  open: boolean
  desktop?: DesktopUpdateSnapshot | null | undefined
  onClose: () => void
  onAfterClose: () => void
  onUpdate: () => void
}

/** Show the release details before an owner starts a manual download. */
export function UpdateDialog({ check, open, desktop, onClose, onAfterClose, onUpdate }: UpdateDialogProps) {
  const release = check?.release
  const nativeAvailable = Boolean(desktop?.supported && desktop.version)
  const coreAvailable = Boolean(release && check?.canInstall)
  const title = release?.title ?? (desktop?.releaseNotes && desktop.version ? 'Release notes' : 'Update Leon')
  const notes = release ? <UpdateReleaseNotes id={`release:${release.tag}`} title={title}
    version={release.version} date={release.date ?? release.publishedAt.slice(0, 10)}
    summary={release.highlights} changelog={release.changelog} />
    : desktop?.releaseNotes && desktop.version ? <UpdateReleaseNotes id={`desktop:${desktop.version}`}
      title={title} version={desktop.version} summary={desktop.releaseNotes} /> : null

  return <Dialog open={open} centered size="large" className="update-dialog" fadeBodyEdges hideHeader showCornerClose title={title}
    onClose={onClose} onAfterClose={onAfterClose} footer={<>
      <Button variant="secondary" onClick={onClose}>Cancel</Button>
      <Button variant="primary" disabled={!coreAvailable && !nativeAvailable} onClick={onUpdate}>Update Leon</Button>
    </>}>
    <section className="update-panel" aria-label="Leon update">
      {check && !check.canInstall && check.reason && <Callout variant="warning">{check.reason}</Callout>}
      {desktop?.error && <Callout variant="warning">{desktop.error}</Callout>}
      {!release && !nativeAvailable && <p className="update-description">I have no update ready to install.</p>}
      {notes}
    </section>
  </Dialog>
}

/**
 * Show the installed version's notes, even when a newer release is available.
 */
export function InstalledUpdateDialog({ release, onShown, onClose }: {
  release: InstalledRelease
  onShown: () => void
  onClose: () => void
}) {
  useEffect(onShown, [onShown])

  return <Dialog open centered size="large" className="update-dialog" fadeBodyEdges title="I’ve grown a little"
    onClose={onClose} actions={[{ label: 'Got it', variant: 'primary', onClick: onClose }]}>
    <section className="update-panel">
      <UpdateReleaseNotes id={`installed:${release.version}`} {...release} summary={release.highlights} />
    </section>
  </Dialog>
}
