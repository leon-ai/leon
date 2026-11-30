import type { LLMReasoningEffort } from './types'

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

// Bonsai's packing preserves its trained ternary weights. llmfit approximates
// throughput with a low-bit quant it understands, while llama.cpp fits the GGUF.
const BONSAI_PRECISIONS = [
  { name: 'Q2_0', llmfitQuantization: 'Q2_K', qualityPenalty: 0 }
] as const

export const LOCAL_LLM_PRECISIONS = [...ORNITH_PRECISIONS, ...BONSAI_PRECISIONS] as const

interface LocalLLMModel {
  id: string
  name: string
  repository: string
  projectorFileName: string
  precisions: readonly (typeof LOCAL_LLM_PRECISIONS)[number][]
  referenceQuality?: number
  reasoningEffortLevels?: readonly LLMReasoningEffort[]
}

// Limit setup to single-file builds supported by the managed llama.cpp runtime.
export const LOCAL_LLM_MODELS: readonly LocalLLMModel[] = [
  {
    id: 'ornith-ai/Ornith-1.5-9B',
    name: 'Ornith-1.5-9B',
    repository: 'ornith-ai/Ornith-1.5-9B-GGUF',
    projectorFileName: 'mmproj-Ornith-1.5-9B-BF16.gguf',
    precisions: ORNITH_PRECISIONS
  },
  {
    id: 'prism-ml/Ternary-Bonsai-2.5-27B',
    name: 'Ternary-Bonsai-2.5-27B',
    repository: 'prism-ml/Ternary-Bonsai-2.5-27B-GGUF',
    projectorFileName: 'Ternary-Bonsai-2.5-27B-mmproj-Q8_0.gguf',
    precisions: BONSAI_PRECISIONS,
    referenceQuality: 94,
    // The template renders low distinctly, but the model treats it like xhigh.
    reasoningEffortLevels: ['medium', 'xhigh']
  }
]

/**
 * Matches managed GGUF names, including copies with a checksum suffix.
 */
export function getLocalLLMModelForFile(filename: string): LocalLLMModel | undefined {
  if (!filename.endsWith('.gguf')) {
    return undefined
  }

  const stem = filename.slice(0, -'.gguf'.length)

  return LOCAL_LLM_MODELS.find(({ name, precisions }) =>
    precisions.some((precision) => {
      const base = `${name}-${precision.name}`

      return stem === base || stem.startsWith(`${base}-`)
    }))
}
