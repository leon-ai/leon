import { LLMProviders, type LLMReasoningEffort } from '@/core/llm-manager/types'

// Keep setup choices stable when providers or models are added to the catalog.
const SETUP_PROVIDER_ORDER = [
  LLMProviders.OpenAI,
  LLMProviders.Anthropic,
  LLMProviders.OpenRouter,
  LLMProviders.DeepSeek,
  LLMProviders.ZAI,
  LLMProviders.MoonshotAI,
  LLMProviders.MiniMax,
  LLMProviders.Mistral,
  LLMProviders.Celeris,
  LLMProviders.HuggingFace,
  LLMProviders.Groq,
  LLMProviders.Cerebras
]

const REASONING_EFFORTS = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max'
] as const satisfies readonly LLMReasoningEffort[]

export const LLM_MODEL_REASONING_VALUES = ['auto', 'on', ...REASONING_EFFORTS] as const
export const LLM_MODEL_SPEED_VALUES = ['auto', 'normal', 'fast'] as const

export type LLMModelReasoning = typeof LLM_MODEL_REASONING_VALUES[number]
export type LLMModelSpeed = typeof LLM_MODEL_SPEED_VALUES[number]

export enum LLMDefaultReasoningSource {
  Provider = 'provider-default',
  Fallback = 'leon-fallback',
  Unspecified = 'unspecified'
}

export enum DeferredToolLoading {
  AdditionalTools = 'additional-tools',
  InlineTools = 'inline-tools',
  ToolReferences = 'tool-references'
}

export interface LLMModelCatalogEntry {
  provider: LLMProviders
  model: string
  label: string
  recommended?: boolean
  supportsForcedToolChoice?: boolean
  supportsToolChoiceNone?: boolean
  supportsTemperature?: boolean
  supportsPromptCacheOptions?: boolean
  deferredToolLoading?: DeferredToolLoading
  supportsStructuredOutput?: boolean
  supportsPerMessageReasoning?: boolean
  // Verified endpoint capacity; omitted when the limit is unknown.
  contextWindowTokens?: number
  // Codex subscription defaults guide compaction when the connection reports no window.
  codexDefaultContextWindowTokens?: number
  // Some providers cap input separately from the combined context window.
  maxInputTokens?: number
  // Verified inline inputs supported by both this endpoint and Leon's adapter.
  // null means unverified; [] means no native media through this adapter.
  inputMediaTypes: readonly string[] | null
  // Only set for defaults verified for this exact provider/model endpoint.
  defaultReasoningEffort?: LLMReasoningEffort
  reasoning: readonly LLMModelReasoning[]
  speed: readonly LLMModelSpeed[]
}

const AUTO_REASONING = ['auto'] as const satisfies readonly LLMModelReasoning[]
const IMAGE_INPUTS = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const
const DOCUMENT_INPUTS = [...IMAGE_INPUTS, 'application/pdf'] as const
const VIDEO_INPUTS = [...IMAGE_INPUTS, 'video/mp4', 'video/webm'] as const
const AUDIO_INPUTS = ['audio/wav', 'audio/mpeg'] as const
const AUDIO_VIDEO_INPUTS = [...VIDEO_INPUTS, ...AUDIO_INPUTS] as const
const MULTIMODAL_INPUTS = [...AUDIO_VIDEO_INPUTS, 'application/pdf'] as const
const TOGGLE_REASONING = [
  'auto',
  'on',
  'none'
] as const satisfies readonly LLMModelReasoning[]
const OPENAI_GPT_56_REASONING = [
  'auto',
  'none',
  'low',
  'medium',
  'high',
  'xhigh',
  'max'
] as const satisfies readonly LLMModelReasoning[]
const OPENAI_GPT_6_REASONING = OPENAI_GPT_56_REASONING
const OPENAI_GPT_55_REASONING = [
  'auto',
  'none',
  'low',
  'medium',
  'high',
  'xhigh'
] as const satisfies readonly LLMModelReasoning[]
const OPENAI_GPT_54_REASONING = OPENAI_GPT_55_REASONING
const OPTIONAL_XHIGH_REASONING = [
  'auto',
  'none',
  'low',
  'medium',
  'high',
  'xhigh',
  'max'
] as const satisfies readonly LLMModelReasoning[]
const OPTIONAL_MAX_REASONING = [
  'auto',
  'none',
  'low',
  'medium',
  'high',
  'max'
] as const satisfies readonly LLMModelReasoning[]
const MANDATORY_XHIGH_REASONING = [
  'auto',
  'low',
  'medium',
  'high',
  'xhigh',
  'max'
] as const satisfies readonly LLMModelReasoning[]
const GPT_ASTRA_SOL_CAPABILITIES = {
  contextWindowTokens: 1_050_000,
  maxInputTokens: 922_000,
  reasoning: MANDATORY_XHIGH_REASONING,
  supportsTemperature: false,
  supportsStructuredOutput: true,
  inputMediaTypes: DOCUMENT_INPUTS
} as const
const CLAUDE_56_CAPABILITIES = {
  contextWindowTokens: 1_000_000,
  defaultReasoningEffort: 'medium',
  supportsForcedToolChoice: false,
  supportsTemperature: false,
  supportsStructuredOutput: true,
  reasoning: MANDATORY_XHIGH_REASONING,
  inputMediaTypes: DOCUMENT_INPUTS
} as const
const CLAUDE_56_MESSAGES_CAPABILITIES = {
  ...CLAUDE_56_CAPABILITIES,
  deferredToolLoading: DeferredToolLoading.InlineTools,
  supportsPerMessageReasoning: true
} as const
const OPENROUTER_GLM_52_REASONING = [
  'auto',
  'none',
  'high',
  'xhigh'
] as const satisfies readonly LLMModelReasoning[]
const ZAI_GLM_52_REASONING = [
  'auto',
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max'
] as const satisfies readonly LLMModelReasoning[]
const OPENROUTER_KIMI_K3_REASONING = [
  'auto',
  'none',
  'low',
  'high',
  'max'
] as const satisfies readonly LLMModelReasoning[]
const DEEPSEEK_REASONING = ['auto', 'none', 'low', 'high', 'max'] as const satisfies readonly LLMModelReasoning[]
const MOONSHOT_KIMI_K3_REASONING = [
  'auto',
  'low',
  'high',
  'max'
] as const satisfies readonly LLMModelReasoning[]
const AUTO_SPEED = ['auto'] as const satisfies readonly LLMModelSpeed[]
const GLM_MANDATORY_REASONING = ['auto', 'low', 'high', 'max'] as const satisfies readonly LLMModelReasoning[]
const MAGNUS_REASONING = ['auto', 'none', 'low', 'medium', 'xhigh'] as const satisfies readonly LLMModelReasoning[]
const GEMINI_REASONING = ['auto', 'low', 'medium', 'high'] as const satisfies readonly LLMModelReasoning[]
const GEMINI_HYDROGEN_REASONING = [...GEMINI_REASONING, 'xhigh'] as const satisfies readonly LLMModelReasoning[]
const GEMINI_HELIUM_REASONING = ['auto', 'minimal', 'low', 'medium', 'high', 'xhigh'] as const satisfies readonly LLMModelReasoning[]
const MUSE_GLIMMER_REASONING = ['auto', 'low', 'medium', 'high', 'xhigh'] as const satisfies readonly LLMModelReasoning[]
const MISTRAL_5_REASONING = ['auto', 'low', 'high', 'max'] as const satisfies readonly LLMModelReasoning[]
const MUSE_REASONING = ['auto', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const satisfies readonly LLMModelReasoning[]
const QWEN_REASONING = ['auto', 'none', 'low', 'medium', 'high'] as const satisfies readonly LLMModelReasoning[]
const ROUTABLE_SPEED = [
  'auto',
  'normal',
  'fast'
] as const satisfies readonly LLMModelSpeed[]

const MISTRAL_5_CAPABILITIES = {
  supportsStructuredOutput: true,
  defaultReasoningEffort: 'high',
  reasoning: MISTRAL_5_REASONING,
  inputMediaTypes: IMAGE_INPUTS
} as const
const MINIMAX_M4_CAPABILITIES = {
  provider: LLMProviders.MiniMax,
  contextWindowTokens: 1_000_000,
  defaultReasoningEffort: 'max',
  supportsTemperature: false,
  reasoning: MANDATORY_XHIGH_REASONING,
  speed: AUTO_SPEED,
  inputMediaTypes: IMAGE_INPUTS
} as const

/**
 * Leon's curated model catalog. Runtime discovery is deliberately avoided so
 * setup and command autocomplete remain deterministic and work offline.
 * Context capacities stay specific to each provider route.
 *
 * @see https://openrouter.ai/api/v1/models
 * @see https://developers.openai.com/api/docs/models
 * @see https://platform.claude.com/docs/en/models/overview
 * @see https://platform.minimax.io/docs/guides/text-generation
 */
export const LLM_MODEL_CATALOG: readonly LLMModelCatalogEntry[] = [
  /**
   * @see https://api-docs.deepseek.com/quick_start/pricing/
   * @see https://api-docs.deepseek.com/guides/thinking_mode/
   */
  {
    provider: LLMProviders.DeepSeek,
    model: 'deepseek-flash',
    deferredToolLoading: DeferredToolLoading.ToolReferences,
    contextWindowTokens: 1_048_576,
    label: 'DeepSeek-V4.1-Flash-1214',
    recommended: true,
    defaultReasoningEffort: 'high',
    reasoning: DEEPSEEK_REASONING,
    speed: AUTO_SPEED,
    inputMediaTypes: IMAGE_INPUTS
  },

  /**
   * @see https://docs.celeris.ai/models Fast diffusion model for short agentic calls.
   */
  {
    provider: LLMProviders.Celeris,
    model: 'celeris-1',
    contextWindowTokens: 131_072,
    label: 'Celeris 1',
    recommended: true,
    reasoning: AUTO_REASONING,
    speed: AUTO_SPEED,
    inputMediaTypes: ['image/png', 'image/jpeg']
  },
  /**
   * @see https://docs.celeris.ai/making-requests#reasoning
   */
  {
    provider: LLMProviders.Celeris,
    model: 'celeris-1-magnus',
    contextWindowTokens: 131_072,
    label: 'Celeris 1 Magnus',
    defaultReasoningEffort: 'low',
    reasoning: MAGNUS_REASONING,
    speed: AUTO_SPEED,
    inputMediaTypes: []
  },

  /**
   * @see https://openrouter.ai/openai/gpt-6.3-astra
   */
  {
    ...GPT_ASTRA_SOL_CAPABILITIES,
    provider: LLMProviders.OpenRouter,
    model: 'openai/gpt-6.3-astra',
    inputMediaTypes: [...DOCUMENT_INPUTS, ...AUDIO_INPUTS],
    label: 'openai/gpt-6.3-astra',
    recommended: true,
    defaultReasoningEffort: 'medium',
    speed: ROUTABLE_SPEED
  },
  /**
   * @see https://openrouter.ai/openai/gpt-6.2-astra
   */
  {
    ...GPT_ASTRA_SOL_CAPABILITIES,
    provider: LLMProviders.OpenRouter,
    model: 'openai/gpt-6.2-astra',
    label: 'openai/gpt-6.2-astra',
    defaultReasoningEffort: 'medium',
    speed: ROUTABLE_SPEED
  },
  /**
   * @see https://openrouter.ai/openai/gpt-6.2-sol
   */
  {
    ...GPT_ASTRA_SOL_CAPABILITIES,
    provider: LLMProviders.OpenRouter,
    model: 'openai/gpt-6.2-sol',
    label: 'openai/gpt-6.2-sol',
    defaultReasoningEffort: 'medium',
    speed: ROUTABLE_SPEED
  },
  /**
   * @see https://openrouter.ai/openai/gpt-6-astra
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'openai/gpt-6-astra',
    contextWindowTokens: 1_050_000,
    label: 'openai/gpt-6-astra',
    reasoning: MANDATORY_XHIGH_REASONING,
    speed: ROUTABLE_SPEED,
    supportsTemperature: false,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://openrouter.ai/openai/gpt-6-astra-pro
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'openai/gpt-6-astra-pro',
    contextWindowTokens: 1_050_000,
    label: 'openai/gpt-6-astra-pro',
    reasoning: MANDATORY_XHIGH_REASONING,
    speed: ROUTABLE_SPEED,
    supportsTemperature: false,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://openrouter.ai/openai/gpt-6.1-sol
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'openai/gpt-6.1-sol',
    contextWindowTokens: 1_050_000,
    label: 'openai/gpt-6.1-sol',
    reasoning: MANDATORY_XHIGH_REASONING,
    speed: ROUTABLE_SPEED,
    supportsTemperature: false,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://openrouter.ai/openai/gpt-6.1-sol-pro
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'openai/gpt-6.1-sol-pro',
    contextWindowTokens: 1_050_000,
    label: 'openai/gpt-6.1-sol-pro',
    defaultReasoningEffort: 'medium',
    supportsTemperature: false,
    reasoning: MANDATORY_XHIGH_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://openrouter.ai/openai/gpt-6.1-terra-pro
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'openai/gpt-6.1-terra-pro',
    contextWindowTokens: 1_050_000,
    label: 'openai/gpt-6.1-terra-pro',
    defaultReasoningEffort: 'medium',
    supportsTemperature: false,
    reasoning: MANDATORY_XHIGH_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://openrouter.ai/openai/gpt-6.1-terra
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'openai/gpt-6.1-terra',
    contextWindowTokens: 1_050_000,
    label: 'openai/gpt-6.1-terra',
    defaultReasoningEffort: 'medium',
    reasoning: OPENAI_GPT_6_REASONING,
    speed: ROUTABLE_SPEED,
    supportsTemperature: false,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://openrouter.ai/openai/gpt-6-sol
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'openai/gpt-6-sol',
    contextWindowTokens: 1_050_000,
    label: 'openai/gpt-6-sol',
    reasoning: OPENAI_GPT_6_REASONING,
    speed: ROUTABLE_SPEED,
    supportsTemperature: false,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://openrouter.ai/openai/gpt-6-sol-pro
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'openai/gpt-6-sol-pro',
    contextWindowTokens: 1_050_000,
    label: 'openai/gpt-6-sol-pro',
    reasoning: OPENAI_GPT_6_REASONING,
    speed: ROUTABLE_SPEED,
    supportsTemperature: false,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://openrouter.ai/openai/gpt-6-luna
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'openai/gpt-6-luna',
    contextWindowTokens: 1_050_000,
    label: 'openai/gpt-6-luna',
    reasoning: OPENAI_GPT_6_REASONING,
    speed: ROUTABLE_SPEED,
    supportsTemperature: false,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://openrouter.ai/openai/gpt-6-luna-pro
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'openai/gpt-6-luna-pro',
    contextWindowTokens: 1_050_000,
    label: 'openai/gpt-6-luna-pro',
    reasoning: OPENAI_GPT_6_REASONING,
    speed: ROUTABLE_SPEED,
    supportsTemperature: false,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://openrouter.ai/openai/gpt-5.6-sol Model-specific reasoning support.
   * @see https://openrouter.ai/docs/guides/routing/model-variants/nitro Model-specific fast routing.
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'openai/gpt-5.6-sol',
    contextWindowTokens: 1_050_000,
    label: 'openai/gpt-5.6-sol',
    reasoning: OPENAI_GPT_56_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://openrouter.ai/openai/gpt-5.6-terra Model-specific reasoning support.
   * @see https://openrouter.ai/docs/guides/routing/model-variants/nitro Model-specific fast routing.
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'openai/gpt-5.6-terra',
    contextWindowTokens: 1_050_000,
    label: 'openai/gpt-5.6-terra',
    reasoning: OPENAI_GPT_56_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://openrouter.ai/openai/gpt-5.6-luna Model-specific reasoning support.
   * @see https://openrouter.ai/docs/guides/routing/model-variants/nitro Model-specific fast routing.
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'openai/gpt-5.6-luna',
    contextWindowTokens: 1_050_000,
    label: 'openai/gpt-5.6-luna',
    reasoning: OPENAI_GPT_56_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://openrouter.ai/openai/gpt-5.5 Model-specific reasoning support.
   * @see https://openrouter.ai/docs/guides/routing/model-variants/nitro Model-specific fast routing.
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'openai/gpt-5.5',
    contextWindowTokens: 1_050_000,
    label: 'openai/gpt-5.5',
    reasoning: OPENAI_GPT_55_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://openrouter.ai/openai/gpt-5.4 Model-specific reasoning support.
   * @see https://openrouter.ai/docs/guides/routing/model-variants/nitro Model-specific fast routing.
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'openai/gpt-5.4',
    contextWindowTokens: 1_050_000,
    label: 'openai/gpt-5.4',
    reasoning: OPENAI_GPT_54_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://openrouter.ai/openai/gpt-5.4-mini Model-specific reasoning support.
   * @see https://openrouter.ai/docs/guides/routing/model-variants/nitro Model-specific fast routing.
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'openai/gpt-5.4-mini',
    contextWindowTokens: 400_000,
    label: 'openai/gpt-5.4-mini',
    reasoning: OPENAI_GPT_54_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://openrouter.ai/anthropic/claude-opus-5.6
   */
  {
    ...CLAUDE_56_CAPABILITIES,
    provider: LLMProviders.OpenRouter,
    model: 'anthropic/claude-opus-5.6',
    label: 'anthropic/claude-opus-5.6',
    recommended: true,
    speed: ROUTABLE_SPEED
  },
  /**
   * @see https://openrouter.ai/anthropic/claude-sonnet-5.6
   */
  {
    ...CLAUDE_56_CAPABILITIES,
    provider: LLMProviders.OpenRouter,
    model: 'anthropic/claude-sonnet-5.6',
    label: 'anthropic/claude-sonnet-5.6',
    speed: ROUTABLE_SPEED
  },
  /**
   * @see https://openrouter.ai/anthropic/claude-opus-5.5
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'anthropic/claude-opus-5.5',
    contextWindowTokens: 1_000_000,
    label: 'anthropic/claude-opus-5.5',
    supportsForcedToolChoice: false,
    reasoning: MANDATORY_XHIGH_REASONING,
    speed: ROUTABLE_SPEED,
    supportsTemperature: false,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://openrouter.ai/anthropic/claude-haiku-5.5
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'anthropic/claude-haiku-5.5',
    contextWindowTokens: 1_000_000,
    label: 'anthropic/claude-haiku-5.5',
    supportsForcedToolChoice: true,
    supportsTemperature: false,
    reasoning: OPTIONAL_XHIGH_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://openrouter.ai/anthropic/claude-fable-5.2
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'anthropic/claude-fable-5.2',
    contextWindowTokens: 1_000_000,
    label: 'anthropic/claude-fable-5.2',
    defaultReasoningEffort: 'high',
    supportsForcedToolChoice: false,
    supportsTemperature: false,
    reasoning: MANDATORY_XHIGH_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://openrouter.ai/anthropic/claude-sonnet-5.5
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'anthropic/claude-sonnet-5.5',
    contextWindowTokens: 1_000_000,
    label: 'anthropic/claude-sonnet-5.5',
    defaultReasoningEffort: 'high',
    supportsForcedToolChoice: false,
    supportsTemperature: false,
    reasoning: MANDATORY_XHIGH_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://openrouter.ai/anthropic/claude-fable-5.1
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'anthropic/claude-fable-5.1',
    contextWindowTokens: 1_000_000,
    label: 'anthropic/claude-fable-5.1',
    reasoning: MANDATORY_XHIGH_REASONING,
    speed: ROUTABLE_SPEED,
    supportsForcedToolChoice: false,
    supportsTemperature: false,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://openrouter.ai/anthropic/claude-fable-5 Model-specific reasoning support.
   * @see https://openrouter.ai/docs/guides/routing/model-variants/nitro Model-specific fast routing.
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'anthropic/claude-fable-5',
    contextWindowTokens: 1_000_000,
    label: 'anthropic/claude-fable-5',
    reasoning: MANDATORY_XHIGH_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://openrouter.ai/anthropic/claude-opus-5 Model-specific reasoning support.
   * @see https://openrouter.ai/docs/guides/routing/model-variants/nitro Model-specific fast routing.
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'anthropic/claude-opus-5',
    contextWindowTokens: 1_000_000,
    label: 'anthropic/claude-opus-5',
    reasoning: OPTIONAL_XHIGH_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://openrouter.ai/anthropic/claude-opus-4.8 Model-specific reasoning support.
   * @see https://openrouter.ai/docs/guides/routing/model-variants/nitro Model-specific fast routing.
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'anthropic/claude-opus-4.8',
    contextWindowTokens: 1_000_000,
    label: 'anthropic/claude-opus-4.8',
    reasoning: OPTIONAL_XHIGH_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://openrouter.ai/anthropic/claude-opus-4.7 Model-specific reasoning support.
   * @see https://openrouter.ai/docs/guides/routing/model-variants/nitro Model-specific fast routing.
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'anthropic/claude-opus-4.7',
    contextWindowTokens: 1_000_000,
    label: 'anthropic/claude-opus-4.7',
    reasoning: OPTIONAL_XHIGH_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://openrouter.ai/anthropic/claude-opus-4.6 Model-specific reasoning support.
   * @see https://openrouter.ai/docs/guides/routing/model-variants/nitro Model-specific fast routing.
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'anthropic/claude-opus-4.6',
    contextWindowTokens: 1_000_000,
    label: 'anthropic/claude-opus-4.6',
    reasoning: OPTIONAL_MAX_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://openrouter.ai/anthropic/claude-sonnet-4.6 Model-specific reasoning support.
   * @see https://openrouter.ai/docs/guides/routing/model-variants/nitro Model-specific fast routing.
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'anthropic/claude-sonnet-4.6',
    contextWindowTokens: 1_000_000,
    label: 'anthropic/claude-sonnet-4.6',
    reasoning: OPTIONAL_MAX_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://openrouter.ai/google/gemini-4-carbon
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'google/gemini-4-carbon',
    contextWindowTokens: 1_048_576,
    label: 'google/gemini-4-carbon',
    defaultReasoningEffort: 'medium',
    reasoning: GEMINI_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: MULTIMODAL_INPUTS
  },
  /**
   * @see https://openrouter.ai/google/gemini-4-hydrogen
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'google/gemini-4-hydrogen',
    contextWindowTokens: 1_048_576,
    label: 'google/gemini-4-hydrogen',
    defaultReasoningEffort: 'medium',
    reasoning: GEMINI_HYDROGEN_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: MULTIMODAL_INPUTS
  },
  /**
   * @see https://openrouter.ai/google/gemini-helium
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'google/gemini-helium',
    contextWindowTokens: 1_048_576,
    label: 'google/gemini-helium',
    defaultReasoningEffort: 'medium',
    supportsStructuredOutput: true,
    reasoning: GEMINI_HELIUM_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: MULTIMODAL_INPUTS
  },
  /**
   * @see https://openrouter.ai/google/gemini-3.8-flash
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'google/gemini-3.8-flash',
    contextWindowTokens: 1_048_576,
    label: 'google/gemini-3.8-flash',
    reasoning: GEMINI_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: MULTIMODAL_INPUTS
  },
  /**
   * @see https://openrouter.ai/google/gemini-3.5-flash-lite Reasoning is mandatory for this endpoint.
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'google/gemini-3.5-flash-lite',
    contextWindowTokens: 1_048_576,
    label: 'google/gemini-3.5-flash-lite',
    reasoning: AUTO_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: MULTIMODAL_INPUTS
  },
  /**
   * @see https://openrouter.ai/meta/muse-ember
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'meta/muse-ember',
    contextWindowTokens: 1_048_576,
    label: 'meta/muse-ember',
    supportsForcedToolChoice: false,
    supportsToolChoiceNone: false,
    defaultReasoningEffort: 'max',
    reasoning: MUSE_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: MULTIMODAL_INPUTS
  },
  /**
   * @see https://openrouter.ai/meta/muse-spark-1.3
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'meta/muse-spark-1.3',
    contextWindowTokens: 1_048_576,
    label: 'meta/muse-spark-1.3',
    reasoning: MUSE_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: MULTIMODAL_INPUTS
  },
  /**
   * @see https://openrouter.ai/meta/muse-glimmer-1.5
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'meta/muse-glimmer-1.5',
    contextWindowTokens: 1_048_576,
    label: 'meta/muse-glimmer-1.5',
    defaultReasoningEffort: 'medium',
    supportsStructuredOutput: true,
    reasoning: MUSE_GLIMMER_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: VIDEO_INPUTS
  },
  /**
   * @see https://openrouter.ai/mistralai/mistral-5-flash
   */
  {
    ...MISTRAL_5_CAPABILITIES,
    provider: LLMProviders.OpenRouter,
    model: 'mistralai/mistral-5-flash',
    contextWindowTokens: 1_048_576,
    label: 'mistralai/mistral-5-flash (preview)',
    speed: ROUTABLE_SPEED
  },
  /**
   * @see https://openrouter.ai/mistralai/mistral-5-nano
   */
  {
    ...MISTRAL_5_CAPABILITIES,
    provider: LLMProviders.OpenRouter,
    model: 'mistralai/mistral-5-nano',
    contextWindowTokens: 1_048_576,
    label: 'mistralai/mistral-5-nano (preview)',
    speed: ROUTABLE_SPEED
  },
  /**
   * @see https://openrouter.ai/qwen/qwen3.8-flash
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'qwen/qwen3.8-flash',
    contextWindowTokens: 1_000_000,
    label: 'qwen/qwen3.8-flash',
    reasoning: TOGGLE_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: VIDEO_INPUTS
  },
  /**
   * @see https://openrouter.ai/xiaomi/mimo-v2.6-pro Model-specific reasoning support.
   * @see https://openrouter.ai/docs/guides/routing/model-variants/nitro Model-specific fast routing.
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'xiaomi/mimo-v2.6-pro',
    contextWindowTokens: 1_050_000,
    label: 'xiaomi/mimo-v2.6-pro',
    reasoning: TOGGLE_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: AUDIO_VIDEO_INPUTS
  },
  /**
   * @see https://openrouter.ai/xiaomi/mimo-v2.6-flash
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'xiaomi/mimo-v2.6-flash',
    contextWindowTokens: 1_050_000,
    label: 'xiaomi/mimo-v2.6-flash',
    reasoning: TOGGLE_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: AUDIO_VIDEO_INPUTS
  },
  /**
   * @see https://openrouter.ai/xiaomi/mimo-v2.6-pro-ultraspeed Dedicated model, distinct from OpenRouter fast routing.
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'xiaomi/mimo-v2.6-pro-ultraspeed',
    contextWindowTokens: 1_048_576,
    label: 'xiaomi/mimo-v2.6-pro-ultraspeed',
    reasoning: TOGGLE_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: AUDIO_VIDEO_INPUTS
  },
  /**
   * @see https://openrouter.ai/z-ai/glm-5.4
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'z-ai/glm-5.4',
    contextWindowTokens: 1_048_576,
    label: 'z-ai/glm-5.4',
    reasoning: GLM_MANDATORY_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: VIDEO_INPUTS
  },
  /**
   * @see https://openrouter.ai/z-ai/glm-5.3
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'z-ai/glm-5.3',
    contextWindowTokens: 1_048_576,
    label: 'z-ai/glm-5.3',
    reasoning: GLM_MANDATORY_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: []
  },
  /**
   * @see https://openrouter.ai/z-ai/glm-5.3-flashx
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'z-ai/glm-5.3-flashx',
    contextWindowTokens: 1_048_576,
    label: 'z-ai/glm-5.3-flashx',
    defaultReasoningEffort: 'max',
    reasoning: GLM_MANDATORY_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: VIDEO_INPUTS
  },
  /**
   * @see https://openrouter.ai/z-ai/glm-5.3-flash
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'z-ai/glm-5.3-flash',
    contextWindowTokens: 1_048_576,
    label: 'z-ai/glm-5.3-flash',
    reasoning: GLM_MANDATORY_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: VIDEO_INPUTS
  },
  /**
   * @see https://openrouter.ai/z-ai/glm-5.2 Model-specific reasoning support.
   * @see https://openrouter.ai/docs/guides/routing/model-variants/nitro Model-specific fast routing.
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'z-ai/glm-5.2',
    contextWindowTokens: 1_048_576,
    label: 'z-ai/glm-5.2',
    reasoning: OPENROUTER_GLM_52_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: []
  },
  /**
   * @see https://openrouter.ai/z-ai/glm-5.1 Model-specific reasoning support.
   * @see https://openrouter.ai/docs/guides/routing/model-variants/nitro Model-specific fast routing.
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'z-ai/glm-5.1',
    contextWindowTokens: 204_800,
    label: 'z-ai/glm-5.1',
    reasoning: TOGGLE_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: []
  },
  /**
   * @see https://openrouter.ai/z-ai/glm-5-turbo Model-specific reasoning support.
   * @see https://openrouter.ai/docs/guides/routing/model-variants/nitro Model-specific fast routing.
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'z-ai/glm-5-turbo',
    contextWindowTokens: 202_752,
    label: 'z-ai/glm-5-turbo',
    reasoning: TOGGLE_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: []
  },
  /**
   * @see https://openrouter.ai/moonshotai/kimi-k3.1-pro Model-specific reasoning support.
   * @see https://openrouter.ai/docs/guides/routing/model-variants/nitro Model-specific fast routing.
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'moonshotai/kimi-k3.1-pro',
    contextWindowTokens: 1_048_576,
    label: 'moonshotai/kimi-k3.1-pro',
    recommended: true,
    supportsForcedToolChoice: true,
    supportsTemperature: false,
    defaultReasoningEffort: 'max',
    reasoning: OPENROUTER_KIMI_K3_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: VIDEO_INPUTS
  },
  /**
   * @see https://openrouter.ai/moonshotai/kimi-k3 Model-specific reasoning support.
   * @see https://openrouter.ai/docs/guides/routing/model-variants/nitro Model-specific fast routing.
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'moonshotai/kimi-k3',
    contextWindowTokens: 1_048_576,
    label: 'moonshotai/kimi-k3',
    reasoning: OPENROUTER_KIMI_K3_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: VIDEO_INPUTS
  },
  /**
   * @see https://openrouter.ai/deepseek/deepseek-v4.1-flash-1214
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'deepseek/deepseek-v4.1-flash-1214',
    contextWindowTokens: 1_048_576,
    label: 'deepseek/deepseek-v4.1-flash-1214',
    reasoning: DEEPSEEK_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: IMAGE_INPUTS
  },
  /**
   * @see https://openrouter.ai/minimax/minimax-m4
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'minimax/minimax-m4',
    contextWindowTokens: 1_000_000,
    label: 'minimax/minimax-m4',
    reasoning: MANDATORY_XHIGH_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: VIDEO_INPUTS
  },
  /**
   * @see https://openrouter.ai/minimax/minimax-m3.1-flash:free
   */
  {
    provider: LLMProviders.OpenRouter,
    model: 'minimax/minimax-m3.1-flash:free',
    contextWindowTokens: 1_000_000,
    label: 'minimax/minimax-m3.1-flash:free',
    reasoning: MANDATORY_XHIGH_REASONING,
    speed: AUTO_SPEED,
    inputMediaTypes: VIDEO_INPUTS
  },

  /**
   * @see https://developers.openai.com/api/docs/models/gpt-6.3-astra
   */
  {
    ...GPT_ASTRA_SOL_CAPABILITIES,
    provider: LLMProviders.OpenAI,
    model: 'gpt-6.3-astra',
    inputMediaTypes: [...MULTIMODAL_INPUTS, 'audio/ogg', 'audio/mp4', 'video/quicktime'],
    codexDefaultContextWindowTokens: 272_000,
    deferredToolLoading: DeferredToolLoading.AdditionalTools,
    label: 'GPT-6.3 Astra',
    recommended: true,
    supportsPromptCacheOptions: true,
    speed: ROUTABLE_SPEED
  },
  /**
   * @see https://developers.openai.com/api/docs/models/gpt-6.2-astra
   */
  {
    ...GPT_ASTRA_SOL_CAPABILITIES,
    provider: LLMProviders.OpenAI,
    model: 'gpt-6.2-astra',
    codexDefaultContextWindowTokens: 272_000,
    deferredToolLoading: DeferredToolLoading.AdditionalTools,
    label: 'GPT-6.2 Astra',
    supportsPromptCacheOptions: true,
    speed: ROUTABLE_SPEED
  },
  /**
   * @see https://developers.openai.com/api/docs/models/gpt-6.2-sol
   */
  {
    ...GPT_ASTRA_SOL_CAPABILITIES,
    provider: LLMProviders.OpenAI,
    model: 'gpt-6.2-sol',
    codexDefaultContextWindowTokens: 500_000,
    deferredToolLoading: DeferredToolLoading.AdditionalTools,
    label: 'GPT-6.2 Sol',
    supportsPromptCacheOptions: true,
    speed: ROUTABLE_SPEED
  },
  /**
   * @see https://developers.openai.com/api/docs/models/gpt-6-astra
   */
  {
    provider: LLMProviders.OpenAI,
    supportsStructuredOutput: true,
    model: 'gpt-6-astra',
    deferredToolLoading: DeferredToolLoading.AdditionalTools,
    supportsPromptCacheOptions: true,
    contextWindowTokens: 1_050_000,
    label: 'GPT-6 Astra',
    reasoning: MANDATORY_XHIGH_REASONING,
    speed: ROUTABLE_SPEED,
    supportsTemperature: false,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://developers.openai.com/api/docs/models/gpt-6.1-sol
   */
  {
    provider: LLMProviders.OpenAI,
    supportsStructuredOutput: true,
    model: 'gpt-6.1-sol',
    codexDefaultContextWindowTokens: 500_000,
    deferredToolLoading: DeferredToolLoading.AdditionalTools,
    supportsPromptCacheOptions: true,
    contextWindowTokens: 1_050_000,
    label: 'GPT-6.1 Sol',
    defaultReasoningEffort: 'medium',
    reasoning: MANDATORY_XHIGH_REASONING,
    speed: ROUTABLE_SPEED,
    supportsTemperature: false,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://developers.openai.com/api/docs/models/gpt-6.1-terra
   */
  {
    provider: LLMProviders.OpenAI,
    supportsStructuredOutput: true,
    model: 'gpt-6.1-terra',
    deferredToolLoading: DeferredToolLoading.AdditionalTools,
    supportsPromptCacheOptions: true,
    contextWindowTokens: 1_050_000,
    label: 'GPT-6.1 Terra',
    defaultReasoningEffort: 'medium',
    reasoning: OPENAI_GPT_6_REASONING,
    speed: ROUTABLE_SPEED,
    supportsTemperature: false,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://developers.openai.com/api/docs/models/gpt-6-sol
   */
  {
    provider: LLMProviders.OpenAI,
    supportsStructuredOutput: true,
    model: 'gpt-6-sol',
    deferredToolLoading: DeferredToolLoading.AdditionalTools,
    supportsPromptCacheOptions: true,
    contextWindowTokens: 1_050_000,
    label: 'GPT-6 Sol',
    reasoning: OPENAI_GPT_6_REASONING,
    speed: ROUTABLE_SPEED,
    supportsTemperature: false,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://developers.openai.com/api/docs/models/gpt-6-luna
   */
  {
    provider: LLMProviders.OpenAI,
    supportsStructuredOutput: true,
    model: 'gpt-6-luna',
    deferredToolLoading: DeferredToolLoading.AdditionalTools,
    supportsPromptCacheOptions: true,
    contextWindowTokens: 1_050_000,
    label: 'GPT-6 Luna',
    reasoning: OPENAI_GPT_6_REASONING,
    speed: ROUTABLE_SPEED,
    supportsTemperature: false,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://developers.openai.com/api/docs/models/gpt-5.6-sol Model-specific reasoning support.
   * @see https://developers.openai.com/api/docs/guides/fast-mode Model-specific fast service tier.
   */
  {
    provider: LLMProviders.OpenAI,
    supportsStructuredOutput: true,
    model: 'gpt-5.6-sol',
    deferredToolLoading: DeferredToolLoading.AdditionalTools,
    supportsPromptCacheOptions: true,
    contextWindowTokens: 1_050_000,
    label: 'GPT-5.6 Sol',
    reasoning: OPENAI_GPT_56_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://developers.openai.com/api/docs/models/gpt-5.6-terra Model-specific reasoning support.
   * @see https://developers.openai.com/api/docs/guides/fast-mode Model-specific fast service tier.
   */
  {
    provider: LLMProviders.OpenAI,
    supportsStructuredOutput: true,
    model: 'gpt-5.6-terra',
    deferredToolLoading: DeferredToolLoading.AdditionalTools,
    supportsPromptCacheOptions: true,
    contextWindowTokens: 1_050_000,
    label: 'GPT-5.6 Terra',
    reasoning: OPENAI_GPT_56_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://developers.openai.com/api/docs/models/gpt-5.6-luna Model-specific reasoning support.
   * @see https://developers.openai.com/api/docs/guides/fast-mode Model-specific fast service tier.
   */
  {
    provider: LLMProviders.OpenAI,
    supportsStructuredOutput: true,
    model: 'gpt-5.6-luna',
    deferredToolLoading: DeferredToolLoading.AdditionalTools,
    supportsPromptCacheOptions: true,
    contextWindowTokens: 1_050_000,
    label: 'GPT-5.6 Luna',
    reasoning: OPENAI_GPT_56_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://developers.openai.com/api/docs/models/gpt-5.5 Model-specific reasoning support.
   * @see https://developers.openai.com/api/docs/guides/fast-mode Model-specific fast service tier.
   */
  {
    provider: LLMProviders.OpenAI,
    supportsStructuredOutput: true,
    model: 'gpt-5.5',
    deferredToolLoading: DeferredToolLoading.AdditionalTools,
    contextWindowTokens: 1_050_000,
    label: 'GPT-5.5',
    reasoning: OPENAI_GPT_55_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://developers.openai.com/api/docs/models/gpt-5.4 Model-specific reasoning support.
   * @see https://developers.openai.com/api/docs/guides/fast-mode Model-specific fast service tier.
   */
  {
    provider: LLMProviders.OpenAI,
    supportsStructuredOutput: true,
    model: 'gpt-5.4',
    deferredToolLoading: DeferredToolLoading.AdditionalTools,
    contextWindowTokens: 1_050_000,
    label: 'GPT-5.4',
    reasoning: OPENAI_GPT_54_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://developers.openai.com/api/docs/models/gpt-5.4-mini Model-specific reasoning support.
   */
  {
    provider: LLMProviders.OpenAI,
    supportsStructuredOutput: true,
    model: 'gpt-5.4-mini',
    deferredToolLoading: DeferredToolLoading.AdditionalTools,
    contextWindowTokens: 400_000,
    label: 'GPT-5.4 mini',
    reasoning: OPENAI_GPT_54_REASONING,
    speed: AUTO_SPEED,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://developers.openai.com/api/docs/models/gpt-5.4-nano Model-specific reasoning support.
   */
  {
    provider: LLMProviders.OpenAI,
    supportsStructuredOutput: true,
    model: 'gpt-5.4-nano',
    contextWindowTokens: 400_000,
    label: 'GPT-5.4 nano',
    reasoning: OPENAI_GPT_54_REASONING,
    speed: AUTO_SPEED,
    inputMediaTypes: DOCUMENT_INPUTS
  },

  /**
   * @see https://platform.claude.com/docs/en/models/opus-5-6/overview
   */
  {
    ...CLAUDE_56_MESSAGES_CAPABILITIES,
    provider: LLMProviders.Anthropic,
    model: 'claude-opus-5-6',
    label: 'Claude Opus 5.6',
    recommended: true,
    speed: ROUTABLE_SPEED
  },
  /**
   * @see https://platform.claude.com/docs/en/models/sonnet-5-6/overview
   */
  {
    ...CLAUDE_56_MESSAGES_CAPABILITIES,
    provider: LLMProviders.Anthropic,
    model: 'claude-sonnet-5-6',
    label: 'Claude Sonnet 5.6',
    speed: AUTO_SPEED
  },
  /**
   * @see https://platform.claude.com/docs/en/models/opus-5-5/overview
   */
  {
    provider: LLMProviders.Anthropic,
    supportsStructuredOutput: true,
    model: 'claude-opus-5-5',
    deferredToolLoading: DeferredToolLoading.InlineTools,
    supportsPerMessageReasoning: true,
    contextWindowTokens: 1_000_000,
    label: 'Claude Opus 5.5',
    supportsForcedToolChoice: false,
    defaultReasoningEffort: 'medium',
    reasoning: MANDATORY_XHIGH_REASONING,
    speed: ROUTABLE_SPEED,
    supportsTemperature: false,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://platform.claude.com/docs/en/models/haiku-5-5/overview
   * @see https://platform.claude.com/docs/en/models/haiku-5-5/migration-guide
   */
  {
    provider: LLMProviders.Anthropic,
    supportsStructuredOutput: true,
    model: 'claude-haiku-5-5',
    deferredToolLoading: DeferredToolLoading.InlineTools,
    supportsPerMessageReasoning: true,
    contextWindowTokens: 1_000_000,
    label: 'Claude Haiku 5.5',
    supportsForcedToolChoice: true,
    supportsTemperature: false,
    defaultReasoningEffort: 'medium',
    reasoning: OPTIONAL_XHIGH_REASONING,
    speed: AUTO_SPEED,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://platform.claude.com/docs/en/models/fable-5-2/overview
   */
  {
    provider: LLMProviders.Anthropic,
    model: 'claude-fable-5-2',
    deferredToolLoading: DeferredToolLoading.InlineTools,
    contextWindowTokens: 1_000_000,
    label: 'Claude Fable 5.2',
    supportsStructuredOutput: true,
    supportsPerMessageReasoning: true,
    defaultReasoningEffort: 'high',
    supportsForcedToolChoice: false,
    supportsTemperature: false,
    reasoning: MANDATORY_XHIGH_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://platform.claude.com/docs/en/models/mythos-5-2/overview
   */
  {
    provider: LLMProviders.Anthropic,
    model: 'claude-mythos-5-2',
    deferredToolLoading: DeferredToolLoading.InlineTools,
    contextWindowTokens: 1_000_000,
    label: 'Claude Mythos 5.2 (verification required)',
    supportsStructuredOutput: true,
    supportsPerMessageReasoning: true,
    defaultReasoningEffort: 'high',
    supportsForcedToolChoice: false,
    supportsTemperature: false,
    reasoning: MANDATORY_XHIGH_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://platform.claude.com/docs/en/models/sonnet-5-5/overview
   */
  {
    provider: LLMProviders.Anthropic,
    model: 'claude-sonnet-5-5',
    deferredToolLoading: DeferredToolLoading.InlineTools,
    contextWindowTokens: 1_000_000,
    label: 'Claude Sonnet 5.5',
    supportsStructuredOutput: true,
    supportsPerMessageReasoning: true,
    defaultReasoningEffort: 'high',
    supportsForcedToolChoice: false,
    supportsTemperature: false,
    reasoning: MANDATORY_XHIGH_REASONING,
    speed: AUTO_SPEED,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://platform.claude.com/docs/en/models/fable-5-1/overview
   */
  {
    provider: LLMProviders.Anthropic,
    supportsStructuredOutput: true,
    model: 'claude-fable-5-1',
    deferredToolLoading: DeferredToolLoading.InlineTools,
    supportsPerMessageReasoning: true,
    contextWindowTokens: 1_000_000,
    label: 'Claude Fable 5.1',
    defaultReasoningEffort: 'high',
    reasoning: MANDATORY_XHIGH_REASONING,
    speed: AUTO_SPEED,
    supportsForcedToolChoice: false,
    supportsTemperature: false,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://platform.claude.com/docs/en/models/mythos-5-1/overview
   */
  {
    provider: LLMProviders.Anthropic,
    supportsStructuredOutput: true,
    model: 'claude-mythos-5-1',
    deferredToolLoading: DeferredToolLoading.InlineTools,
    supportsPerMessageReasoning: true,
    contextWindowTokens: 1_000_000,
    label: 'Claude Mythos 5.1 (invite only)',
    defaultReasoningEffort: 'high',
    reasoning: MANDATORY_XHIGH_REASONING,
    speed: AUTO_SPEED,
    supportsForcedToolChoice: false,
    supportsTemperature: false,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://platform.claude.com/docs/en/build-with-claude/effort Model-specific reasoning support.
   */
  {
    provider: LLMProviders.Anthropic,
    supportsStructuredOutput: true,
    model: 'claude-fable-5',
    deferredToolLoading: DeferredToolLoading.InlineTools,
    contextWindowTokens: 1_000_000,
    label: 'Claude Fable 5',
    defaultReasoningEffort: 'high',
    reasoning: MANDATORY_XHIGH_REASONING,
    speed: AUTO_SPEED,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://platform.claude.com/docs/en/build-with-claude/effort Model-specific reasoning support.
   * @see https://platform.claude.com/docs/en/build-with-claude/fast-mode Model-specific fast mode.
   */
  {
    provider: LLMProviders.Anthropic,
    supportsStructuredOutput: true,
    model: 'claude-opus-5',
    deferredToolLoading: DeferredToolLoading.InlineTools,
    supportsPerMessageReasoning: true,
    contextWindowTokens: 1_000_000,
    label: 'Claude Opus 5',
    defaultReasoningEffort: 'high',
    reasoning: OPTIONAL_XHIGH_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://platform.claude.com/docs/en/build-with-claude/effort Model-specific reasoning support.
   * @see https://platform.claude.com/docs/en/build-with-claude/fast-mode Model-specific fast mode.
   */
  {
    provider: LLMProviders.Anthropic,
    supportsStructuredOutput: true,
    model: 'claude-opus-4-8',
    deferredToolLoading: DeferredToolLoading.InlineTools,
    contextWindowTokens: 1_000_000,
    label: 'Claude Opus 4.8',
    defaultReasoningEffort: 'high',
    reasoning: OPTIONAL_XHIGH_REASONING,
    speed: ROUTABLE_SPEED,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://platform.claude.com/docs/en/build-with-claude/effort Model-specific reasoning support.
   */
  {
    provider: LLMProviders.Anthropic,
    supportsStructuredOutput: true,
    model: 'claude-opus-4-7',
    deferredToolLoading: DeferredToolLoading.ToolReferences,
    contextWindowTokens: 1_000_000,
    label: 'Claude Opus 4.7',
    defaultReasoningEffort: 'high',
    reasoning: OPTIONAL_XHIGH_REASONING,
    speed: AUTO_SPEED,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://platform.claude.com/docs/en/build-with-claude/effort Model-specific reasoning support.
   */
  {
    provider: LLMProviders.Anthropic,
    supportsStructuredOutput: true,
    model: 'claude-opus-4-6',
    deferredToolLoading: DeferredToolLoading.ToolReferences,
    contextWindowTokens: 1_000_000,
    label: 'Claude Opus 4.6',
    defaultReasoningEffort: 'high',
    reasoning: OPTIONAL_MAX_REASONING,
    speed: AUTO_SPEED,
    inputMediaTypes: DOCUMENT_INPUTS
  },
  /**
   * @see https://platform.claude.com/docs/en/build-with-claude/effort Model-specific reasoning support.
   */
  {
    provider: LLMProviders.Anthropic,
    supportsStructuredOutput: true,
    model: 'claude-sonnet-4-6',
    deferredToolLoading: DeferredToolLoading.ToolReferences,
    contextWindowTokens: 1_000_000,
    label: 'Claude Sonnet 4.6',
    defaultReasoningEffort: 'high',
    reasoning: OPTIONAL_MAX_REASONING,
    speed: AUTO_SPEED,
    inputMediaTypes: DOCUMENT_INPUTS
  },

  /**
   * @see https://docs.z.ai/guides/llm/glm-5.4
   */
  {
    provider: LLMProviders.ZAI,
    model: 'glm-5.4',
    contextWindowTokens: 1_048_576,
    label: 'GLM-5.4',
    recommended: true,
    defaultReasoningEffort: 'max',
    reasoning: GLM_MANDATORY_REASONING,
    speed: AUTO_SPEED,
    inputMediaTypes: IMAGE_INPUTS
  },
  /**
   * @see https://docs.z.ai/guides/llm/glm-5.3
   */
  {
    provider: LLMProviders.ZAI,
    model: 'glm-5.3',
    contextWindowTokens: 1_048_576,
    label: 'GLM-5.3',
    defaultReasoningEffort: 'max',
    reasoning: GLM_MANDATORY_REASONING,
    speed: AUTO_SPEED,
    inputMediaTypes: []
  },
  /**
   * @see https://docs.z.ai/guides/vlm/glm-5.3-flash
   */
  {
    provider: LLMProviders.ZAI,
    model: 'glm-5.3-flashx',
    contextWindowTokens: 1_048_576,
    label: 'GLM-5.3-FlashX',
    defaultReasoningEffort: 'max',
    reasoning: GLM_MANDATORY_REASONING,
    speed: AUTO_SPEED,
    inputMediaTypes: IMAGE_INPUTS
  },
  /**
   * @see https://docs.z.ai/guides/vlm/glm-5.3-flash
   */
  {
    provider: LLMProviders.ZAI,
    model: 'glm-5.3-flash',
    contextWindowTokens: 1_048_576,
    label: 'GLM-5.3-Flash',
    defaultReasoningEffort: 'max',
    reasoning: GLM_MANDATORY_REASONING,
    speed: AUTO_SPEED,
    inputMediaTypes: IMAGE_INPUTS
  },
  /**
   * @see https://docs.z.ai/guides/llm/glm-5.2 Model-specific reasoning support.
   * @see https://docs.z.ai/guides/overview/concept-param#reasoning_effort Model-specific reasoning effort values.
   */
  {
    provider: LLMProviders.ZAI,
    model: 'glm-5.2',
    contextWindowTokens: 1_048_576,
    label: 'GLM-5.2',
    defaultReasoningEffort: 'max',
    reasoning: ZAI_GLM_52_REASONING,
    speed: AUTO_SPEED,
    inputMediaTypes: []
  },
  /**
   * @see https://docs.z.ai/guides/llm/glm-5.1 Model-specific reasoning support.
   */
  {
    provider: LLMProviders.ZAI,
    model: 'glm-5.1',
    contextWindowTokens: 202_752,
    label: 'GLM-5.1',
    reasoning: TOGGLE_REASONING,
    speed: AUTO_SPEED,
    inputMediaTypes: []
  },
  /**
   * @see https://docs.z.ai/guides/llm/glm-5-turbo Model-specific reasoning support.
   */
  {
    provider: LLMProviders.ZAI,
    model: 'glm-5-turbo',
    contextWindowTokens: 202_752,
    label: 'GLM-5-Turbo',
    reasoning: TOGGLE_REASONING,
    speed: AUTO_SPEED,
    inputMediaTypes: []
  },
  /**
   * @see https://docs.z.ai/guides/llm/glm-5 Model-specific reasoning support.
   */
  {
    provider: LLMProviders.ZAI,
    model: 'glm-5',
    contextWindowTokens: 202_752,
    label: 'GLM-5',
    reasoning: TOGGLE_REASONING,
    speed: AUTO_SPEED,
    inputMediaTypes: []
  },

  /**
   * @see https://platform.minimax.io/docs/guides/text-generation
   */
  {
    ...MINIMAX_M4_CAPABILITIES,
    model: 'MiniMax-M4',
    label: 'MiniMax-M4',
    recommended: true
  },
  /**
   * @see https://platform.minimax.io/docs/guides/text-generation
   */
  {
    ...MINIMAX_M4_CAPABILITIES,
    model: 'MiniMax-M4-Highspeed',
    label: 'MiniMax-M4 Highspeed (pay-as-you-go)'
  },
  /**
   * @see https://platform.minimax.io/docs/guides/text-generation
   */
  {
    provider: LLMProviders.MiniMax,
    model: 'MiniMax-M3.1-Flash',
    contextWindowTokens: 1_000_000,
    label: 'MiniMax-M3.1-Flash',
    defaultReasoningEffort: 'max',
    reasoning: MANDATORY_XHIGH_REASONING,
    speed: AUTO_SPEED,
    inputMediaTypes: IMAGE_INPUTS
  },
  /**
   * @see https://platform.minimax.io/docs/api-reference/text-openai-api
   */
  {
    provider: LLMProviders.MiniMax,
    model: 'MiniMax-M3',
    contextWindowTokens: 1_000_000,
    label: 'MiniMax-M3',
    reasoning: TOGGLE_REASONING,
    speed: AUTO_SPEED,
    inputMediaTypes: IMAGE_INPUTS
  },
  /**
   * @see https://platform.minimax.io/docs/api-reference/text-openai-api Model-specific reasoning support.
   * @see https://platform.minimax.io/docs/api-reference/text-openai-api Provider speed tier; not exposed by every supported AI SDK flavor.
   */
  {
    provider: LLMProviders.MiniMax,
    model: 'MiniMax-M2.7',
    contextWindowTokens: 204_800,
    label: 'MiniMax-M2.7',
    reasoning: AUTO_REASONING,
    speed: AUTO_SPEED,
    inputMediaTypes: []
  },

  /**
   * @see https://docs.mistral.ai/models/mistral-5-flash
   */
  {
    ...MISTRAL_5_CAPABILITIES,
    provider: LLMProviders.Mistral,
    model: 'mistral-5-flash',
    contextWindowTokens: 1_000_000,
    label: 'Mistral 5 Flash (preview)',
    recommended: true,
    speed: AUTO_SPEED
  },
  /**
   * @see https://docs.mistral.ai/models/mistral-5-nano
   */
  {
    ...MISTRAL_5_CAPABILITIES,
    provider: LLMProviders.Mistral,
    model: 'mistral-5-nano',
    contextWindowTokens: 1_000_000,
    label: 'Mistral 5 Nano (preview)',
    speed: AUTO_SPEED
  },

  /**
   * @see https://platform.kimi.ai/docs/guide/kimi-k3-1-pro-quickstart
   */
  {
    provider: LLMProviders.MoonshotAI,
    model: 'kimi-k3.1-pro',
    contextWindowTokens: 1_048_576,
    label: 'Kimi K3.1 Pro',
    recommended: true,
    supportsForcedToolChoice: true,
    supportsTemperature: false,
    defaultReasoningEffort: 'max',
    reasoning: MOONSHOT_KIMI_K3_REASONING,
    speed: AUTO_SPEED,
    inputMediaTypes: IMAGE_INPUTS
  },
  /**
   * @see https://platform.kimi.ai/docs/guide/kimi-k3-1-pro-quickstart
   */
  {
    provider: LLMProviders.MoonshotAI,
    model: 'kimi-k3.1-pro-highspeed',
    contextWindowTokens: 1_048_576,
    label: 'Kimi K3.1 Pro Highspeed',
    supportsForcedToolChoice: true,
    supportsTemperature: false,
    defaultReasoningEffort: 'max',
    reasoning: MOONSHOT_KIMI_K3_REASONING,
    speed: AUTO_SPEED,
    inputMediaTypes: IMAGE_INPUTS
  },
  /**
   * @see https://platform.kimi.ai/docs/guide/use-reasoning-effort Model-specific reasoning support.
   */
  {
    provider: LLMProviders.MoonshotAI,
    model: 'kimi-k3',
    contextWindowTokens: 1_048_576,
    label: 'Kimi K3',
    reasoning: MOONSHOT_KIMI_K3_REASONING,
    speed: AUTO_SPEED,
    inputMediaTypes: IMAGE_INPUTS
  },

  /**
   * @see https://console.groq.com/docs/model/qwen/qwen3.8-27b
   */
  {
    provider: LLMProviders.Groq,
    model: 'qwen/qwen3.8-27b',
    contextWindowTokens: 131_072,
    label: 'Qwen3.8 27B (preview)',
    supportsStructuredOutput: true,
    reasoning: QWEN_REASONING,
    speed: AUTO_SPEED,
    inputMediaTypes: IMAGE_INPUTS
  },
  /**
   * @see https://inference-docs.cerebras.ai/models/qwen-3.8-27b.md
   */
  {
    provider: LLMProviders.Cerebras,
    model: 'qwen-3.8-27b',
    // Use the shared free-tier capacity; paid accounts have a larger window.
    contextWindowTokens: 65_536,
    label: 'Qwen3.8 27B',
    supportsStructuredOutput: true,
    defaultReasoningEffort: 'high',
    reasoning: QWEN_REASONING,
    speed: AUTO_SPEED,
    inputMediaTypes: ['image/png', 'image/jpeg']
  },
  /**
   * @see https://router.huggingface.co/v1/models
   */
  {
    provider: LLMProviders.HuggingFace,
    model: 'moonshotai/Kimi-K3.1-Pro',
    label: 'Kimi K3.1 Pro',
    reasoning: AUTO_REASONING,
    speed: AUTO_SPEED,
    inputMediaTypes: IMAGE_INPUTS
  },
  /**
   * @see https://router.huggingface.co/v1/models
   */
  {
    provider: LLMProviders.HuggingFace,
    model: 'deepseek-ai/DeepSeek-V4.1-Flash-1214',
    contextWindowTokens: 1_048_576,
    label: 'DeepSeek-V4.1-Flash-1214',
    reasoning: AUTO_REASONING,
    speed: AUTO_SPEED,
    inputMediaTypes: IMAGE_INPUTS
  },
  /**
   * @see https://router.huggingface.co/v1/models
   */
  {
    provider: LLMProviders.HuggingFace,
    model: 'MiniMaxAI/MiniMax-M3.1-Flash',
    label: 'MiniMax-M3.1-Flash',
    reasoning: AUTO_REASONING,
    speed: AUTO_SPEED,
    inputMediaTypes: IMAGE_INPUTS
  },
  /**
   * @see https://router.huggingface.co/v1/models
   */
  {
    provider: LLMProviders.HuggingFace,
    model: 'Qwen/Qwen3.8-27B',
    label: 'Qwen3.8 27B',
    reasoning: AUTO_REASONING,
    speed: AUTO_SPEED,
    inputMediaTypes: IMAGE_INPUTS
  },

  /**
   * @see https://router.huggingface.co/v1/models
   */
  { provider: LLMProviders.HuggingFace, model: 'zai-org/GLM-5.3', label: 'GLM-5.3', reasoning: AUTO_REASONING, speed: AUTO_SPEED, inputMediaTypes: [] },
  /**
   * @see https://router.huggingface.co/v1/models
   */
  { provider: LLMProviders.HuggingFace, model: 'zai-org/GLM-5.3-Flash', label: 'GLM-5.3-Flash', reasoning: AUTO_REASONING, speed: AUTO_SPEED, inputMediaTypes: IMAGE_INPUTS }
]

/**
 * Returns the catalog entry for an exact provider/model pair.
 */
export function getLLMModelCatalogEntry(
  provider: LLMProviders | null,
  model: string
): LLMModelCatalogEntry | null {
  if (!provider) {
    return null
  }

  return LLM_MODEL_CATALOG.find(
    (entry) => entry.provider === provider && entry.model === model
  ) || null
}

/**
 * Returns setup and autocomplete model suggestions for a provider.
 */
export function getLLMModelCatalogEntries(
  provider: LLMProviders
): readonly LLMModelCatalogEntry[] {
  return LLM_MODEL_CATALOG
    .filter((entry) => entry.provider === provider)
    .sort((first, second) => Number(Boolean(second.recommended)) - Number(Boolean(first.recommended)))
}

/**
 * Returns whether the cataloged model accepts an explicit reasoning-off mode.
 */
export function canDisableLLMModelReasoning(
  provider: LLMProviders,
  model: string
): boolean {
  const entry = getLLMModelCatalogEntry(provider, model)

  return !entry || entry.reasoning.includes('none')
}

/**
 * Chooses the lightest supported explicit setting for a bounded model call.
 * Automatic and on-only modes leave the effort to the provider.
 */
export function getLowestSupportedReasoningEffort(
  supportedEfforts: readonly string[] | undefined
): LLMReasoningEffort | undefined {
  return REASONING_EFFORTS.find((effort) => supportedEfforts?.includes(effort))
}

/**
 * Keep reasoning enabled for lightweight decisions, including toggle-only models.
 */
export function getLowestEnabledReasoning(
  supported: readonly string[] | undefined
): LLMModelReasoning | undefined {
  return getLowestSupportedReasoningEffort(supported?.filter((level) => level !== 'none')) ??
    (supported?.includes('on') ? 'on' : undefined)
}

/**
 * Returns catalog providers in their curated setup order.
 */
export function getLLMModelCatalogProviders(): LLMProviders[] {
  return SETUP_PROVIDER_ORDER.filter((provider) =>
    LLM_MODEL_CATALOG.some((entry) => entry.provider === provider)
  )
}

/**
 * Resolves a verified default or a supported balanced fallback without guessing
 * effort controls for unknown or toggle-only models.
 */
export function getLLMModelDefaultReasoning(
  provider: LLMProviders | null,
  model: string
): { effort?: LLMReasoningEffort, source: LLMDefaultReasoningSource, label: string } {
  const entry = getLLMModelCatalogEntry(provider, model)
  if (entry?.defaultReasoningEffort) {
    return {
      effort: entry.defaultReasoningEffort,
      source: LLMDefaultReasoningSource.Provider,
      label: `${entry.defaultReasoningEffort} (provider default)`
    }
  }
  if (entry?.reasoning.includes('medium')) {
    return {
      effort: 'medium',
      source: LLMDefaultReasoningSource.Fallback,
      label: 'medium (Leon fallback)'
    }
  }
  return {
    source: LLMDefaultReasoningSource.Unspecified,
    label: 'provider default (unspecified)'
  }
}

/**
 * Preserves the intent of legacy minimal settings on models that start at low.
 */
export function resolveMinimalReasoningEffort(
  requested: LLMReasoningEffort | undefined,
  supported: readonly LLMModelReasoning[] | undefined
): LLMReasoningEffort | undefined {
  if (requested === 'minimal' && supported?.includes('low') &&
      !supported.includes('minimal')) {
    return 'low'
  }

  return requested
}
