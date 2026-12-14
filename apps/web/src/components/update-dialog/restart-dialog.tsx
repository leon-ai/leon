import { Dialog } from '@/components/dialog'

/** Ask once after a manual download. The cloud remains available after dismissal. */
export function RestartDialog({ open, onLater, onRestart }: {
  open: boolean
  onLater: () => void
  onRestart: () => void
}) {
  return <Dialog open={open} centered title="My update is ready" description="Can I restart now to finish updating?"
    onClose={onLater} actions={[
      { label: 'Later', variant: 'secondary', onClick: onLater },
      { label: 'Restart now', variant: 'primary', onClick: onRestart }
    ]} />
}
