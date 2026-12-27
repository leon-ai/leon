import { clsx } from 'clsx'

import { Button } from '@/components/button'
import { Icon } from '@/components/icon'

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
export function SidebarUpdateButton({ available = false, ready = false, activity, percent, onClick }: {
  available?: boolean
  ready?: boolean
  activity?: keyof typeof ACTIVITY_LABELS | undefined
  percent?: number | undefined
  onClick?: () => void
}) {
  const busy = Boolean(activity)
  const restartReady = ready && !busy
  const downloading = activity === 'downloading'
  const label = downloading && percent !== undefined ? `Downloading ${percent}%`
    : activity ? ACTIVITY_LABELS[activity] : ready ? 'Restart now' : available ? 'New update available!' : 'Check for updates'

  return <Button className={clsx('sidebar-update-button', {
    'sidebar-update-button-available': available && !busy && !ready,
    'sidebar-update-button-downloading': downloading,
    'sidebar-update-button-ready': restartReady,
    'sidebar-update-button-checking': busy
  })}
    disabled={busy} ariaBusy={busy} {...(onClick ? { onClick } : {})}
    icon={<>
      <Icon name="download-cloud-2-line" morph />
      {downloading && <svg className={clsx('update-ring', { 'update-ring-indeterminate': percent === undefined })}
        viewBox="0 0 32 32" fill="none" strokeWidth="1">
        <circle cx="16" cy="16" r="15.5" stroke="var(--color-accent-soft)" />
        <circle cx="16" cy="16" r="15.5" stroke="currentColor" strokeLinecap="round" opacity={percent === 0 ? 0 : 1}
          pathLength="100" strokeDasharray="100" strokeDashoffset={100 - (percent ?? 25)} />
      </svg>}
    </>}
    tone="muted" ariaLabel={label} tooltipMessage={label}>
    {restartReady ? 'New' : undefined}
  </Button>
}
