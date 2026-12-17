import { expect, it } from 'vitest'

import { getLocalLLMWeightFiles, LOCAL_LLM_MODELS, LOCAL_LLM_PRECISIONS } from '@/core/llm-manager/local-model-catalog'
import { LLMProviders } from '@/core/llm-manager/types'
import { getPublicModel, isPublicModelLabel } from '@/core/telemetry/report-contract'

const PROVIDER = LLMProviders.LlamaCPP
const CHECKSUM = 'a'.repeat(64)
const OTHER = { provider: PROVIDER, model: 'other' }

it.each(LOCAL_LLM_MODELS)('reports $name weights without exposing paths or filenames', (model) => {
  const quantization = model.precisions[0]!.name
  const label = { provider: PROVIDER, model: model.name, quantization }

  for (const { fileName } of getLocalLLMWeightFiles(model, quantization)) {
    const stem = fileName.slice(0, -'.gguf'.length)

    expect(getPublicModel(PROVIDER, `/home/owner/models/${fileName}`)).toEqual(label)
    expect(getPublicModel(PROVIDER, `C:\\Users\\owner\\models\\${stem}-${CHECKSUM}.gguf`)).toEqual(label)
    expect(getPublicModel(PROVIDER, `${stem}-owner.gguf`)).toEqual(OTHER)
    expect(getPublicModel(PROVIDER, `${fileName}.bak`)).toEqual(OTHER)
    expect(isPublicModelLabel({ provider: PROVIDER, model: fileName })).toBe(false)
  }

  expect(getPublicModel(LLMProviders.SGLang, model.id)).toEqual({
    provider: LLMProviders.SGLang, model: model.name
  })
  for (const { name } of LOCAL_LLM_PRECISIONS) {
    expect(isPublicModelLabel({ ...label, quantization: name }))
      .toBe(model.precisions.some((precision) => precision.name === name))
  }
  expect(isPublicModelLabel({ ...label, provider: LLMProviders.SGLang })).toBe(false)
})

it('keeps private models and their quantization out of telemetry', () => {
  expect(getPublicModel(PROVIDER, 'C:\\Users\\owner\\My Private Model-Q4_K_M.gguf')).toEqual(OTHER)
  expect(isPublicModelLabel({ ...OTHER, quantization: 'Q4_K_M' })).toBe(false)
})
