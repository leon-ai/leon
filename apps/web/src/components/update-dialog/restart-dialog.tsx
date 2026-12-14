import { Button } from '@/components/button'
import { Dialog } from '@/components/dialog'

/** Keep required updates visible while active work finishes. */
export function RestartDialog({ open, onLater, onRestart, requiredReason, busy }: {
  open: boolean
  requiredReason?: string | undefined
  busy?: boolean | undefined
  onLater: () => void
  onRestart: () => void
}) {
  return <Dialog open={open} centered dismissible={!requiredReason}
    title={requiredReason ? 'I need an update' : 'My update is ready'} onClose={onLater}
    description={requiredReason ?? 'Can I restart now to finish updating?'}
    footer={<>
      {!requiredReason && <Button variant="secondary" onClick={onLater}>Later</Button>}
      <Button variant="primary" disabled={Boolean(busy)} onClick={onRestart}>Restart now</Button>
    </>}>
    {busy && <p>I’ll finish my current work before I restart.</p>}
  </Dialog>
}
