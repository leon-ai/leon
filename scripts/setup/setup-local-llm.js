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
import { LLMProviders } from '@/core/llm-manager/types'
import { describeLlamaCPPContextPlan, readLlamaCPPInstallation } from '@/core/llm-manager/llm-providers/llamacpp/llamacpp-context'

import inspectLocalAICapability from './local-ai-capability'
import {
  findLocalLLMProjector, isLocalLLMFileVerified, resolveLocalLLMInstallation, selectLocalLLM
} from './local-llm-selection'
import { createSetupStatus } from './setup-status'

const LLM_TARGET_KEYS = ['default', 'workflow', 'agent']

// Report only catalog filenames and verified sizes. Never send local paths or download URLs.
function transfer(file, kind, { signal, onProgress } = {}) {
  const report = (downloadedBytes) => onProgress?.({
    kind, fileName: file.fileName, sizeBytes: file.sizeBytes, downloadedBytes
  })
  report(0)
  return {
    signal, skipExisting: false, sha256: file.checksum,
    ...(onProgress && { cliProgress: false, onProgress: (progress) => report(progress.downloadedBytes) })
  }
}

async function installCompanion(modelPath, file, getPath, kind, options = {}) {
  const { downloadURL, fileName, sizeBytes, checksum, revision } = file
  const companion = { fileName, sizeBytes, checksum, revision }
  const companionPath = getPath(path.dirname(modelPath), companion)
  if (!await isLocalLLMFileVerified(companionPath, companion, options.signal)) {
    await fs.promises.mkdir(path.dirname(companionPath), { recursive: true })
    await FileHelper.downloadFile(downloadURL, companionPath, transfer(file, kind, options))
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
  const projector = await installCompanion(modelPath, source, getLocalLLMProjectorPath, 'vision')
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
export async function downloadLocalLLM(selected, options = {}) {
  await fs.promises.mkdir(LLM_DIR_PATH, { recursive: true })
  const installation = await resolveLocalLLMInstallation(selected, options.signal)
  const { targetPath } = installation
  const files = installation.files ?? [{ targetPath, file: selected, verified: installation.verified }]
  await fs.promises.mkdir(path.dirname(targetPath), { recursive: true })

  for (const { targetPath: weightPath, file, verified } of files) {
    options.signal?.throwIfAborted()
    if (verified) {
      continue
    }

    const pendingPath = `${weightPath}.download`
    try {
      await FileHelper.downloadFile(file.downloadURL, pendingPath, transfer(file, 'weights', options))
      if (!await isLocalLLMFileVerified(pendingPath, file, options.signal)) {
        throw new Error(`The downloaded ${file.fileName} did not match its published checksum.`)
      }
      await fs.promises.rename(pendingPath, weightPath)
    } finally {
      await fs.promises.rm(pendingPath, { force: true })
    }
  }

  const projector = selected.projector
    ? await installCompanion(targetPath, selected.projector, getLocalLLMProjectorPath, 'vision', options)
    : undefined
  const draft = selected.draft
    ? await installCompanion(targetPath, selected.draft, getLocalLLMDraftPath, 'draft', options)
    : undefined
  options.signal?.throwIfAborted()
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
    estimatedPrefillTPS: selected.estimatedPrefillTPS,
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
      const prefill = selected.estimatedPrefillTPS
        ? `prompt processing ${Math.round(selected.estimatedPrefillTPS)} tokens/s, `
        : ''
      const speed = `${prefill}decode ${selected.estimatedTPS.toFixed(1)} tokens/s`
      const plan = describeLlamaCPPContextPlan(selected.contextPlan, '\n  ')

      if (selected.diskNotice) {
        console.info(selected.diskNotice)
      }
      console.info(`I selected ${selected.name} ${selected.precision} with ${context} tokens of context.`)
      if (!selected.contextPlan.unifiedMemory && hardware.totalVRAM > 0) {
        console.info(`I detected ${hardware.totalVRAM.toFixed(1)} GiB of VRAM. The figures below show what llama.cpp can use.`)
      }
      console.info(`  ${plan}\n  Estimated ${speed}`)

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
