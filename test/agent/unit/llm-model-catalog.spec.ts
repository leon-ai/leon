import { describe, expect, it } from 'vitest'

import {
  getLowestEnabledReasoning,
  LLM_MODEL_CATALOG,
  LLM_MODEL_REASONING_VALUES,
  LLM_MODEL_SPEED_VALUES
} from '@/core/llm-manager/llm-model-catalog'
import { LOCAL_LLM_MODELS, GLIMMER_LOCAL_MODEL_ID } from '@/core/llm-manager/local-model-catalog'
import { LLMProviders } from '@/core/llm-manager/types'
import { getPublicModelCatalog, getPublicModelProviderLabels } from '@/core/llm-manager/public-model-catalog'
import {
  LOCAL_LLM_CONTEXT_WINDOW_TOKENS,
  resolveModelContextWindowTokens,
  resolveOpenAINativeCompactionTriggerTokens
} from '@/core/llm-manager/model-context-windows'

describe('LLM model catalog', () => {
  it.each([
    { levels: ['auto', 'none', 'high', 'low'], expected: 'low' },
    { levels: ['minimal', 'low', 'none'], expected: 'minimal' },
    { levels: ['auto', 'on', 'none'], expected: 'on' },
    { levels: ['auto'], expected: undefined }
  ])('chooses the lowest enabled reasoning setting from $levels', ({ levels, expected }) => {
    expect(getLowestEnabledReasoning(levels)).toBe(expected)
  })

  it('exposes installed local filenames without assuming model-specific inference controls', () => {
    const known = LOCAL_LLM_MODELS.find((entry) => entry.id === GLIMMER_LOCAL_MODEL_ID)!
    // A manually installed precision can still use the family's template defaults.
    const filename = `${known.name}-custom.gguf`
    const local = getPublicModelCatalog(['example.gguf', filename])
      .find((provider) => provider.id === LLMProviders.LlamaCPP)

    expect(getPublicModelCatalog().some((provider) => provider.id === LLMProviders.LlamaCPP)).toBe(false)
    expect(getPublicModelProviderLabels()[LLMProviders.LlamaCPP]).toBe('llama.cpp')
    expect(local?.models).toMatchObject([
      { model: 'example.gguf', label: 'example', reasoning: ['auto'], speed: ['auto'] },
      { model: filename, defaultReasoningEffort: known.defaultReasoning }
    ])
  })

  it('places all recommended models before the other choices for each provider', () => {
    for (const { id, models } of getPublicModelCatalog()) {
      const recommended = LLM_MODEL_CATALOG
        .filter((entry) => entry.provider === id && entry.recommended)
        .map((entry) => entry.model)

      expect(models.slice(0, recommended.length).map((entry) => entry.model).sort())
        .toEqual(recommended.sort())
    }
  })

  it('budgets subscription compaction from the Codex default and reserves requested output', () => {
    const entry = LLM_MODEL_CATALOG.find(({ provider, codexDefaultContextWindowTokens, contextWindowTokens }) =>
      provider === LLMProviders.OpenAI && codexDefaultContextWindowTokens && contextWindowTokens &&
      codexDefaultContextWindowTokens < contextWindowTokens
    )!
    const budget = entry.codexDefaultContextWindowTokens!
    const threshold = resolveOpenAINativeCompactionTriggerTokens(entry.model, 0, true)!

    expect(threshold).toBeLessThan(budget)
    expect(threshold).toBeLessThan(resolveOpenAINativeCompactionTriggerTokens(entry.model)!)
    expect(resolveOpenAINativeCompactionTriggerTokens(entry.model, budget - 2_000, true)).toBe(2_000)
    expect(resolveOpenAINativeCompactionTriggerTokens('custom-model', 0, true)).toBeUndefined()
  })

  it('resolves endpoint capacities without assigning a default to independently hosted models', () => {
    for (const { provider, model, contextWindowTokens } of LLM_MODEL_CATALOG) {
      expect(resolveModelContextWindowTokens(provider, model), `${provider}/${model}`).toBe(contextWindowTokens)
    }

    expect(resolveModelContextWindowTokens(LLMProviders.LlamaCPP, 'local.gguf'))
      .toBe(LOCAL_LLM_CONTEXT_WINDOW_TOKENS)
    expect(resolveModelContextWindowTokens(LLMProviders.SGLang, 'custom-model'))
      .toBeUndefined()
    expect(resolveModelContextWindowTokens(LLMProviders.OpenAI, 'custom-model'))
      .toBeUndefined()
  })

  it('exposes each provider and model once with its supported controls', () => {
    const catalog = getPublicModelCatalog()
    const targetKeys = LLM_MODEL_CATALOG.map((entry) => `${entry.provider}/${entry.model}`)

    expect(new Set(targetKeys).size).toBe(targetKeys.length)
    expect(catalog.map(({ id }) => id).sort())
      .toEqual([...new Set(LLM_MODEL_CATALOG.map((entry) => entry.provider))].sort())
    expect(catalog.flatMap(({ models }) => models)).toHaveLength(targetKeys.length)

    for (const entry of LLM_MODEL_CATALOG) {
      const provider = catalog.find(({ id }) => id === entry.provider)
      const selection = provider?.models.find(({ model }) => model === entry.model)

      expect(selection, `${entry.provider}/${entry.model}`).toMatchObject({
        recommended: Boolean(entry.recommended), reasoning: entry.reasoning, speed: entry.speed
      })
      expect(entry.reasoning[0]).toBe('auto')
      expect(entry.speed[0]).toBe('auto')
      expect(entry.reasoning.every((value) =>
        LLM_MODEL_REASONING_VALUES.includes(value)
      )).toBe(true)
      expect(entry.speed.every((value) =>
        LLM_MODEL_SPEED_VALUES.includes(value)
      )).toBe(true)
    }
  })
})
