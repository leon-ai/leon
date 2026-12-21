import { clsx } from 'clsx'

import { Button } from '@/components/button'

import './sidebar-update-button.sass'

const ACTIVITY_LABELS = {
  checking: 'Checking for updates…',
  downloading: 'Downloading…',
  preparing: 'Preparing…',
  updating: 'Updating…'
}

/**
 * Keeps the update action aligned with icon controls in either availability state.
 */
export function SidebarUpdateButton({ available = false, ready = false, activity, onClick }: {
  available?: boolean
  ready?: boolean
  activity?: keyof typeof ACTIVITY_LABELS | undefined
  onClick?: () => void
}) {
  const busy = Boolean(activity)
  const restartReady = ready && !busy
  const label = activity ? ACTIVITY_LABELS[activity] : ready ? 'Restart now' : available ? 'New update available!' : 'Check for updates'

  return <Button className={clsx('sidebar-update-button', {
    'sidebar-update-button-available': available && !busy && !ready,
    'sidebar-update-button-downloading': activity === 'downloading',
    'sidebar-update-button-ready': restartReady,
    'sidebar-update-button-checking': busy
  })}
    disabled={busy} ariaBusy={busy} {...(onClick ? { onClick } : {})}
    iconName="download-cloud-2" tone="muted" ariaLabel={label} tooltipMessage={label}>
    {restartReady ? 'New' : undefined}
  </Button>
}
