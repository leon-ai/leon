import { Menu } from '@ark-ui/react/menu'
import { Portal } from '@ark-ui/react/portal'
import { useId, useState, type Ref } from 'react'

import { Icon } from '@/components/icon'
import { Tooltip } from '@/components/tooltip'
import { getButtonClassName } from '../../../../../aurora/src/v2/components/button/button'
import { useDropdownPress } from './use-dropdown-press'
import { DropdownItem } from './dropdown-item'

import './dropdown.sass'

export interface DropdownGroup {
  label: string
  value: string
  clearValue?: string
  options: readonly { value: string, label: string }[]
  change: (value: string) => void
}

function dismissMenu(event: KeyboardEvent): void {
  // Ark closes the menu during capture, before the containing dialog sees Escape.
  event.stopPropagation()
}

/**
 * Shares dropdown rows and surfaces while Ark handles pointer, touch and keyboard submenus.
 */
export function DropdownGroups({ label, icon, groups, triggerRef }: {
  label: string
  icon: string
  groups: readonly DropdownGroup[]
  triggerRef?: Ref<HTMLButtonElement>
}) {
  const owner = useId()
  const [open, setOpen] = useState(false)
  const press = useDropdownPress(owner, open, setOpen)

  return <Menu.Root open={open} onOpenChange={(details) => setOpen(details.open)} lazyMount unmountOnExit closeOnSelect={false} onEscapeKeyDown={dismissMenu}
    positioning={{ strategy: 'fixed', placement: 'bottom-end', gutter: 6 }}>
    <Tooltip message={label}>
      <Menu.Trigger asChild>
        <button {...press} ref={triggerRef} type="button" className={getButtonClassName({ variant: 'secondary', iconOnly: true })} aria-label={label}>
          <span className="button-icon" aria-hidden="true"><Icon name={icon} /></span>
        </button>
      </Menu.Trigger>
    </Tooltip>
    <Portal>
      <Menu.Positioner className="dropdown-group-positioner">
        <Menu.Content data-dropdown-owner={owner} className="dropdown-content dropdown-content-grouped list-items" aria-label={label}>
          {groups.map((group) => <Menu.Root key={group.label} lazyMount unmountOnExit closeOnSelect={false} onEscapeKeyDown={dismissMenu}
            positioning={{ strategy: 'fixed', placement: 'right-start' }}>
            <Menu.TriggerItem asChild>
              <DropdownItem title={group.label} trailing={<Icon name="arrow-right-s-line" />}>{group.label}</DropdownItem>
            </Menu.TriggerItem>
            <Portal>
              <Menu.Positioner className="dropdown-group-positioner">
                <Menu.Content data-dropdown-owner={owner} className="dropdown-content dropdown-content-grouped" aria-label={group.label}>
                  <Menu.RadioItemGroup className="list-items" value={group.value} onValueChange={({ value }) => group.change(value)}>
                    {group.options.map((option) => <Menu.RadioItem asChild key={option.value}
                      value={option.value} valueText={option.label}>
                      <DropdownItem role="menuitemradio" selected={option.value === group.value} title={option.label}>
                        {option.label}
                      </DropdownItem>
                    </Menu.RadioItem>)}
                  </Menu.RadioItemGroup>
                </Menu.Content>
              </Menu.Positioner>
            </Portal>
          </Menu.Root>)}
        </Menu.Content>
      </Menu.Positioner>
    </Portal>
  </Menu.Root>
}
