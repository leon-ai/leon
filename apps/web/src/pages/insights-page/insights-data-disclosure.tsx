import { useId, useState, type ReactNode } from 'react'

import { Button } from '@/components/button'
import { DialogSectionTable } from '@/components/dialog/dialog-section'

/**
 * Shows an optional data table with the same trigger treatment as a dropdown.
 */
export function InsightsDataDisclosure({ label = 'View data', tableLabel, defaultOpen = false, children }: {
  label?: string
  tableLabel: string
  defaultOpen?: boolean
  children: ReactNode
}) {
  const id = useId()
  const [selection, setSelection] = useState<boolean>()
  const open = selection ?? defaultOpen

  return <div className="insights-data-disclosure">
    <Button variant="ghost" className="button-disclosure" iconName="arrow-right-s" iconPosition="right"
      ariaExpanded={open} ariaControls={id} onClick={() => setSelection(!open)}>{label}</Button>
    <DialogSectionTable id={id} label={tableLabel} hidden={!open}>{children}</DialogSectionTable>
  </div>
}
