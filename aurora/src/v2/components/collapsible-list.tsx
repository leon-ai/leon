import { useId, useState, type ReactNode } from 'react'

import { Collapse } from './collapse/collapse'

import './collapsible-list.sass'

export interface CollapsibleListProps {
  collapsedLabel: string
  expandedLabel: string
  chevron: ReactNode
  children: ReactNode
}

/**
 * Keeps a list of details behind a labelled button that rotates the supplied
 * right-facing chevron as the list opens and closes.
 */
export function CollapsibleList({
  collapsedLabel,
  expandedLabel,
  chevron,
  children
}: CollapsibleListProps) {
  const contentId = useId()
  const [expanded, setExpanded] = useState(false)

  return <div className="aurora-collapsible-list">
    <button
      type="button"
      className="aurora-collapsible-list-trigger"
      aria-expanded={expanded}
      aria-controls={expanded ? contentId : undefined}
      onClick={() => setExpanded(!expanded)}
    >
      <span>{expanded ? expandedLabel : collapsedLabel}</span>
      <span className="aurora-collapsible-list-chevron" aria-hidden="true">{chevron}</span>
    </button>
    <Collapse id={contentId} isOpen={expanded}>
      <div className="aurora-collapsible-list-items">{children}</div>
    </Collapse>
  </div>
}
