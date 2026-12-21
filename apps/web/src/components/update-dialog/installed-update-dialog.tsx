import { useEffect } from 'react'

import { Dialog } from '@/components/dialog'
import { formatReleaseChanges, UPDATE_CHANGELOG_SECTIONS, type InstalledRelease,
  type ReleaseChangeScope } from '../../../../../bridges/runtime/contracts/updates'
import { changes, date, summary, title as bundledTitle, version as bundledVersion } from '../../../../../release.json'
import { UpdateReleaseNotes } from './update-release-notes'

import './update-dialog.sass'

const BUNDLED_RELEASE: InstalledRelease = {
  version: bundledVersion, date, title: bundledTitle, highlights: summary.join('\n\n'),
  changelog: Object.fromEntries(UPDATE_CHANGELOG_SECTIONS.map(({ id }) =>
    [id, formatReleaseChanges(changes[id])])) as Record<ReleaseChangeScope, string>
}

interface InstalledUpdateDialogProps {
  release: InstalledRelease
  open?: boolean
  onShown?: () => void
  onClose: () => void
  onAfterClose?: () => void
}

/** Shows the installed version’s notes, even when a newer release is available. */
export function InstalledUpdateDialog({ release, open = true, onShown, ...lifecycle }: InstalledUpdateDialogProps) {
  useEffect(() => {
    onShown?.()
  }, [onShown])

  return <Dialog open={open} centered size="large" className="update-dialog" fadeBodyEdges title="I’ve grown a little"
    {...lifecycle} actions={[{ label: 'Got it', variant: 'primary', onClick: lifecycle.onClose }]}>
    <section className="update-panel">
      <UpdateReleaseNotes id={`installed:${release.version}`} {...release} summary={release.highlights} />
    </section>
  </Dialog>
}

/** Opens the notes bundled with this app, including on a fresh installation. */
export function CurrentReleaseNotesDialog({ version, ...lifecycle }: {
  version: string
} & Pick<InstalledUpdateDialogProps, 'open' | 'onClose' | 'onAfterClose'>) {
  // A local release branch can display its target version before its notes are prepared.
  const release = version === BUNDLED_RELEASE.version ? BUNDLED_RELEASE : {
    version, title: 'Release notes', highlights: ''
  }

  return <InstalledUpdateDialog release={release} {...lifecycle} />
}
