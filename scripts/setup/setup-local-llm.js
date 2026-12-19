import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

import {
  LLM_DIR_PATH,
  LLM_MANIFEST_PATH,
  LLAMACPP_RELEASE_VERSION
} from '@/constants'
import { CONFIG_MANAGER } from '@/config'
import { FileHelper } from '@/helpers/file-helper'
import { LogHelper } from '@/helpers/log-helper'
import {
  getInstalledLocalLLMProjector, getLocalLLMDraftPath, getLocalLLMModelIdentifier,
  getLocalLLMProjectorPath, readLLMManifest,
  resolveConfiguredLLMTarget
} from '@/core/llm-manager/llm-routing'
import { getLocalLLMModelForFile, GLIMMER_LOCAL_MODEL_ID, QWEN4_LOCAL_MODEL_ID } from '@/core/llm-manager/local-model-catalog'
import { LLMProviders } from '@/core/llm-manager/types'
import { describeLlamaCPPContextPlan, readLlamaCPPInstallation } from '@/core/llm-manager/llm-providers/llamacpp/llamacpp-context'

import inspectLocalAICapability from './local-ai-capability'
import {
  findLocalLLMProjector, isLocalLLMFileVerified, resolveLocalLLMInstallation, selectLocalLLM
} from './local-llm-selection'
import { createSetupStatus } from './setup-status'

const LLM_TARGET_KEYS = ['default', 'workflow', 'agent']

async function installCompanion(modelPath, { downloadURL, fileName, sizeBytes, checksum, revision }, getPath) {
  const companion = { fileName, sizeBytes, checksum, revision }
  const companionPath = getPath(path.dirname(modelPath), companion)
  if (!await isLocalLLMFileVerified(companionPath, companion)) {
    await fs.promises.mkdir(path.dirname(companionPath), { recursive: true })
    await FileHelper.downloadFile(downloadURL, companionPath, {
      skipExisting: false,
      sha256: checksum
    })
  }

  return companion
}

async function writeModelManifest(manifestPath, write) {
  const temporary = `${manifestPath}.${randomUUID()}.tmp`

  try {
    await write(temporary)
    await fs.promises.rename(temporary, manifestPath)
  } finally {
    await fs.promises.rm(temporary, { force: true })
  }
}

async function backfillProjector(modelPath) {
  if (getInstalledLocalLLMProjector(modelPath)) {
    return
  }

  const source = await findLocalLLMProjector(modelPath)
  if (!source) {
    return
  }

  // Publish the companion only after verification so an interrupted install
  // leaves the profile's existing language model usable.
  const projector = await installCompanion(modelPath, source, getLocalLLMProjectorPath)
  const manifestPath = `${modelPath}.manifest.json`
  const manifest = readLLMManifest(manifestPath)
  if (manifest) {
    await writeModelManifest(manifestPath, (temporary) =>
      fs.promises.writeFile(temporary, JSON.stringify({ ...manifest, projector }, null, 2)))
  }
}

async function restoreExistingModelVision(modelPath) {
  try {
    await backfillProjector(modelPath)
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw error
    }

    LogHelper.warning(`I could not set up vision for ${path.basename(modelPath)}. Text inference is still available. ${error.message}`)
  }
}

/**
 * Publish verified weights only after their replacement download completes.
 * Other profiles may still reference any previously installed model.
 */
export async function downloadLocalLLM(selected) {
  await fs.promises.mkdir(LLM_DIR_PATH, { recursive: true })
  const installation = await resolveLocalLLMInstallation(selected)
  const { targetPath } = installation
  const files = installation.files ?? [{ targetPath, file: selected, verified: installation.verified }]
  await fs.promises.mkdir(path.dirname(targetPath), { recursive: true })

  for (const { targetPath: weightPath, file, verified } of files) {
    if (verified) {
      continue
    }

    const pendingPath = `${weightPath}.download`
    try {
      await FileHelper.downloadFile(file.downloadURL, pendingPath, {
        skipExisting: false,
        sha256: file.checksum
      })
      if (!await isLocalLLMFileVerified(pendingPath, file)) {
        throw new Error(`The downloaded ${file.fileName} did not match its published checksum.`)
      }
      await fs.promises.rename(pendingPath, weightPath)
    } finally {
      await fs.promises.rm(pendingPath, { force: true })
    }
  }

  const projector = selected.projector
    ? await installCompanion(targetPath, selected.projector, getLocalLLMProjectorPath)
    : undefined
  const draft = selected.draft
    ? await installCompanion(targetPath, selected.draft, getLocalLLMDraftPath)
    : undefined
  const metadata = {
    llamaCPPVersion: readLlamaCPPInstallation()?.version ?? LLAMACPP_RELEASE_VERSION,
    defaultInstalledLLMPath: targetPath,
    repository: selected.repository,
    revision: selected.revision,
    sha256: selected.checksum,
    ...(selected.shards?.length ? {
      shards: selected.shards.map(({ fileName, sizeBytes, checksum }) => ({ fileName, sizeBytes, checksum }))
    } : {}),
    ...(projector ? { projector } : {}),
    ...(draft ? { draft } : {}),
    kvCacheType: selected.kvCacheType,
    ...(selected.contextPlan ? {
      contextWindowTokens: selected.contextPlan.contextTokens,
      estimatedMemoryMiB: selected.contextPlan.estimatedMiB,
      hostBudgetMiB: selected.contextPlan.hostBudgetMiB,
      executionMode: selected.contextPlan.executionMode,
      gpuLayers: selected.contextPlan.gpuLayers,
      cpuOffloadedModelRatio: selected.contextPlan.cpuOffloadedModelRatio,
      expertCacheMiB: selected.contextPlan.expertCacheMiB,
      prefillBatchTokens: selected.contextPlan.prefillBatchTokens,
      uncachedOffloadRatio: selected.contextPlan.uncachedOffloadRatio,
      hostEstimatedMiB: selected.contextPlan.hostEstimatedMiB,
      unifiedMemory: selected.contextPlan.unifiedMemory,
      devices: selected.contextPlan.devices
    } : {}),
    estimatedTPS: selected.estimatedTPS,
    plannerScore: selected.score
  }
  const manifestPath = `${targetPath}.manifest.json`
  await writeModelManifest(manifestPath, (temporary) =>
    FileHelper.createManifestFile(temporary, selected.name, selected.precision, metadata))

  // Keep the legacy shared default stable for profiles still using a bare
  // provider name. Newly configured profiles pin the selected filename.
  const previous = readLLMManifest(LLM_MANIFEST_PATH)
  if (selected.contextPlan &&
      (!previous?.defaultInstalledLLMPath || !fs.existsSync(previous.defaultInstalledLLMPath))) {
    await writeModelManifest(LLM_MANIFEST_PATH, (temporary) =>
      FileHelper.createManifestFile(temporary, selected.name, selected.precision, metadata))
  }

  return targetPath
}

/**
 * Identifies Qwen4 targets belonging to the active profile, including the
 * legacy shared default when the profile still refers to it by provider name.
 */
export function getLocalQwen4Targets() {
  const { llm } = CONFIG_MANAGER.getConfig()
  const defaults = {
    llmDirPath: LLM_DIR_PATH,
    defaultInstalledLLMPath: readLLMManifest(LLM_MANIFEST_PATH)?.defaultInstalledLLMPath || ''
  }

  return LLM_TARGET_KEYS.filter((key) => {
    const target = resolveConfiguredLLMTarget(llm[key], defaults)

    return target.provider === LLMProviders.LlamaCPP &&
      getLocalLLMModelForFile(path.basename(target.model))?.id === QWEN4_LOCAL_MODEL_ID
  })
}

/**
 * Install a fitted Glimmer build before rebinding this profile's Qwen4 targets.
 */
export async function upgradeLocalQwen4(hardware) {
  const keys = getLocalQwen4Targets()
  if (keys.length === 0) {
    throw new Error('This profile has no Qwen4 local model to replace.')
  }

  const status = createSetupStatus('Fitting Muse Glimmer to your hardware...').start()
  try {
    const selected = await selectLocalLLM((message) => {
      status.text = message
    }, hardware, GLIMMER_LOCAL_MODEL_ID)
    status.pause()
    const modelPath = await downloadLocalLLM(selected)
    const target = `${LLMProviders.LlamaCPP}/${getLocalLLMModelIdentifier(modelPath, LLM_DIR_PATH)}`
    // The legacy shared model stays available to any other profile using it.
    const remaining = getLocalQwen4Targets()
    for (const key of keys.filter((candidate) => remaining.includes(candidate))) {
      await CONFIG_MANAGER.setValue(['llm', key], target)
    }
    status.succeed(`Local AI: ready — ${path.basename(modelPath)}`)
  } catch (error) {
    status.fail('I could not switch this profile to Muse Glimmer.')
    throw error
  }
}

/**
 * Install a local model that fits the available hardware.
 * Explicit owner choices and completed installations remain stable across setup.
 */
export default async function setupLocalLLM(localAICapability, setupState = {}) {
  const status = createSetupStatus('Checking local AI requirements...').start()

  try {
    const hardware = localAICapability || await inspectLocalAICapability()
    if (!hardware.canInstallLocalAI) {
      status.succeed('I will continue without a default local model because this computer does not meet the local AI hardware requirements.')
      return
    }

    const config = CONFIG_MANAGER.getConfig().llm
    const visionEnabled = config.providers?.llamacpp?.vision_enabled !== false
    const previous = readLLMManifest(LLM_MANIFEST_PATH)
    const targets = [config.workflow, config.agent, config.default].filter(Boolean)
    const explicitLocal = targets.flatMap((value) => {
      const target = resolveConfiguredLLMTarget(value, {
        llmDirPath: LLM_DIR_PATH,
        defaultInstalledLLMPath: previous?.defaultInstalledLLMPath || ''
      })
      return target.isLocal && value !== target.provider ? [target] : []
    })
    if (explicitLocal.length) {
      status.pause()
      const llamaModels = explicitLocal.filter(({ provider }) => provider === LLMProviders.LlamaCPP)
      if (visionEnabled) {
        for (const modelPath of new Set(llamaModels.map(({ model }) => model))) {
          await restoreExistingModelVision(modelPath)
        }
      }
      status.succeed('I will keep your local model.')
      return
    }

    let targetPath
    if (setupState.isInstalled && previous?.defaultInstalledLLMPath &&
        fs.existsSync(previous.defaultInstalledLLMPath)) {
      targetPath = previous.defaultInstalledLLMPath
      status.pause()
      if (visionEnabled) {
        await restoreExistingModelVision(targetPath)
      }
    } else {
      const selected = await selectLocalLLM((message) => {
        status.text = message
      }, hardware)
      status.pause()
      const context = selected.contextPlan.contextTokens.toLocaleString('en-US')
      const speed = selected.estimatedTPS.toFixed(1)
      console.info(`I selected ${selected.name} ${selected.precision}: ${context} tokens; ${describeLlamaCPPContextPlan(selected.contextPlan)}; estimated decode ${speed} tokens/s.`)
      targetPath = await downloadLocalLLM(selected)
      status.start()
    }

    const model = getLocalLLMModelIdentifier(targetPath, LLM_DIR_PATH)
    const bindDefault = LLM_TARGET_KEYS.every((key) => !config[key])
    for (const key of LLM_TARGET_KEYS) {
      if (config[key] === LLMProviders.LlamaCPP || (key === 'default' && bindDefault)) {
        await CONFIG_MANAGER.setValue(['llm', key], `${LLMProviders.LlamaCPP}/${model}`)
      }
    }
    status.succeed(`Local AI: ready — ${path.basename(targetPath)}`)
  } catch (error) {
    status.fail('I could not finish local AI setup.')
    throw error
  }
}
