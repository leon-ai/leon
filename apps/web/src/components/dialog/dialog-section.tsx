import { useId, type ComponentProps, type ComponentPropsWithoutRef, type ReactNode } from 'react'
import { clsx } from 'clsx'

import { Icon } from '@/components/icon'
import { Pagination } from '../../../../../aurora/src/v2/components/pagination'

import './dialog-section.sass'

/**
 * Groups one part of a routed dialog under a shared heading and surface.
 */
export function DialogSection({ title, id, className, actions, leading, padded, children }: {
  title: string
  id?: string
  className?: string
  leading?: ReactNode
  actions?: ReactNode
  padded?: boolean
  children: ReactNode
}) {
  const heading = useId()

  return <section className={clsx('dialog-section', className)} id={id} aria-labelledby={heading}>
    <header className="dialog-section-header">
      <div className="dialog-section-heading">
        {leading}
        <h3 id={heading}>{title}</h3>
      </div>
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

/**
 * Gives dialog tables a full-width, keyboard-scrollable viewport inside padded rows.
 */
export function DialogSectionTable({ label, children, id, hidden }: {
  label: string
  children: ReactNode
  id?: string
  hidden?: boolean
}) {
  return <div id={id} hidden={hidden} className="dialog-section-table" role="region"
    aria-label={`${label} scroll area`} tabIndex={0}>
    {!hidden && <table aria-label={label}>{children}</table>}
  </div>
}

/**
 * Uses compact pagination with the application's shared arrow icons for dialog tables.
 */
export function DialogSectionPagination(props: Omit<ComponentProps<typeof Pagination>, 'icons'>) {
  return <Pagination {...props} icons={{ previous: <Icon name="arrow-left-s-line" />, next: <Icon name="arrow-right-s-line" /> }} />
}
