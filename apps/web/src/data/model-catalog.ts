export type ModelReasoning =
  | 'auto'
  | 'on'
  | 'none'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max'

export type ModelSpeed = 'auto' | 'normal' | 'fast'

export interface ModelOption {
  model: string
  label: string
  sizeBytes?: number
  supportedInputs?: readonly string[]
  recommended: boolean
  reasoning: readonly ModelReasoning[]
  speed: readonly ModelSpeed[]
  defaultReasoningLabel: string
  defaultReasoningEffort?: Exclude<ModelReasoning, 'auto'>
}

export interface ModelProvider {
  id: string
  label: string
  accountLabel?: string
  apiKeyURL?: string | null
  subscription?: boolean
  connected?: boolean
  managed?: boolean
  environment?: boolean
  inUse?: boolean
  modelDirectory?: string
  models: readonly ModelOption[]
}

export interface ModelChoice {
  provider: ModelProvider
  model: ModelOption
}

export interface ModelSettings {
  reasoning: ModelReasoning
  speed: ModelSpeed
}

// Vite projects the curated catalog at build time; no server runtime or profile
// credentials are loaded by the browser.
declare const LEON_MODEL_PROVIDERS: readonly ModelProvider[]
declare const LEON_MODEL_PROVIDER_LABELS: Readonly<Record<string, string>>

export const modelProviders = LEON_MODEL_PROVIDERS

/**
 * Use the same first choice for connection checks and the initial model selection.
 */
export function preferredModel(provider: ModelProvider): ModelOption | undefined {
  return provider.models.find((model) => model.recommended) ?? provider.models[0]
}

/**
 * Displays catalog names and keeps historical or custom provider IDs readable.
 */
export function getModelProviderLabel(provider: string): string {
  const label = LEON_MODEL_PROVIDER_LABELS[provider]
  return typeof label === 'string' ? label : provider
}
