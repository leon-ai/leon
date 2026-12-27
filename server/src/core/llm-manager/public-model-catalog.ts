import path from 'node:path'

import {
  getLLMModelCatalogEntries,
  getLLMModelCatalogProviders,
  getLLMModelDefaultReasoning
} from './llm-model-catalog'
import type { LLMModelReasoning, LLMModelSpeed } from './llm-model-catalog'
import type { LLMReasoningEffort } from './types'
import { getLLMProviderAccountConfig } from './llm-provider-account-configs'
import type { InstalledLLMFile } from './llm-routing'
import { getLocalLLMModelForFile } from './local-model-catalog'
import { getNativeCapabilities } from './native-capabilities'
import { LLMProviders } from './types'

const LOCAL_MODEL_PROVIDER_LABELS: Partial<Record<LLMProviders, string>> = {
  [LLMProviders.LlamaCPP]: 'llama.cpp',
  [LLMProviders.SGLang]: 'SGLang'
}

interface PublicModelProvider {
  id: LLMProviders
  label: string
  accountLabel?: string | undefined
  apiKeyURL?: string | null | undefined
  models: {
    model: string
    label: string
    sizeBytes?: number
    supportedInputs?: string[]
    recommended: boolean
    reasoning: readonly LLMModelReasoning[]
    speed: readonly LLMModelSpeed[]
    defaultReasoningLabel: string
    defaultReasoningEffort?: LLMReasoningEffort | 'on'
  }[]
}

function modelProviderLabel(provider: LLMProviders): string {
  return getLLMProviderAccountConfig(provider)?.label ?? LOCAL_MODEL_PROVIDER_LABELS[provider] ?? provider
}

/**
 * Exposes display names even when a provider has no selectable models on this machine.
 */
export function getPublicModelProviderLabels(): Record<string, string> {
  return Object.fromEntries(Object.values(LLMProviders).map((provider) => [provider, modelProviderLabel(provider)]))
}

/**
 * Projects selector capabilities without exposing account configuration or secrets.
 */
export function getPublicModelCatalog(
  localModels: readonly (string | InstalledLLMFile)[] = [],
  includeLocalSetup = false
): PublicModelProvider[] {
  const providers: PublicModelProvider[] = getLLMModelCatalogProviders().map((provider) => ({
    id: provider,
    label: modelProviderLabel(provider),
    accountLabel: getLLMProviderAccountConfig(provider)?.accountLabel,
    apiKeyURL: getLLMProviderAccountConfig(provider)?.apiKeyURL,
    models: getLLMModelCatalogEntries(provider).map((entry) => {
      const defaults = getLLMModelDefaultReasoning(provider, entry.model)
      const { inputMediaTypes, hostedVideo } = getNativeCapabilities(provider, entry.model)
      const supportedInputs = [
        ...(inputMediaTypes?.some((type) => type.startsWith('image/')) ? ['Vision'] : []),
        ...(inputMediaTypes?.includes('application/pdf') ? ['PDF'] : []),
        ...(inputMediaTypes?.some((type) => type.startsWith('audio/')) ? ['Audio'] : []),
        ...(inputMediaTypes?.some((type) => type.startsWith('video/'))
          ? [hostedVideo ? 'Video (API only)' : 'Video'] : [])
      ]

      return {
        model: entry.model,
        label: entry.label,
        ...(supportedInputs.length ? { supportedInputs } : {}),
        recommended: Boolean(entry.recommended),
        reasoning: entry.reasoning,
        speed: entry.speed,
        defaultReasoningLabel: defaults.label,
        ...(defaults.effort === undefined ? {} : { defaultReasoningEffort: defaults.effort })
      }
    })
  }))

  if (includeLocalSetup || localModels.length > 0) {
    providers.push({
      id: LLMProviders.LlamaCPP,
      label: modelProviderLabel(LLMProviders.LlamaCPP),
      models: localModels.map((file) => {
        const model = typeof file === 'string' ? file : file.model
        const localModel = getLocalLLMModelForFile(path.basename(model))

        return {
          model,
          label: path.parse(model).name,
          ...(typeof file !== 'string' && { sizeBytes: file.sizeBytes }),
          recommended: false,
          // Unknown GGUF templates retain their own reasoning defaults.
          reasoning: localModel?.reasoning ?? ['auto'],
          speed: ['auto'],
          defaultReasoningLabel: localModel?.defaultReasoningLabel ?? 'Model default',
          ...(localModel ? { defaultReasoningEffort: localModel.defaultReasoning } : {})
        }
      })
    })
  }

  return providers
}
