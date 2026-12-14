import { describe, expect, it } from 'vitest'

import {
  getLowestEnabledReasoning,
  LLM_MODEL_CATALOG,
  LLM_MODEL_REASONING_VALUES,
  LLM_MODEL_SPEED_VALUES
} from '@/core/llm-manager/llm-model-catalog'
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
    expect(getPublicModelCatalog().some((provider) => provider.id === 'llamacpp')).toBe(false)
    expect(getPublicModelProviderLabels()[LLMProviders.LlamaCPP]).toBe('llama.cpp')
    const local = getPublicModelCatalog(['example.gguf', 'Qwen4-35B-A3B-UD-IQ3_XXS.gguf'])
      .find((provider) => provider.id === 'llamacpp')

    expect(local).toMatchObject({
      label: 'llama.cpp', models: [{
        model: 'example.gguf', label: 'example', reasoning: ['auto'], speed: ['auto']
      }, {
        model: 'Qwen4-35B-A3B-UD-IQ3_XXS.gguf', defaultReasoningEffort: 'high'
      }]
    })
  })

  it.each([
    [LLMProviders.OpenAI, 'gpt-6.3-astra'],
    [LLMProviders.OpenRouter, 'openai/gpt-6.3-astra']
  ] as const)('lists Astra first with the full API window on %s', (provider, model) => {
    const models = getPublicModelCatalog().find((entry) => entry.id === provider)!.models

    expect(models[0]).toMatchObject({ model, recommended: true })
    expect(resolveModelContextWindowTokens(provider, model)).toBe(1_050_000)
  })

  it('budgets subscription compaction from the Codex default and reserves requested output', () => {
    const model = 'gpt-6.3-astra'
    const budget = LLM_MODEL_CATALOG.find((entry) =>
      entry.provider === LLMProviders.OpenAI && entry.model === model
    )!.codexDefaultContextWindowTokens!
    const threshold = resolveOpenAINativeCompactionTriggerTokens(model, 0, true)!

    expect(budget).toBe(272_000)
    expect(threshold).toBeLessThan(budget)
    expect(threshold).toBeLessThan(resolveOpenAINativeCompactionTriggerTokens(model)!)
    expect(resolveOpenAINativeCompactionTriggerTokens(model, budget - 2_000, true)).toBe(2_000)
    expect(resolveOpenAINativeCompactionTriggerTokens('custom-model', 0, true)).toBeUndefined()
  })

  it('resolves known capacities without assigning a default to independently hosted models', () => {
    expect(resolveModelContextWindowTokens(LLMProviders.OpenAI, 'gpt-6.1-sol'))
      .toBe(1_050_000)
    expect(resolveModelContextWindowTokens(LLMProviders.MiniMax, 'MiniMax-M3'))
      .toBe(1_000_000)
    expect(resolveModelContextWindowTokens(LLMProviders.OpenRouter, 'minimax/minimax-m3.1-flash:free'))
      .toBe(1_000_000)
    expect(resolveModelContextWindowTokens(LLMProviders.OpenRouter, 'deepseek/deepseek-v4.1-flash-1214'))
      .toBe(1_048_576)
    expect(resolveModelContextWindowTokens(LLMProviders.LlamaCPP, 'local.gguf'))
      .toBe(LOCAL_LLM_CONTEXT_WINDOW_TOKENS)
    expect(resolveModelContextWindowTokens(LLMProviders.SGLang, 'custom-model'))
      .toBeUndefined()
    expect(resolveModelContextWindowTokens(LLMProviders.OpenAI, 'custom-model'))
      .toBeUndefined()
  })

  it.each([
    [LLMProviders.MiniMax, 'MiniMax-M4'],
    [LLMProviders.ZAI, 'glm-5.4'],
    [LLMProviders.OpenRouter, 'minimax/minimax-m4'],
    [LLMProviders.OpenRouter, 'z-ai/glm-5.4']
  ] as const)('offers adjustable reasoning without an off switch for %s/%s', (provider, model) => {
    const selection = getPublicModelCatalog()
      .find((entry) => entry.id === provider)?.models.find((entry) => entry.model === model)

    expect(selection?.reasoning).toEqual(expect.arrayContaining(['low', 'high', 'max']))
    expect(selection?.reasoning).not.toContain('none')
  })

  it('exposes every cataloged provider with unique models and supported controls', () => {
    const targetKeys = LLM_MODEL_CATALOG.map(
      (entry) => `${entry.provider}/${entry.model}`
    )

    expect(new Set(targetKeys).size).toBe(targetKeys.length)
    expect(new Set(getPublicModelCatalog().map((provider) => provider.id)))
      .toEqual(new Set(LLM_MODEL_CATALOG.map((entry) => entry.provider)))

    for (const entry of LLM_MODEL_CATALOG) {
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
