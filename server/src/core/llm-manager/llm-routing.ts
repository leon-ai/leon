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
  shards?: { fileName: string, sizeBytes: number, checksum: string }[]
  projector?: LocalLLMCompanion
  draft?: LocalLLMCompanion
}

export interface LocalLLMCompanion {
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
const DRAFT_DIRECTORY = 'drafts'
const SHA256_PATTERN = /^[a-f\d]{64}$/i

/**
 * Uses the same portable model identifier for setup and the model picker.
 */
export function getLocalLLMModelIdentifier(modelPath: string, llmDirPath: string): string {
  const relative = path.relative(path.resolve(llmDirPath), path.resolve(modelPath))
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return modelPath
  }

  return relative.split(path.sep).join('/')
}

/**
 * Lists managed local model files without loading weights or probing inference.
 */
export async function listInstalledLLMModels(llmDirPath: string): Promise<string[]> {
  return (await listInstalledLLMFiles(llmDirPath)).map((file) => file.model)
}

export interface InstalledLLMFile {
  model: string
  sizeBytes: number
}

/**
 * List selectable GGUF entry points with the total size of their weight files.
 */
export async function listInstalledLLMFiles(llmDirPath: string): Promise<InstalledLLMFile[]> {
  try {
    const entries = await fs.promises.readdir(llmDirPath, { withFileTypes: true })

    const models = await Promise.all(entries.map(async (entry): Promise<InstalledLLMFile[]> => {
      if (entry.isFile() && path.extname(entry.name).toLowerCase() === GGUF_EXTENSION) {
        const stat = await fs.promises.stat(path.join(llmDirPath, entry.name)).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') {
            return undefined
          }
          throw error
        })

        return stat ? [{ model: entry.name, sizeBytes: stat.size }] : []
      }
      if (!entry.isDirectory() || (entry.name === PROJECTOR_DIRECTORY || entry.name === DRAFT_DIRECTORY)) {
        return []
      }

      const directory = path.join(llmDirPath, entry.name)
      const files = await fs.promises.readdir(directory, { withFileTypes: true })
      // A split installation is selectable only after every shard is published.
      return files.flatMap((file) => {
        if (!file.isFile() || path.extname(file.name) !== GGUF_EXTENSION) {
          return []
        }
        const manifest = readLLMManifest(path.join(directory, `${file.name}.manifest.json`))
        if (!Array.isArray(manifest?.shards) || !manifest.shards.length ||
            !manifest.shards.every((shard) => {
              const sibling = files.find((entry) => entry.isFile() && entry.name === shard.fileName)

              return sibling && fs.statSync(path.join(directory, sibling.name), { throwIfNoEntry: false })?.size === shard.sizeBytes
            })) {
          return []
        }

        const primary = path.join(directory, file.name)
        const stat = fs.statSync(primary, { throwIfNoEntry: false })
        if (!stat) {
          return []
        }

        // Manifests can list all shards or just the ones after the entry point.
        const sizeBytes = manifest.shards.reduce((total, shard) => {
          return shard.fileName === file.name ? total : total + shard.sizeBytes
        }, stat.size)

        return [{ model: getLocalLLMModelIdentifier(primary, llmDirPath), sizeBytes }]
      })
    }))

    return models.flat()
      .sort((first, second) => first.model.localeCompare(second.model))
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
  projector: LocalLLMCompanion
): string {
  return path.join(modelDirectory, PROJECTOR_DIRECTORY, projector.checksum, projector.fileName)
}

/**
 * Keeps DFlash weights out of the language model picker.
 */
export function getLocalLLMDraftPath(modelDirectory: string, draft: LocalLLMCompanion): string {
  return path.join(modelDirectory, DRAFT_DIRECTORY, draft.checksum, draft.fileName)
}

/**
 * Resolves the installed image encoder for a managed language model.
 */
export function getInstalledLocalLLMProjector(modelPath: string): { path: string, sizeBytes: number } | undefined {
  return getInstalledLocalLLMCompanion(modelPath, 'projector')
}

/**
 * Resolves the installed DFlash weights for the matching target model.
 */
export function getInstalledLocalLLMDraft(modelPath: string): { path: string, sizeBytes: number } | undefined {
  return getInstalledLocalLLMCompanion(modelPath, 'draft')
}

function getInstalledLocalLLMCompanion(
  modelPath: string, kind: 'projector' | 'draft'
): { path: string, sizeBytes: number } | undefined {
  const model = getLocalLLMModelForFile(path.basename(modelPath))
  const manifest = readLLMManifest(`${modelPath}.manifest.json`)
  const companion = manifest?.[kind]
  const expectedFilename = kind === 'projector' ? model?.projectorFileName : model?.draftFileName
  if (!manifest?.repository || !companion ||
      (model && (manifest.repository !== model.repository || companion.fileName !== expectedFilename)) ||
      (kind === 'draft' && (!expectedFilename || manifest.revision !== companion.revision)) ||
      typeof companion.fileName !== 'string' || path.basename(companion.fileName) !== companion.fileName ||
      path.extname(companion.fileName) !== GGUF_EXTENSION || typeof companion.checksum !== 'string' ||
      !SHA256_PATTERN.test(companion.checksum) ||
      !Number.isSafeInteger(companion.sizeBytes) || companion.sizeBytes <= 0) {
    return undefined
  }

  const resolvePath = kind === 'projector' ? getLocalLLMProjectorPath : getLocalLLMDraftPath
  const companionPath = resolvePath(path.dirname(modelPath), companion)
  try {
    const stat = fs.statSync(companionPath, { throwIfNoEntry: false })
    if (stat?.isFile() && stat.size === companion.sizeBytes) {
      return { path: companionPath, sizeBytes: stat.size }
    }
  } catch {
    // An inaccessible companion leaves the language model usable.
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
