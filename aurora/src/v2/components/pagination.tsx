import type { ReactNode } from 'react'

import { Button } from './button/button'

import './pagination.sass'

/**
 * Shares bounded-page navigation without introducing another scroll viewport.
 * The caller owns filtering and clamps the current zero-based page.
 */
export function Pagination({ label, page, pages, onPageChange, disabled, icons }: {
  label: string
  page: number
  pages: number
  onPageChange: (page: number) => void
  disabled?: boolean
  icons?: { previous: ReactNode, next: ReactNode }
}) {
  if (pages <= 1) {
    return null
  }

  return <nav className="aurora-pagination" aria-label={`${label} pages`}>
    <Button size="sm" disabled={disabled || page === 0} icon={icons?.previous}
      {...(icons ? { ariaLabel: 'Previous page' } : {})} onClick={() => onPageChange(page - 1)}>
      {icons ? undefined : 'Previous'}
    </Button>
    <span className="aurora-feedback" role="status">{icons ? `${page + 1}/${pages}` : `${page + 1} / ${pages}`}</span>
    <Button size="sm" disabled={disabled || page + 1 >= pages} icon={icons?.next}
      {...(icons ? { ariaLabel: 'Next page' } : {})} onClick={() => onPageChange(page + 1)}>
      {icons ? undefined : 'Next'}
    </Button>
  </nav>
}
