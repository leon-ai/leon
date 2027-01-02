import type { ComponentType } from 'react'
import { Link } from '@tanstack/react-router'
import { clsx } from 'clsx'

import { Icon } from '@/components/icon'
import { Tooltip } from '@/components/tooltip'

import './menu-item.sass'

type AppRouteTo = '/' | '/settings'
type MenuItemShortcutKey = string | {
  iconName: string
  label: string
}

function renderShortcutKeys(keys: MenuItemShortcutKey[], hint: boolean) {
  return keys.map((key) => {
    const text = typeof key === 'string'
    const className = hint ? 'menu-item-tooltip-shortcut' : clsx('menu-item-shortcut-key', {
      'menu-item-shortcut-key-wide': text && key.length > 3
    })

    return (
      <span className={className} key={text ? key : key.label}>
        {text ? key : (
          <Icon
            name={`${key.iconName}-line`}
            className={hint ? 'tooltip-hint-icon' : 'menu-item-shortcut-icon'}
            ariaLabel={key.label}
          />
        )}
      </span>
    )
  })
}

interface MenuItemBaseProps {
  iconName: string
  label: string
  status?: ComponentType
  shortcutKeys?: MenuItemShortcutKey[]
  ariaKeyShortcuts?: string
  collapsed?: boolean
  disabled?: boolean
  onClick?: () => void
  onIntent?: (() => void) | undefined
}

type MenuItemProps = MenuItemBaseProps & (
  | { to?: AppRouteTo, href?: never }
  | { to?: never, href: string }
)

/**
 * Shares icon sizing and label truncation between actions and routed links.
 */
export function MenuItemLabel({ icon, label }: { icon: string, label: string }) {
  return (
    <>
      <Icon name={icon} className="menu-item-icon" />
      <span className="menu-item-label">{label}</span>
    </>
  )
}

/**
 * Renders an action or link with optional shortcuts and a collapsed tooltip.
 */
export function MenuItem({
  iconName,
  label,
  to,
  href,
  status: Status,
  shortcutKeys,
  ariaKeyShortcuts,
  collapsed = false,
  disabled = false,
  onClick,
  onIntent
}: MenuItemProps) {
  const props = {
    className: clsx('menu-item', { 'menu-item-collapsed': collapsed }),
    'aria-keyshortcuts': ariaKeyShortcuts,
    onClick: disabled ? undefined : onClick,
    onMouseEnter: disabled ? undefined : onIntent,
    onFocus: disabled ? undefined : onIntent
  }
  const content = (
    <>
      <MenuItemLabel icon={`${iconName}-line`} label={label} />
      {shortcutKeys !== undefined && (
        <span className="menu-item-shortcut" aria-hidden="true">
          {renderShortcutKeys(shortcutKeys, false)}
        </span>
      )}
      {Status && <Status />}
    </>
  )

  let item

  if (to !== undefined) {
    item = <Link to={to} disabled={disabled} {...props}>{content}</Link>
  } else if (href !== undefined) {
    item = <a href={disabled ? undefined : href} aria-disabled={disabled} {...props}>{content}</a>
  } else {
    item = <button type="button" disabled={disabled} {...props}>{content}</button>
  }

  if (!collapsed) {
    return item
  }

  return (
    <Tooltip
      message={label}
      hint={shortcutKeys && renderShortcutKeys(shortcutKeys, true)}
      position="right"
    >
      {item}
    </Tooltip>
  )
}
