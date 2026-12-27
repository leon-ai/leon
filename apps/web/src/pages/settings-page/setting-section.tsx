import { useId, type ReactNode } from 'react'

import { DialogSectionRow } from '@/components/dialog/dialog-section'
import { useDialogIntent } from '@/layout/app-layout/dialog-intent'
import { Icon } from '@/components/icon'

export { DialogSection as SettingSection } from '@/components/dialog/dialog-section'

/**
 * Open a settings detail page from the whole row, including its status and chevron.
 */
export function SettingListRow({ label, icon, status, onSelect, onIntent }: {
  label: string
  icon: ReactNode
  status?: ReactNode
  onSelect: () => void
  onIntent?: () => void
}) {
  const name = useId()
  const intent = useDialogIntent()

  return <button type="button" {...(onIntent && intent(onIntent))} className="dialog-section-row setting-list-row" onClick={onSelect}
    aria-labelledby={name} aria-describedby={status ? `${name}-status` : undefined}>
    {icon}
    <span id={name} className="dialog-section-row-title">{label}</span>
    {status && <span id={`${name}-status`} className="setting-list-status">{status}</span>}
    <Icon name="arrow-right-s-line" className="setting-list-chevron" />
  </button>
}

/**
 * Keeps the setting's explanation and its immediate control together.
 */
export function SettingRow({ id, label, status, description, children }: {
  id?: string
  label: string
  status?: ReactNode
  description?: ReactNode
  children?: ReactNode
}) {
  const name = useId()

  return <DialogSectionRow className="setting-row" id={id} aria-labelledby={name}
    aria-describedby={description ? `${name}-description` : undefined} role="group">
    <div className="dialog-section-row-copy">
      <div className="setting-row-heading">
        <span className="dialog-section-row-title" id={name}>{label}</span>
        {status}
      </div>
      {description && <p id={`${name}-description`}>{description}</p>}
    </div>
    {children && <div className="setting-row-controls">{children}</div>}
  </DialogSectionRow>
}
