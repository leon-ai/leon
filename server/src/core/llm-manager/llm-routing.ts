import fs from 'node:fs'
import path from 'node:path'

import { LLMProviders } from '@/core/llm-manager/types'
import { getLocalLLMModelForFile } from '@/core/llm-manager/local-model-catalog'

export interface ResolvedLLMTarget {
  accountCredentials?: Record<string, unknown> | undefined
  provider: LLMProviders | null
  model: string
  label: string
  isLocal: boolean
  isEnabled: boolean
  isResolved: boolean
  resolutionError?: string
}

export interface RoutingModeLLMDisplay {
  heading: 'LLM' | 'LLMs'
  value: string
}

interface LLMManifest {
  defaultInstalledLLMPath?: string
  repository?: string
  revision?: string
  sha256?: string
  projector?: LocalLLMProjector
}

export interface LocalLLMProjector {
  fileName: string
  sizeBytes: number
  checksum: string
  revision: string
}

const LOCAL_PROVIDERS = new Set<LLMProviders>([
  LLMProviders.LlamaCPP,
  LLMProviders.SGLang
])
const GGUF_EXTENSION = '.gguf'
const PROJECTOR_DIRECTORY = 'projectors'
const SHA256_PATTERN = /^[a-f\d]{64}$/i

/**
 * Lists managed local model files without loading weights or probing inference.
 */
export async function listInstalledLLMModels(llmDirPath: string): Promise<string[]> {
  try {
    const entries = await fs.promises.readdir(llmDirPath, { withFileTypes: true })

    return entries
      .filter((entry) => entry.isFile() && path.extname(entry.name).toLowerCase() === GGUF_EXTENSION)
      .map((entry) => entry.name)
      .sort((first, second) => first.localeCompare(second))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return []
    }

    throw error
  }
}

export function readLLMManifest(llmManifestPath: string): LLMManifest | null {
  if (!fs.existsSync(llmManifestPath)) {
    return null
  }

  try {
    return JSON.parse(fs.readFileSync(llmManifestPath, 'utf8')) as LLMManifest
  } catch {
    return null
  }
}

/**
 * Keeps shared projector builds outside the language model picker.
 */
export function getLocalLLMProjectorPath(
  modelDirectory: string,
  projector: LocalLLMProjector
): string {
  return path.join(modelDirectory, PROJECTOR_DIRECTORY, projector.checksum, projector.fileName)
}

/**
 * Resolves the verified companion recorded for this managed weight file.
 */
export function getInstalledLocalLLMProjector(
  modelPath: string
): { path: string, sizeBytes: number } | undefined {
  const model = getLocalLLMModelForFile(path.basename(modelPath))
  const manifest = readLLMManifest(`${modelPath}.manifest.json`)
  const projector = manifest?.projector
  if (!model || manifest?.repository !== model.repository || !projector ||
      projector.fileName !== model.projectorFileName || typeof projector.checksum !== 'string' ||
      !SHA256_PATTERN.test(projector.checksum) ||
      !Number.isSafeInteger(projector.sizeBytes) || projector.sizeBytes <= 0) {
    return undefined
  }

  const projectorPath = getLocalLLMProjectorPath(path.dirname(modelPath), projector)

  try {
    const stat = fs.statSync(projectorPath)
    if (stat.isFile() && stat.size === projector.sizeBytes) {
      return { path: projectorPath, sizeBytes: stat.size }
    }
  } catch {
    // Unavailable companions leave the language model usable.
  }

  return undefined
}

function normalizeProvider(rawProvider: string): LLMProviders {
  const provider = rawProvider.trim() as LLMProviders

  if (!Object.values(LLMProviders).includes(provider)) {
    throw new Error(`Unsupported LLM provider "${rawProvider.trim()}".`)
  }

  return provider
}

function resolveLocalModelPath(llmDirPath: string, model: string): string {
  const normalizedModel = model.trim()

  if (!normalizedModel) {
    throw new Error('A local LLM target must include a model path or filename.')
  }

  return path.isAbsolute(normalizedModel)
    ? normalizedModel
    : path.join(llmDirPath, normalizedModel)
}

function getLocalModelLabel(modelPath: string): string {
  return path.basename(modelPath) || modelPath
}

function createResolvedLLMTarget(
  provider: LLMProviders,
  model: string,
  isLocal: boolean
): ResolvedLLMTarget {
  const label = isLocal
    ? `${provider}/${getLocalModelLabel(model)}`
    : `${provider}/${model}`

  return {
    provider,
    model,
    label,
    isLocal,
    isEnabled: true,
    isResolved: true
  }
}

function createDisabledLLMTarget(): ResolvedLLMTarget {
  return {
    provider: null,
    model: '',
    label: 'disabled',
    isLocal: false,
    isEnabled: false,
    isResolved: true
  }
}

function createUnresolvedLocalLLMTarget(
  provider: LLMProviders,
  resolutionError: string
): ResolvedLLMTarget {
  return {
    provider,
    model: '',
    label: `${provider}/not-installed`,
    isLocal: true,
    isEnabled: true,
    isResolved: false,
    resolutionError
  }
}

export function resolveConfiguredLLMTarget(
  rawValue: string,
  options: {
    defaultInstalledLLMPath: string
    llmDirPath: string
  }
): ResolvedLLMTarget {
  const normalizedValue = rawValue.trim()

  if (!normalizedValue) {
    return createDisabledLLMTarget()
  }

  if (path.isAbsolute(normalizedValue)) {
    return createResolvedLLMTarget(
      LLMProviders.LlamaCPP,
      normalizedValue,
      true
    )
  }

  const separatorIndex = normalizedValue.indexOf('/')

  if (separatorIndex === -1) {
    const provider = normalizeProvider(normalizedValue)

    if (!LOCAL_PROVIDERS.has(provider)) {
      throw new Error(
        `The LLM target "${normalizedValue}" is missing its model identifier.`
      )
    }

    if (!options.defaultInstalledLLMPath) {
      return createUnresolvedLocalLLMTarget(
        provider,
        `No default installed local LLM was found for provider "${provider}".`
      )
    }

    return createResolvedLLMTarget(
      provider,
      options.defaultInstalledLLMPath,
      true
    )
  }

  const provider = normalizeProvider(normalizedValue.slice(0, separatorIndex))
  const model = normalizedValue.slice(separatorIndex + 1).trim()

  if (!model) {
    throw new Error(
      `The LLM target "${normalizedValue}" is missing its model identifier.`
    )
  }

  if (LOCAL_PROVIDERS.has(provider)) {
    const localModelPath = resolveLocalModelPath(options.llmDirPath, model)

    return createResolvedLLMTarget(provider, localModelPath, true)
  }

  return createResolvedLLMTarget(provider, model, false)
}

export function getInstalledLLMMetadata(
  llmManifestPath: string
): {
  defaultInstalledLLMPath: string
} {
  const llmManifest = readLLMManifest(llmManifestPath)

  return {
    defaultInstalledLLMPath:
      typeof llmManifest?.defaultInstalledLLMPath === 'string'
        ? llmManifest.defaultInstalledLLMPath
        : ''
  }
}

export function getActiveLLMTarget(
  routingMode: string,
  workflowTarget: ResolvedLLMTarget,
  agentTarget: ResolvedLLMTarget
): ResolvedLLMTarget {
  return routingMode === 'agent' ? agentTarget : workflowTarget
}

export function getRoutingModeLLMDisplay(
  routingMode: string,
  workflowTarget: ResolvedLLMTarget,
  agentTarget: ResolvedLLMTarget
): RoutingModeLLMDisplay {
  if (routingMode === 'smart') {
    return {
      heading: 'LLMs',
      value: `workflow=${workflowTarget.label}, agent=${agentTarget.label}`
    }
  }

  return {
    heading: 'LLM',
    value: getActiveLLMTarget(routingMode, workflowTarget, agentTarget).label
  }
}
