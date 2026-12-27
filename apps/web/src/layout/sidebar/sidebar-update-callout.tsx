import { Button } from '@/components/button'
import { Callout } from '@/components/callout/callout'

import './sidebar-update-callout.sass'

/**
 * Keeps the restart action available below the scrolling sessions.
 */
export function SidebarUpdateCallout({ onRestart }: { onRestart: () => void }) {
  return <div className="sidebar-update-callout">
    <Callout hideIcon>
      <strong>My version is out of date</strong>
      <span>I have a few improvements waiting for you. Let’s restart whenever you’re ready.</span>
      <Button size="sm" variant="primary" onClick={onRestart}>
        Restart to update
      </Button>
    </Callout>
  </div>
}
