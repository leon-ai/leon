import { Type, type Static } from '@sinclair/typebox'

export const DEFAULT_LLAMACPP_BASE_URL = 'http://127.0.0.1:8080/v1'

// Vision and cache precision are explicit choices in the editor. Omitted limits restore automatic sizing.
export const llamaCPPSettingsSchema = Type.Object({
  base_url: Type.String({ format: 'uri' }),
  vision_enabled: Type.Boolean({
    description: 'Load the local vision projector when available. Disable for text-only inference that leaves more memory for the model and its draft.'
  }),
  context_size: Type.Optional(Type.Integer({
    minimum: 1, maximum: Number.MAX_SAFE_INTEGER,
    description: 'Requested local context window in tokens. Omit to size it for the hardware automatically.'
  })),
  kv_cache_type: Type.Union([
    Type.Literal('q8_0'), Type.Literal('q4_0')
  ], {
    description: 'Quantization used for the local key-value cache. Lower precision reduces memory use.'
  }),
  memory_reserve_mib: Type.Optional(Type.Integer({
    minimum: 1, maximum: Number.MAX_SAFE_INTEGER,
    description: 'Memory in MiB to leave available when planning local model placement on the host and GPUs.'
  }))
}, { additionalProperties: false })

export type LlamaCPPSettings = Static<typeof llamaCPPSettingsSchema>
