import type { LLMModelReasoning } from './llm-model-catalog'

export const LLAMACPP_IMAGE_INPUTS = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const

// Quality deductions follow the pinned llmfit quantization policy. BF16 remains
// a candidate even though llmfit's automatic quantization ladder starts at Q8.
const ORNITH_PRECISIONS = [
  { name: 'BF16', qualityPenalty: 0 },
  { name: 'Q8_0', qualityPenalty: 0 },
  { name: 'Q6_K', qualityPenalty: 1 },
  { name: 'Q5_K_M', qualityPenalty: 2 },
  { name: 'Q4_K_M', qualityPenalty: 5 }
] as const

// Use the QAT conversion first. The smaller published quant gives 16 GiB
// devices a chance to keep the language model on the GPU at long context.
const GLIMMER_PRECISIONS = [
  { name: 'UD-Q4_K_XL', llmfitQuantization: 'Q4_K_M', qualityPenalty: 0 },
  { name: 'UD-Q3_K_XL', llmfitQuantization: 'Q3_K_M', qualityPenalty: 8 }
] as const

// llmfit approximates the available quants. Native fitting uses both shards
// and the actual tensor types for every candidate.
const QWEN4_PRECISIONS = [
  { name: 'UD-Q8_K_XL', llmfitQuantization: 'Q8_0', qualityPenalty: 0 },
  { name: 'UD-Q6_K', llmfitQuantization: 'Q6_K', qualityPenalty: 1 },
  { name: 'UD-Q4_K_XL', llmfitQuantization: 'Q4_K_M', qualityPenalty: 4 },
  { name: 'UD-Q3_K_XL', llmfitQuantization: 'Q3_K_M', qualityPenalty: 8 }
] as const

export const LOCAL_LLM_PRECISIONS = [...ORNITH_PRECISIONS, ...GLIMMER_PRECISIONS, ...QWEN4_PRECISIONS] as const
export const GGUF_TOKENIZER_KEYS = [
  'tokenizer.ggml.tokens', 'tokenizer.ggml.scores',
  'tokenizer.ggml.token_type', 'tokenizer.ggml.merges'
]
export const QWEN4_GGUF_ARCHITECTURE = 'qwen4exp'
export const ORNITH_GGUF_ARCHITECTURE = 'qwen35'
export const ORNITH_LOCAL_MODEL_NAME = 'Ornith-1.5-9B'
export const GLIMMER_LOCAL_MODEL_ID = 'meta-models/Muse-Glimmer-1.5-30B'
export const QWEN4_LOCAL_MODEL_ID = 'Qwen/Qwen4-35B-A3B'
const QWEN4_SHARD_SUFFIXES = ['00001-of-00002', '00002-of-00002']

interface LocalLLMModel {
  id: string
  name: string
  repository: string
  revision?: string
  projectorFileName: string
  draftFileName?: string
  precisions: readonly (typeof LOCAL_LLM_PRECISIONS)[number][]
  referenceQuality: number
  metalPrefillTPS: number
  minimumRuntimeBuild?: number
  reasoning: readonly LLMModelReasoning[]
  defaultReasoning: Exclude<LLMModelReasoning, 'auto'>
  defaultReasoningLabel: string
}

// Relative setup priorities on a 100-point scale, before quantization penalties.
// Metal reference rates are rounded llama.cpp measurements on an M5 Pro
// with roughly 10K uncached input tokens and full GPU placement.
export const LOCAL_LLM_MODELS: readonly LocalLLMModel[] = [
  {
    id: 'ornith-ai/Ornith-1.5-9B',
    name: ORNITH_LOCAL_MODEL_NAME,
    repository: 'ornith-ai/Ornith-1.5-9B-GGUF',
    projectorFileName: 'mmproj-Ornith-1.5-9B-BF16.gguf',
    precisions: ORNITH_PRECISIONS,
    referenceQuality: 65,
    metalPrefillTPS: 1_070,
    reasoning: ['auto', 'on', 'none'],
    defaultReasoning: 'on',
    defaultReasoningLabel: 'On'
  },
  {
    id: QWEN4_LOCAL_MODEL_ID,
    name: 'Qwen4-35B-A3B',
    repository: 'unsloth/Qwen4-35B-A3B-GGUF',
    // Dynamic v3.5 reuses earlier filenames. Mirrors may still serve older weights.
    revision: 'e1bd2361e113c6445bcacb4f1f9c8b99e46a2dda',
    projectorFileName: 'mmproj-BF16.gguf',
    precisions: QWEN4_PRECISIONS,
    referenceQuality: 95,
    metalPrefillTPS: 900,
    minimumRuntimeBuild: 13_002,
    reasoning: ['auto', 'low', 'high', 'xhigh', 'none'],
    defaultReasoning: 'high',
    defaultReasoningLabel: 'High'
  },
  {
    id: GLIMMER_LOCAL_MODEL_ID,
    name: 'Muse-Glimmer-1.5-30B',
    repository: 'unsloth/Muse-Glimmer-1.5-30B-GGUF',
    projectorFileName: 'mmproj-Muse-Glimmer-1.5-30B-Q4_K_M.gguf',
    draftFileName: 'dflash-Muse-Glimmer-1.5-30B-Q4_K_M.gguf',
    precisions: GLIMMER_PRECISIONS,
    referenceQuality: 100,
    metalPrefillTPS: 330,
    minimumRuntimeBuild: 13_489,
    reasoning: ['auto', 'low', 'medium', 'high', 'xhigh'],
    defaultReasoning: 'high',
    defaultReasoningLabel: 'High'
  }
]

/**
 * Returns the published files for a precision, starting with the GGUF entry
 * point that llama.cpp loads.
 */
export function getLocalLLMWeightFiles(model: LocalLLMModel, precision: string): {
  fileName: string
  repositoryPath: string
}[] {
  const stem = `${model.name}-${precision}`
  if (model.id === QWEN4_LOCAL_MODEL_ID) {
    return QWEN4_SHARD_SUFFIXES.map((suffix) => {
      const fileName = `${stem}-${suffix}.gguf`

      return { fileName, repositoryPath: `${precision}/${fileName}` }
    })
  }

  const fileName = `${stem}.gguf`

  return [{ fileName, repositoryPath: fileName }]
}

/**
 * Recognizes published model families for template defaults, independently of setup precision choices.
 */
export function getLocalLLMModelForFile(filename: string): LocalLLMModel | undefined {
  if (!filename.endsWith('.gguf')) {
    return undefined
  }

  const stem = filename.slice(0, -'.gguf'.length)

  return LOCAL_LLM_MODELS.find(({ id, name, precisions }) => {
    if (id === QWEN4_LOCAL_MODEL_ID || id === GLIMMER_LOCAL_MODEL_ID) {
      return stem === name || stem.startsWith(`${name}-`)
    }

    return precisions.some((precision) => {
      const base = `${name}-${precision.name}`

      return stem === base || stem.startsWith(`${base}-`)
    })
  })
}
