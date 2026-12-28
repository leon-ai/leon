import { useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react'

import { Dropdown } from '@/components/dropdown'
import { FolderResults, useFolderListing } from '@/components/folder-picker/folder-picker'
import { InputDropdownBody, INPUT_DROPDOWN_HEIGHT } from '@/components/input-dropdown/input-dropdown'
import { useDebouncedValue } from '@/hooks/use-debounced-value'
import { useProfile } from '@/data/profile'
import { useWorkspaces } from '@/data/workspaces'
import { WorkspaceResourceKind } from '../../../../../bridges/runtime/contracts/workspace'

const SEARCH_DEBOUNCE_MS = 120
const REFERENCE_TRIGGER = '@'
const HOME_DIRECTORY = '~/'

interface Reference {
  start: number
  end: number
  directory?: string
}

/**
 * Keeps the draft as plain text. Only a newly typed, standalone @ starts browsing.
 */
export function useReferenceExplorer(field: RefObject<HTMLTextAreaElement | null>,
  form: RefObject<HTMLFormElement | null>, query: string,
  setQuery: (value: string) => void, workspaceId: string | null, disabled: boolean) {
  const [reference, setReference] = useState<Reference>()
  const results = useRef<HTMLDivElement>(null)
  const caret = useRef<number | null>(null)
  const open = !disabled && reference !== undefined && query[reference.start] === REFERENCE_TRIGGER

  useLayoutEffect(() => {
    if (caret.current !== null) {
      field.current?.focus({ preventScroll: true })
      field.current?.setSelectionRange(caret.current, caret.current)
      caret.current = null
    }
  }, [field, query, reference])

  function change(input: HTMLTextAreaElement) {
    const { value, selectionStart: end } = input
    const start = end - REFERENCE_TRIGGER.length

    // Clearing the filter should keep the folder the owner navigated into.
    if (open && end > reference.start && value[reference.start] === REFERENCE_TRIGGER && value[end - 1]?.trim()) {
      setReference({ ...reference, end })
    } else if (value[start] === REFERENCE_TRIGGER && (start === 0 || !value[start - 1]?.trim())) {
      setReference({ start, end })
    } else if (reference) {
      setReference(undefined)
    }
  }

  function replace(path: string, navigate = false) {
    if (!reference) {
      return
    }

    const { start, end } = reference
    const suffix = query.slice(end)
    const text = navigate ? REFERENCE_TRIGGER : path + (!suffix || suffix[0]?.trim() ? ' ' : '')

    caret.current = start + text.length
    setReference(navigate ? { start, end: caret.current, directory: path } : undefined)
    setQuery(query.slice(0, start) + text + suffix)
  }

  function firstEntry() {
    return results.current?.querySelector<HTMLButtonElement>('button[data-entry]')
  }

  function keyDown(event: KeyboardEvent<HTMLElement>) {
    if (!open || event.nativeEvent.isComposing || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) {
      return
    }

    const inField = event.target === field.current
    if (event.key === 'Tab') {
      // Leave normal focus traversal available when there is no suggestion.
      const target = inField ? firstEntry() : event.target
      if (target instanceof HTMLButtonElement && !target.disabled) {
        event.preventDefault()
        target.click()
      }
      return
    }

    if (!inField || (event.key !== 'Enter' && event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) {
      return
    }

    const first = firstEntry()
    // Enter belongs to the explorer even while a lookup is pending.
    event.preventDefault()
    if (event.key === 'Enter') {
      first?.click()
    } else {
      const target = event.key === 'ArrowDown' && first ? first : results.current?.querySelector('footer button')
      if (target instanceof HTMLButtonElement) {
        target.focus()
      }
    }
  }

  return {
    open, change, keyDown,
    selection(input: HTMLTextAreaElement) {
      if (open && (input.selectionStart !== reference.end || input.selectionEnd !== reference.end)) {
        setReference(undefined)
      }
    },
    popup: open && <Dropdown anchorRef={form} externalTrigger={field} open matchTriggerWidth height={INPUT_DROPDOWN_HEIGHT}
      className="input-dropdown" preferredPlacement="top" contentLabel="Reference files and folders"
      onOpenChange={() => setReference(undefined)}
      content={() => <InputDropdownBody ref={results} onKeyDown={keyDown}>
        <ReferenceResults workspaceId={workspaceId} directory={reference.directory}
          filter={query.slice(reference.start + REFERENCE_TRIGGER.length, reference.end)} replace={replace} />
      </InputDropdownBody>} />
  }
}

// Mount only while browsing so ordinary typing never requests filesystem data.
function ReferenceResults({ workspaceId, directory, filter, replace }: {
  workspaceId: string | null
  directory: string | undefined
  filter: string
  replace: (path: string, navigate?: boolean) => void
}) {
  const profile = useProfile()
  const workspaces = useWorkspaces(profile)
  const workspace = workspaces.data?.workspaces.find((entry) => entry.id === workspaceId)
  const folder = workspace?.resources.find((entry) => entry.kind === WorkspaceResourceKind.Folder)
  const path = directory ?? folder?.location ?? HOME_DIRECTORY
  const settled = useDebouncedValue(filter, SEARCH_DEBOUNCE_MS)
  const ready = (!workspaceId || !workspaces.isPending) && (!filter || filter === settled)
  // After explicit navigation, confine results to the folder the owner opened.
  const listing = useFolderListing(filter, ready, path, directory ? null : workspaceId)

  return <FolderResults open path={path} listing={listing} onNavigate={(next) => replace(next, true)}
    onFile={replace} onAttach={() => {
      if (listing.data?.directory) {
        replace(listing.data.directory)
      }
    }} />
}
