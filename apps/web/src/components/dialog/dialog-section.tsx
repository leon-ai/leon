import { useId, type ComponentPropsWithoutRef, type ReactNode } from 'react'
import { clsx } from 'clsx'

import './dialog-section.sass'

/**
 * Groups one part of a routed dialog under a shared heading and surface.
 */
export function DialogSection({ title, id, actions, padded, children }: {
  title: string
  id?: string
  actions?: ReactNode
  padded?: boolean
  children: ReactNode
}) {
  const heading = useId()

  return <section className="dialog-section" id={id} aria-labelledby={heading}>
    <header className="dialog-section-header">
      <h3 id={heading}>{title}</h3>
      {actions}
    </header>
    <div className={clsx('dialog-section-surface', padded && 'dialog-section-surface-padded')}>{children}</div>
  </section>
}

/**
 * Aligns items inside a section and separates consecutive rows.
 */
export function DialogSectionRow({ className, ...props }: ComponentPropsWithoutRef<'div'>) {
  return <div {...props} className={clsx('dialog-section-row', className)} />
}
