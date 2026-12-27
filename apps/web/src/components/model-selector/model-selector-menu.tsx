import { Icon } from '@/components/icon'
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent
} from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'

import { Input } from '@/components/input'
import { DropdownItem } from '@/components/dropdown'
import { LLMProviderIcon } from '@/components/llm-provider-icon'
import { ScrollList, SCROLL_LIST_MASK_HEIGHT_PX } from '@/components/scroll-list'
import {
  modelProviders,
  type ModelChoice,
  type ModelOption,
  type ModelProvider,
  type ModelSettings
} from '@/data/model-catalog'
import { createSearchIndex, searchIndex } from '@/utils/search'
import { getListNavigationIndex } from '@/utils/list-navigation'

const ROW_HEIGHT_PX = 48
const ROW_OVERSCAN = 3
const SECTION_HEIGHT_PX = 36
const SEPARATOR_HEIGHT_PX = 17

enum PickerRowKind {
  Section = 'section',
  Separator = 'separator',
  Provider = 'provider',
  Model = 'model'
}

interface PickerOption {
  kind: PickerRowKind.Provider | PickerRowKind.Model
  key: string
  provider: ModelProvider
  model?: ModelOption
  settings?: ModelSettings | undefined
}

interface PickerSection {
  kind: PickerRowKind.Section
  key: string
  label: string
}

interface PickerSeparator {
  kind: PickerRowKind.Separator
  key: string
}

type PickerRow = PickerOption | PickerSection | PickerSeparator

interface ModelSelectorMenuProps {
  choice: ModelChoice | undefined
  providers?: readonly ModelProvider[]
  recentModels: readonly (ModelChoice & { settings?: ModelSettings | undefined })[]
  open: boolean
  onConnect: (provider: ModelProvider) => void
  onChoose: (choice: ModelChoice, settings?: ModelSettings) => void
}

/**
 * Keeps section headings and separators out of keyboard selection.
 */
function isPickerOption(row: PickerRow | undefined): row is PickerOption {
  return row?.kind === PickerRowKind.Provider || row?.kind === PickerRowKind.Model
}

/**
 * Browses and searches the curated provider/model layers.
 */
export function ModelSelectorMenu({
  choice,
  providers = modelProviders,
  recentModels,
  open,
  onConnect,
  onChoose
}: ModelSelectorMenuProps) {
  const [providerId, setProviderId] = useState<string | null>(null)
  const provider = providers.find((entry) => entry.id === providerId) ?? null
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(-1)
  const searchRef = useRef<HTMLInputElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const listId = useId()
  const search = query.trim()
  const modelSearchIndex = useMemo(() => createSearchIndex(
    providers.flatMap((provider) => provider.models.map((model) => ({ provider, model }))),
    ({ provider, model }) => [model.label, model.model, provider.label, provider.id]
  ), [providers])
  const rows = useMemo<PickerRow[]>(() => {
    if (search === '' && provider === null) {
      const providerRows: PickerOption[] = providers.map((candidate) => ({
        kind: PickerRowKind.Provider,
        key: candidate.id,
        provider: candidate
      }))

      const recent: PickerRow[] = recentModels.length === 0 ? [] : [
        {
          kind: PickerRowKind.Section,
          key: 'recent-models',
          label: 'Recently used models'
        },
        ...recentModels.map((choice): PickerOption => ({
          kind: PickerRowKind.Model,
          key: `recent/${choice.provider.id}/${choice.model.model}`,
          provider: choice.provider,
          model: choice.model,
          settings: choice.settings
        })),
        {
          kind: PickerRowKind.Separator,
          key: 'recent-providers-divider'
        }
      ]

      const available = providerRows.filter((row) => row.provider.connected !== false)
      const other = providerRows.filter((row) => row.provider.connected === false)
      const overview: PickerRow[] = [...recent]
      if (available.length) {
        overview.push({
          kind: PickerRowKind.Section, key: 'providers',
          label: other.length ? 'Connected' : 'Providers'
        }, ...available)
      }
      if (other.length) {
        overview.push({ kind: PickerRowKind.Section, key: 'other', label: 'Other providers' }, ...other)
      }

      return overview
    }

    // Search spans providers even while browsing one provider's model layer.
    const choices = search !== ''
      ? searchIndex(modelSearchIndex, search).map((result) => result.item)
      : provider === null ? [] : provider.models.map((model) => ({ provider, model }))

    return choices.map(({ provider, model }) => ({
      kind: PickerRowKind.Model,
      key: `${provider.id}/${model.model}`,
      provider,
      model
    }))
  }, [provider, providers, modelSearchIndex, recentModels, search])
  const activeRowIndex = isPickerOption(rows[activeIndex]) ? activeIndex : -1
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => {
      const row = rows[index]

      switch (row?.kind) {
        case PickerRowKind.Section:
          return SECTION_HEIGHT_PX
        case PickerRowKind.Separator:
          return SEPARATOR_HEIGHT_PX
        default:
          return ROW_HEIGHT_PX
      }
    },
    getItemKey: (index) => rows[index]?.key ?? index,
    overscan: ROW_OVERSCAN,
    scrollPaddingStart: SCROLL_LIST_MASK_HEIGHT_PX,
    scrollPaddingEnd: SCROLL_LIST_MASK_HEIGHT_PX,
    enabled: open
  })

  useLayoutEffect(() => {
    if (open) {
      // Reopening starts at the overview even if the closing portal stays mounted.
      setProviderId(null)
      setQuery('')
      setActiveIndex(-1)
      scrollRef.current?.scrollTo({ top: 0 })
    }
  }, [open])

  useLayoutEffect(() => {
    setActiveIndex(-1)
    scrollRef.current?.scrollTo({ top: 0 })
  }, [providerId, search])

  useEffect(() => {
    if (open) {
      searchRef.current?.focus({ preventScroll: true })
    }
  }, [open, providerId])

  function chooseRow(row: PickerOption): void {
    if (row.provider.connected === false) {
      onConnect(row.provider)
      return
    }
    if (row.model === undefined) {
      setProviderId(row.provider.id)
      return
    }

    onChoose({ provider: row.provider, model: row.model }, row.settings)
    setActiveIndex(-1)
  }

  function handleSearchKeyDown(event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>): void {
    if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
      return
    }

    if (event.key === 'Enter') {
      event.preventDefault()

      const row = rows[activeRowIndex < 0 ? rows.findIndex(isPickerOption) : activeRowIndex]

      if (isPickerOption(row)) {
        chooseRow(row)
      }

      return
    }

    if (
      (event.key === 'ArrowLeft' || event.key === 'Backspace') &&
      query === '' && provider !== null
    ) {
      event.preventDefault()
      setProviderId(null)
      return
    }

    if (event.key === 'ArrowRight' && query === '' && provider === null) {
      const row = rows[activeRowIndex]

      if (row?.kind === PickerRowKind.Provider) {
        event.preventDefault()
        chooseRow(row)
      }

      return
    }

    const next = getListNavigationIndex(event, {
      count: rows.length, currentIndex: activeRowIndex,
      isSelectable: (index) => isPickerOption(rows[index])
    })
    if (next === undefined) {
      return
    }

    event.preventDefault()
    if (next < 0) {
      return
    }

    setActiveIndex(next)
    virtualizer.scrollToIndex(next, { align: 'auto' })
  }

  return (
    <>
      <Input
        ariaLabel="Search models"
        className="model-selector-search"
        fieldRef={searchRef}
        placeholder="Search models..."
        variant="header"
        autoComplete="off"
        spellCheck={false}
        role="combobox"
        aria-expanded={open}
        aria-autocomplete="list"
        aria-controls={listId}
        aria-activedescendant={activeRowIndex < 0 ? undefined : `${listId}-${activeRowIndex}`}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onBlur={() => setActiveIndex(-1)}
        onKeyDown={handleSearchKeyDown}
      />
      {(provider !== null || search !== '') && (
        <div className="model-selector-breadcrumb">
          <button
            type="button"
            className="model-selector-back"
            aria-label="Back to providers"
            onClick={() => {
              setProviderId(null)
              setQuery('')
              searchRef.current?.focus()
            }}
          >
            <Icon name="arrow-left-s-line" />
            <span>{search !== '' ? 'Search results' : provider?.label}</span>
          </button>
        </div>
      )}
      <ScrollList
        scrollRef={scrollRef}
        id={listId}
        className="model-selector-list"
        role="listbox"
        aria-label={search !== '' ? 'Matching models' : provider?.label ?? 'Models and providers'}
        onPointerMove={() => setActiveIndex(-1)}
      >
        {rows.length === 0 ? (
          <p className="model-selector-empty">No models found. Try another search.</p>
        ) : (
          <div className="model-selector-list-inner" style={{ height: virtualizer.getTotalSize() }}>
            {virtualizer.getVirtualItems().map((virtualRow) => {
              const row = rows[virtualRow.index]

              if (row === undefined) {
                return null
              }

              if (!isPickerOption(row)) {
                return (
                  <div
                    key={row.key}
                    role="presentation"
                    className={row.kind === PickerRowKind.Section
                      ? 'model-selector-section-title' : 'model-selector-separator'}
                    style={{ height: virtualRow.size, transform: `translateY(${virtualRow.start}px)` }}
                  >
                    {row.kind === PickerRowKind.Section ? row.label : null}
                  </div>
                )
              }

              const selected = choice !== undefined && row.provider.id === choice.provider.id &&
                (row.kind === PickerRowKind.Provider || row.model?.model === choice.model.model)

              return (
                <div
                  key={row.key}
                  role="presentation"
                  className="model-selector-row-slot list-item-slot"
                  style={{ height: virtualRow.size, transform: `translateY(${virtualRow.start}px)` }}
                >
                  <DropdownItem
                    id={`${listId}-${virtualRow.index}`}
                    role="option"
                    selected={selected}
                    showSelection={row.kind === PickerRowKind.Model}
                    icon={<LLMProviderIcon provider={row.provider.id} />}
                    trailing={row.provider.connected === false ? <Icon name="plug-line" /> : row.kind === PickerRowKind.Provider ? <Icon name="arrow-right-s-line" /> : undefined}
                    tabIndex={-1}
                    className="model-selector-row"
                    data-highlighted={activeRowIndex === virtualRow.index || undefined}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => chooseRow(row)}
                  >
                    <span className="model-selector-row-copy">
                      <span className="model-selector-row-label">{row.model?.label ?? row.provider.label}</span>
                      {row.model !== undefined && search !== '' && (
                        <span className="model-selector-row-provider">{row.provider.label}</span>
                      )}
                    </span>
                  </DropdownItem>
                </div>
              )
            })}
          </div>
        )}
      </ScrollList>
    </>
  )
}
