import { WebPreferenceKey, saveWebPreference } from '@/utils/web-preferences'
import { useEffect, useMemo, useState } from 'react'

import { Dropdown } from '@/components/dropdown'
import { LLMProviderIcon } from '@/components/llm-provider-icon'
import {
  modelProviders,
  preferredModel,
  type ModelChoice,
  type ModelOption,
  type ModelProvider,
  type ModelSettings
} from '@/data/model-catalog'
import type { ComposerModelBinding } from '@/data/composer-model'

import { ModelSelectorMenu } from './model-selector-menu'
import { ModelSettingsSelector } from './model-settings-selector'

import './model-selector.sass'

const SELECTOR_WIDTH_PX = 352
const SELECTOR_HEIGHT_PX = 540
const DEFAULT_SETTINGS: ModelSettings = { reasoning: 'auto', speed: 'auto' }
const MAXIMUM_RECENT_MODELS = 3
const MAXIMUM_MODEL_HISTORY = MAXIMUM_RECENT_MODELS + 1

enum SelectorPanel {
  Closed,
  Models,
  Settings
}

interface ModelSelectorProps {
  disabled?: boolean
  binding?: Pick<ComposerModelBinding, 'selection' | 'providers' | 'profile' | 'update' | 'connect' | 'refresh'>
  defaultModel?: boolean
}

interface ModelHistoryEntry {
  provider: string
  model: string
  settings?: { reasoning: string, speed: string }
}

/**
 * Reads profile preferences before the live model catalog is available.
 */
function readModelHistory(storageKey: string): ModelHistoryEntry[] {
  try {
    const stored: unknown = JSON.parse(
      window.localStorage.getItem(storageKey) ?? '[]'
    )

    if (!Array.isArray(stored)) {
      return []
    }

    const entries: ModelHistoryEntry[] = []

    for (const target of stored) {
      if (target === null || typeof target !== 'object' ||
        typeof target.provider !== 'string' || typeof target.model !== 'string' ||
        entries.some((entry) => entry.provider === target.provider && entry.model === target.model)) {
        continue
      }

      const { reasoning, speed } = target.settings ?? {}
      entries.push({
        provider: target.provider,
        model: target.model,
        ...(typeof reasoning === 'string' && typeof speed === 'string' ? { settings: { reasoning, speed } } : {})
      })
      if (entries.length === MAXIMUM_MODEL_HISTORY) {
        break
      }
    }

    return entries
  } catch {
    // Blocked storage and invalid browser data must not prevent model selection.
    return []
  }
}

/**
 * Falls back to model defaults when saved settings are missing or unsupported.
 */
function getRememberedSettings(entry: ModelHistoryEntry | undefined, model: ModelOption): ModelSettings | undefined {
  const reasoning = model.reasoning.find((option) => option === entry?.settings?.reasoning)
  const speed = model.speed.find((option) => option === entry?.settings?.speed)

  return reasoning !== undefined && speed !== undefined ? { reasoning, speed } : undefined
}

function matchesModel(entry: ModelHistoryEntry, choice: ModelChoice): boolean {
  return entry.provider === choice.provider.id && entry.model === choice.model.model
}

function getInitialChoice(): ModelChoice {
  const provider = modelProviders[0]
  const model = provider && preferredModel(provider)

  if (provider === undefined || model === undefined) {
    throw new Error('The model selector requires a cataloged model.')
  }

  return { provider, model }
}

/**
 * Shares one control for session model and supported inference settings.
 */
export function ModelSelector({ disabled = false, binding, defaultModel = false }: ModelSelectorProps) {
  const storageKey = `${WebPreferenceKey.RecentModels}.${binding?.profile ?? 'preview'}` as const
  const providers = useMemo(() => {
    const catalog = binding?.providers ?? modelProviders
    const selection = binding?.selection
    if (!selection?.provider || catalog.some((provider) => provider.id === selection.provider &&
      provider.models.some((model) => model.model === selection.model))) {
      return catalog
    }
    // Configured local/custom models remain visible even outside the curated catalog.
    const existing = catalog.find((provider) => provider.id === selection.provider)
    const provider: ModelProvider = {
      ...existing, id: selection.provider, label: existing?.label ?? selection.provider,
      models: [...(existing?.models ?? []), {
        model: selection.model, label: selection.model, recommended: false,
        reasoning: ['auto'], speed: ['auto'], defaultReasoningLabel: 'Managed'
      }]
    }

    return [...catalog.filter((item) => item.id !== provider.id), provider]
  }, [binding?.providers, binding?.selection])
  const [panel, setPanel] = useState(SelectorPanel.Closed)
  const [modelHistory, setModelHistory] = useState(() => defaultModel ? [] : readModelHistory(storageKey))
  const [localChoice, setChoice] = useState(() => getInitialChoice())
  const provider = providers.find((item) => item.id === binding?.selection?.provider)
  const model = provider?.models.find((item) => item.model === binding?.selection?.model)
  const unconfigured = Boolean(binding && !binding.selection?.provider)
  const choice = provider && model ? { provider, model } : localChoice
  // Keep the current chat label when a file is removed, but only offer installed files.
  const choices = provider?.modelDirectory && binding?.providers ? binding.providers : providers
  const settings = binding?.selection?.settings ??
    getRememberedSettings(modelHistory.find((entry) => matchesModel(entry, choice)), choice.model) ??
    DEFAULT_SETTINGS
  const recentModels = modelHistory.flatMap((entry) => {
    const provider = choices.find((candidate) => candidate.id === entry.provider)
    const model = provider?.models.find((candidate) => candidate.model === entry.model)

    if (provider === undefined || provider.connected === false || model === undefined || matchesModel(entry, choice)) {
      return []
    }

    return [{ provider, model, settings: getRememberedSettings(entry, model) }]
  }).slice(0, MAXIMUM_RECENT_MODELS)

  useEffect(() => {
    if (defaultModel) {
      return
    }
    try {
      saveWebPreference(storageKey, JSON.stringify(modelHistory))
    } catch {
      // Keep this tab's history usable when browser storage is unavailable.
    }
  }, [defaultModel, modelHistory, storageKey])

  function rememberModel(next: ModelChoice, nextSettings: ModelSettings, switched = false): void {
    if (defaultModel) {
      return
    }
    setModelHistory((current) => [
      { provider: next.provider.id, model: next.model.model, settings: nextSettings },
      // The initial model and its settings become a recent when switching away.
      ...(switched ? [{ provider: choice.provider.id, model: choice.model.model, settings }] : []),
      ...current.filter((entry) => !matchesModel(entry, next) && (!switched || !matchesModel(entry, choice)))
    ].slice(0, MAXIMUM_MODEL_HISTORY))
  }

  function chooseModel(next: ModelChoice, remembered?: ModelSettings): void {
    if (!unconfigured && next.provider.id === choice.provider.id && next.model.model === choice.model.model) {
      return
    }

    const nextSettings = binding?.update(next, remembered) ?? remembered ??
      getRememberedSettings(modelHistory.find((entry) => matchesModel(entry, next)), next.model) ??
      DEFAULT_SETTINGS
    setChoice(next)
    rememberModel(next, nextSettings, !unconfigured)
  }

  function changePanel(target: SelectorPanel, open: boolean): void {
    // Files can change independently of the profile's query cache.
    if (open && target === SelectorPanel.Models && panel !== target && choices.some((item) => item.modelDirectory)) {
      binding?.refresh()
    }
    // A sibling's delayed close must not clear the panel that just opened.
    setPanel((current) => {
      if (open) {
        return target
      }

      return current === target ? SelectorPanel.Closed : current
    })
  }

  const modelLabel = unconfigured ? 'Choose model' : choice.model.label
  const triggerLabel = unconfigured ? modelLabel : `Choose model, current: ${choice.provider.label}, ${modelLabel}`

  return (
    <div className="model-selector-control" role="group" aria-label="Model and reasoning settings">
      <Dropdown
        className="model-selector-dropdown"
        contentLabel="Choose a model"
        width={SELECTOR_WIDTH_PX}
        height={SELECTOR_HEIGHT_PX}
        preferredPlacement="top"
        disabled={disabled}
        open={panel === SelectorPanel.Models}
        onOpenChange={(open) => changePanel(SelectorPanel.Models, open)}
        content={(_close, open) => (
          <ModelSelectorMenu
            choice={unconfigured ? undefined : choice}
            providers={choices}
            recentModels={recentModels}
            open={open}
            onConnect={(provider) => {
              setPanel(SelectorPanel.Closed)
              binding?.connect(provider)
            }}
            onChoose={chooseModel}
          />
        )}
      >
        {(open, contentId) => (
          <button
            type="button"
            className="button button-ghost button-md button-composer model-selector-trigger"
            disabled={disabled}
            onPointerEnter={(event) => {
              if (event.pointerType === 'mouse' && !disabled && panel !== SelectorPanel.Closed) {
                changePanel(SelectorPanel.Models, true)
              }
            }}
            aria-label={triggerLabel}
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-controls={open ? contentId : undefined}
          >
            <LLMProviderIcon provider={unconfigured ? '' : choice.provider.id} className="button-icon" />
            <span className="button-label model-selector-trigger-label">{modelLabel}</span>
          </button>
        )}
      </Dropdown>
      {!unconfigured && <ModelSettingsSelector
        provider={choice.provider}
        model={choice.model}
        settings={settings}
        disabled={disabled || choice.provider.connected === false}
        open={panel === SelectorPanel.Settings}
        onOpenChange={(open) => changePanel(SelectorPanel.Settings, open)}
        onPointerEnter={() => {
          if (!disabled && panel !== SelectorPanel.Closed) {
            setPanel(SelectorPanel.Settings)
          }
        }}
        onChange={(next) => {
          const nextSettings = { ...settings, ...next }
          binding?.update(choice, nextSettings)
          rememberModel(choice, nextSettings)
        }}
      />}
    </div>
  )
}
