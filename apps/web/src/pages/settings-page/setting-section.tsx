import { useId, type ReactNode } from 'react'

import { DialogSectionRow } from '@/components/dialog/dialog-section'

export { DialogSection as SettingSection } from '@/components/dialog/dialog-section'

/**
 * Keeps the setting's explanation and its immediate control together.
 */
export function SettingRow({ id, label, description, children }: {
  id?: string
  label: string
  description: ReactNode
  children: ReactNode
}) {
  const name = useId()

  return <DialogSectionRow className="setting-row" id={id} aria-labelledby={name} aria-describedby={`${name}-description`} role="group">
    <div className="dialog-section-row-copy">
      <span className="dialog-section-row-title" id={name}>{label}</span>
      <p id={`${name}-description`}>{description}</p>
    </div>
    <div className="setting-row-controls">{children}</div>
  </DialogSectionRow>
}
