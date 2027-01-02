import { Link } from '@tanstack/react-router'

import { MenuItemLabel } from '@/layout/sidebar/menu-item'

import type { IntentHandlers } from './dialog-intent'
import { dialogTarget, type DialogView } from './dialog-navigation'

interface DialogMenuItemProps {
  view: DialogView
  icon: string
  label: string
  current: boolean
  intent: IntentHandlers
  onSelect: () => void
}

/**
 * Preserve normal browser link behavior while opening plain clicks in the dialog.
 */
export function DialogMenuItem({ view, icon, label, current, intent, onSelect }: DialogMenuItemProps) {
  return (
    <Link
      {...dialogTarget(view)}
      {...intent}
      className="menu-item"
      aria-current={current ? 'page' : undefined}
      onClick={(event) => {
        if (event.button === 0 && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
          event.preventDefault()
          onSelect()
        }
      }}
    >
      <MenuItemLabel icon={icon} label={label} />
    </Link>
  )
}
