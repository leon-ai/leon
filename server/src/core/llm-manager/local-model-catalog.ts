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

// llmfit approximates the available quants. Native fitting uses both shards
// and the actual tensor types for every candidate.
const QWEN4_PRECISIONS = [
  { name: 'UD-Q8_K_XL', llmfitQuantization: 'Q8_0', qualityPenalty: 0 },
  { name: 'UD-Q6_K_XL', llmfitQuantization: 'Q6_K', qualityPenalty: 1 },
  { name: 'UD-Q5_K_M', llmfitQuantization: 'Q5_K_M', qualityPenalty: 2 },
  { name: 'UD-Q4_K_XL', llmfitQuantization: 'Q4_K_M', qualityPenalty: 4 },
  { name: 'UD-Q4_K_M', llmfitQuantization: 'Q4_K_M', qualityPenalty: 5 },
  { name: 'UD-IQ4_XS', llmfitQuantization: 'Q4_K_M', qualityPenalty: 6 }
] as const

export const LOCAL_LLM_PRECISIONS = [...ORNITH_PRECISIONS, ...QWEN4_PRECISIONS] as const
export const GGUF_TOKENIZER_KEYS = [
  'tokenizer.ggml.tokens', 'tokenizer.ggml.scores',
  'tokenizer.ggml.token_type', 'tokenizer.ggml.merges'
]
export const QWEN4_GGUF_ARCHITECTURE = 'qwen4exp'
export const ORNITH_GGUF_ARCHITECTURE = 'qwen35'
export const ORNITH_LOCAL_MODEL_NAME = 'Ornith-1.5-9B'
export const QWEN4_LOCAL_MODEL_ID = 'Qwen/Qwen4-35B-A3B'
const QWEN4_SHARD_SUFFIXES = ['00001-of-00002', '00002-of-00002']

interface LocalLLMModel {
  id: string
  name: string
  repository: string
  projectorFileName: string
  precisions: readonly (typeof LOCAL_LLM_PRECISIONS)[number][]
  referenceQuality: number
  reasoning: readonly LLMModelReasoning[]
  defaultReasoning: Exclude<LLMModelReasoning, 'auto'>
  defaultReasoningLabel: string
}

// BenchLM capability scores give setup a common full-precision reference for both model families.
// https://benchlm.ai/compare/ornith-1-5-9b-vs-qwen4-35b-a3b
export const LOCAL_LLM_MODELS: readonly LocalLLMModel[] = [
  {
    id: 'ornith-ai/Ornith-1.5-9B',
    name: ORNITH_LOCAL_MODEL_NAME,
    repository: 'ornith-ai/Ornith-1.5-9B-GGUF',
    projectorFileName: 'mmproj-Ornith-1.5-9B-BF16.gguf',
    precisions: ORNITH_PRECISIONS,
    referenceQuality: 35.5,
    reasoning: ['auto', 'on', 'none'],
    defaultReasoning: 'on',
    defaultReasoningLabel: 'On'
  },
  {
    id: QWEN4_LOCAL_MODEL_ID,
    name: 'Qwen4-35B-A3B',
    repository: 'unsloth/Qwen4-35B-A3B-GGUF',
    projectorFileName: 'mmproj-BF16.gguf',
    precisions: QWEN4_PRECISIONS,
    referenceQuality: 52.3,
    reasoning: ['auto', 'low', 'high', 'xhigh', 'none'],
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
    if (id === QWEN4_LOCAL_MODEL_ID) {
      return stem === name || stem.startsWith(`${name}-`)
    }

    return precisions.some((precision) => {
      const base = `${name}-${precision.name}`

      return stem === base || stem.startsWith(`${base}-`)
    })
  })
}
