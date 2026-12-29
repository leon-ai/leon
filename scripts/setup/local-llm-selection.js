import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

import axios from 'axios'

import {
  CODEBASE_PATH, LLM_DIR_PATH, LLMFIT_INSTALL_PATH, TMP_PATH,
  PREFERRED_LOCAL_CONTEXT_TOKENS, LLAMACPP_DEFAULT_KV_CACHE_TYPE
} from '@/constants'
import { CONFIG_MANAGER } from '@/config'
import { RuntimeHelper } from '@/helpers/runtime-helper'
import { SystemHelper } from '@/helpers/system-helper'
import { NetworkHelper } from '@/helpers/network-helper'
import {
  getLlamaCPPHostMemoryBudget,
  getLlamaCPPModelArguments,
  getLlamaCPPServerBinaryPath,
  listLlamaCPPDevices,
  resolveLlamaCPPContextPlan,
  withLlamaCPPContextFallback,
  getManagedLlamaCPPBuild,
  LlamaCPPExecutionMode,
  LlamaCPPBackendError,
  LlamaCPPCapacityError
} from '@/core/llm-manager/llm-providers/llamacpp/llamacpp-context'

import {
  getLocalLLMModelForFile, getLocalLLMWeightFiles, LOCAL_LLM_MODELS,
  GGUF_TOKENIZER_KEYS, GLIMMER_LOCAL_MODEL_ID
} from '@/core/llm-manager/local-model-catalog'
import { getLocalLLMDraftPath, getLocalLLMProjectorPath, readLLMManifest } from '@/core/llm-manager/llm-routing'

const MIB_PER_GIB = 1_024
const BYTES_PER_MIB = 1_024 * 1_024
const BYTES_PER_GIB = BYTES_PER_MIB * MIB_PER_GIB
const INSPECTION_TIMEOUT_MS = 60_000
const METADATA_TIMEOUT_MS = 30_000
const GGUF_HEADER_PREFIX_BYTES = 12 * BYTES_PER_MIB
const MAXIMUM_GGUF_HEADER_PREFIX_BYTES = 16 * BYTES_PER_MIB
const ENGRAM_HEADER_PREFIX_BYTES = 64 * 1_024
const HEADER_PREFETCH_BATCH_SIZE = 3
const MODEL_URL = 'https://huggingface.co'
const LLMFIT_MODELS_PATH = path.join(CODEBASE_PATH, 'scripts/setup/llmfit/local-llmfit-models.json')
const ROI_WEIGHTS = { quality: 0.55, prefill: 0.15, decode: 0.10, context: 0.15, headroom: 0.05 }
// Smoothly taper the benefit of extra throughput once a 10K prompt takes
// around ten seconds and generation is comfortably interactive.
const PREFILL_TPS_SCALE = 400
const DECODE_TPS_SCALE = 20
const METAL_REFERENCE_BANDWIDTH_GBPS = 307

async function runLLMFit(args) {
  const binary = path.join(LLMFIT_INSTALL_PATH,
    SystemHelper.isWindows() ? 'llmfit.exe' : 'llmfit')
  const output = await RuntimeHelper.runBinary(binary,
    ['--no-dashboard', '--no-cluster', ...args, '--json'],
    {
      timeoutMs: INSPECTION_TIMEOUT_MS,
      env: { ...process.env, LLMFIT_CUSTOM_MODELS: LLMFIT_MODELS_PATH }
    })

  return JSON.parse(output)
}

/**
 * Verify large cached weights incrementally before reusing or publishing them.
 */
export async function isLocalLLMFileVerified(filePath, selected, signal) {
  const stat = await fs.promises.stat(filePath).catch(() => null)
  if (!stat?.isFile() || stat.size !== selected.sizeBytes) {
    return false
  }

  const hash = createHash('sha256')
  for await (const chunk of fs.createReadStream(filePath, { signal })) {
    hash.update(chunk)
  }

  return hash.digest('hex') === selected.checksum
}

/**
 * Keep an installed build stable when a publisher reuses its GGUF filename.
 */
export async function resolveLocalLLMInstallation(selected, signal) {
  if (selected.shards?.length) {
    const weights = [selected, ...selected.shards]
    // Split GGUFs must keep their original adjacent filenames. Version the
    // directory by all shard checksums so their files can never be mixed.
    const version = createHash('sha256').update(weights.map(({ checksum }) => checksum).join(':')).digest('hex')
    const directory = path.join(LLM_DIR_PATH, `${selected.name}-${selected.precision}-${version}`)
    const files = await Promise.all(weights.map(async (file) => {
      const targetPath = path.join(directory, file.fileName)

      return { targetPath, file, verified: await isLocalLLMFileVerified(targetPath, file, signal) }
    }))

    return { targetPath: files[0].targetPath, files, verified: files.every((file) => file.verified) }
  }

  const original = path.join(LLM_DIR_PATH, selected.fileName)
  if (await isLocalLLMFileVerified(original, selected, signal)) {
    return { targetPath: original, verified: true }
  }
  if (!fs.existsSync(original)) {
    return { targetPath: original, verified: false }
  }

  const extension = path.extname(selected.fileName)
  const filename = `${path.basename(selected.fileName, extension)}-${selected.checksum}${extension}`
  const targetPath = path.join(LLM_DIR_PATH, filename)
  return { targetPath, verified: await isLocalLLMFileVerified(targetPath, selected, signal) }
}

/**
 * Rank fitting plans by capability, prompt processing, generation and usable resources.
 * Planning estimates do not guarantee measured accuracy or inference latency.
 */
export function rankLocalLLMPlans(candidates) {
  const maximumContext = Math.max(PREFERRED_LOCAL_CONTEXT_TOKENS,
    ...candidates.map((candidate) => candidate.contextPlan.contextTokens))

  return candidates.map((candidate) => {
    // Compare absolute usable context with diminishing returns. A model's native
    // maximum does not make a smaller fitted window less useful than its peers'.
    const context = Math.log2(1 + candidate.contextPlan.contextTokens / PREFERRED_LOCAL_CONTEXT_TOKENS) /
      Math.log2(1 + maximumContext / PREFERRED_LOCAL_CONTEXT_TOKENS)
    const prefill = 1 - Math.exp(-(candidate.estimatedPrefillTPS ?? 0) / PREFILL_TPS_SCALE)
    const decode = 1 - Math.exp(-candidate.estimatedTPS / DECODE_TPS_SCALE)
    const score = candidate.quality * ROI_WEIGHTS.quality +
      100 * prefill * ROI_WEIGHTS.prefill +
      100 * decode * ROI_WEIGHTS.decode +
      100 * context * ROI_WEIGHTS.context +
      100 * candidate.contextPlan.headroomRatio * ROI_WEIGHTS.headroom

    return { ...candidate, score }
  }).sort((first, second) =>
    second.score - first.score ||
    first.sizeBytes - second.sizeBytes)
}

async function readRepository(repository, revision, endpoint, signal) {
  const reference = revision ? `/revision/${encodeURIComponent(revision)}` : ''
  const origin = endpoint ?? await NetworkHelper.setHuggingFaceURL(MODEL_URL)
  const read = async (base) => {
    const url = `${base}/api/models/${repository}${reference}?blobs=true`
    const { data } = await axios.get(url, { timeout: METADATA_TIMEOUT_MS, signal })
    if (typeof data.sha !== 'string' || !Array.isArray(data.siblings) ||
        (revision && data.sha !== revision)) {
      throw new Error(`Missing model file metadata for ${repository}.`)
    }

    return data
  }

  // Mirrors can lag a model release or omit its revision metadata.
  return read(origin).catch((error) => {
    signal?.throwIfAborted()
    if (origin === MODEL_URL) {
      throw error
    }

    return read(MODEL_URL)
  })
}

function readModelFile(metadata, model, { fileName, repositoryPath }) {
  const file = metadata.siblings.find((entry) => entry.rfilename === repositoryPath)
  if (!file) {
    return undefined
  }
  if (!Number.isSafeInteger(file.size) || file.size <= 0 ||
      typeof file.lfs?.sha256 !== 'string' || file.lfs.sha256.length !== 64) {
    throw new Error(`Missing verified file metadata for ${fileName}.`)
  }

  return {
    fileName, sizeBytes: file.size, checksum: file.lfs.sha256, revision: metadata.sha,
    downloadURL: `${MODEL_URL}/${model.repository}/resolve/${metadata.sha}/${repositoryPath}`
  }
}

function readProjector(metadata, model) {
  return readModelFile(metadata, model, {
    fileName: model.projectorFileName, repositoryPath: model.projectorFileName
  })
}

/**
 * Finds a companion for pinned managed weights without replacing the model.
 */
export async function findLocalLLMProjector(modelPath) {
  const model = getLocalLLMModelForFile(path.basename(modelPath))
  const installed = readLLMManifest(`${modelPath}.manifest.json`)
  if (!model || installed?.repository !== model.repository || !installed.revision) {
    return undefined
  }

  const pinned = await readRepository(model.repository, installed.revision)
  const projector = readProjector(pinned, model)
  if (projector) {
    return projector
  }

  // A publisher can add a companion after releasing the unchanged weights.
  const current = await readRepository(model.repository)
  if (installed.sha256 && model.precisions.some(({ name }) => {
    const [primary, ...shards] = getLocalLLMWeightFiles(model, name)

    return current.siblings.some((file) =>
      file.rfilename === primary.repositoryPath && file.lfs?.sha256 === installed.sha256
    ) && shards.every((shard) => {
      const checksum = installed.shards?.find((file) => file.fileName === shard.fileName)?.checksum

      return checksum && current.siblings.some((file) =>
        file.rfilename === shard.repositoryPath && file.lfs?.sha256 === checksum)
    })
  })) {
    return readProjector(current, model)
  }

  return undefined
}

async function prepareWeightHeader(file, directory, endpoint, headerLimit, signal) {
  // One bounded range avoids repeated CDN round trips for large tokenizers.
  // Reject servers that ignore Range instead of downloading weights for a probe.
  const modelPath = path.join(directory, file.fileName)
  const prefixBytes = Math.min(headerLimit, file.sizeBytes)
  const requestHeader = (base) => axios.get(file.downloadURL.replace(MODEL_URL, base), {
    headers: { Range: `bytes=0-${prefixBytes - 1}` },
    responseType: 'arraybuffer',
    maxContentLength: prefixBytes,
    timeout: METADATA_TIMEOUT_MS,
    signal,
    validateStatus: (status) => status === 206
  })
  // A short network outage should not invalidate every successful native fit.
  const { data } = await requestHeader(endpoint).catch(async (error) => {
    if (signal.aborted || (endpoint === MODEL_URL && error.response &&
        error.response.status < 500 && error.response.status !== 429)) {
      throw error
    }

    return requestHeader(MODEL_URL)
  })
  await fs.promises.writeFile(modelPath, data)
  // Native fitting checks original file bounds without allocating weights.
  if (SystemHelper.isWindows()) {
    await RuntimeHelper.runBinary('fsutil.exe', ['sparse', 'setflag', modelPath],
      { timeoutMs: METADATA_TIMEOUT_MS })
  }
  await fs.promises.truncate(modelPath, file.sizeBytes)

  return { modelPath, headerBytes: data.length }
}

async function prepareCandidateHeaders(candidate, directory, endpoint, readGgufFileInfo, signal) {
  const readHeader = async (limit) => {
    const { modelPath, headerBytes } = await prepareWeightHeader(
      candidate, directory, endpoint, limit, signal
    )
    try {
      const info = await readGgufFileInfo(modelPath, {
        readTensorInfo: true,
        logWarnings: false,
        spliceSplitFiles: false,
        ignoreKeys: GGUF_TOKENIZER_KEYS,
        signal: AbortSignal.any([signal, AbortSignal.timeout(INSPECTION_TIMEOUT_MS)])
      })
      if (!Number.isSafeInteger(info.infoEndOffset) || info.infoEndOffset > headerBytes) {
        throw new Error(`Incomplete GGUF header for ${candidate.fileName}.`)
      }

      return { modelPath, metadata: info.metadata }
    } catch (error) {
      // A larger tokenizer or tensor table may extend beyond the first range.
      if (signal.aborted || limit >= Math.min(candidate.sizeBytes, MAXIMUM_GGUF_HEADER_PREFIX_BYTES)) {
        throw error
      }

      return undefined
    }
  }
  const header = await readHeader(GGUF_HEADER_PREFIX_BYTES) ??
    await readHeader(MAXIMUM_GGUF_HEADER_PREFIX_BYTES)

  for (const shard of candidate.shards ?? []) {
    // The standalone Engram shard has no tokenizer metadata.
    await prepareWeightHeader(shard, directory, endpoint, ENGRAM_HEADER_PREFIX_BYTES, signal)
  }

  return header
}

function getLLMFitContextTokens(contextTokens, attention) {
  const pattern = attention?.sliding_window_pattern
  const window = attention?.sliding_window
  if (!Array.isArray(pattern) || !pattern.length || !Number.isSafeInteger(window) || window <= 0) {
    return contextTokens
  }

  // llmfit assumes every attention layer uses the same cache length. Give it
  // the equivalent uniform length for ranking while llama.cpp fits the full window.
  const slidingLayers = pattern.filter((sliding) => sliding === true).length
  return Math.ceil(((pattern.length - slidingLayers) * contextTokens +
    slidingLayers * Math.min(contextTokens, window)) / pattern.length)
}

/**
 * Read the GPU prompt rate once per family. Only llmfit info exposes it.
 */
async function getGPUPrefillTPS(model, hardware) {
  const info = await runLLMFit([...hardware.arguments, 'info', model.id])
  const estimate = info.models?.find((entry) => entry.name === model.id)
  if (Number.isFinite(estimate?.prefill_tps) && estimate.prefill_tps > 0) {
    return estimate.prefill_tps
  }

  // Metal can report bandwidth without a compute estimate. Scale the
  // measured family baseline only on that backend.
  const bandwidth = estimate?.estimate_basis?.gpu_bandwidth_gbps
  if (info.system?.backend === 'Metal' && Number.isFinite(bandwidth) && bandwidth > 0) {
    return model.metalPrefillTPS * bandwidth / METAL_REFERENCE_BANDWIDTH_GBPS
  }

  return undefined
}

async function inspectCandidate(
  candidate, { modelPath, metadata }, binary, settings, hardware, minimumContextTokens
) {
  const modelMetadata = metadata[metadata.general.architecture]
  const maximumContextTokens = modelMetadata?.context_length
  if (!Number.isSafeInteger(maximumContextTokens) || maximumContextTokens < 1) {
    throw new Error(`Invalid native context metadata for ${candidate.fileName}.`)
  }
  if (settings?.context_size === undefined && maximumContextTokens < minimumContextTokens) {
    throw new LlamaCPPCapacityError(`The model's native context is below the required ${minimumContextTokens.toLocaleString('en-US')} tokens.`)
  }

  const kvCacheType = settings?.kv_cache_type ?? LLAMACPP_DEFAULT_KV_CACHE_TYPE
  const contextPlan = await resolveLlamaCPPContextPlan(binary,
    getLlamaCPPModelArguments(modelPath, kvCacheType),
    settings?.memory_reserve_mib, settings?.context_size,
    {
      gguf: {
        name: metadata.general.name,
        architecture: metadata.general.architecture,
        draftLayers: modelMetadata.nextn_predict_layers ?? 0
      },
      requireGPU: hardware.hasGPU,
      minimumContextTokens,
      projectorSizeBytes: candidate.projector?.sizeBytes,
      ...(candidate.draft ? { draftSizeBytes: candidate.draft.sizeBytes } : {})
    })
  // Automatic Muse selection needs the target and its drafter on the GPU.
  // Explicitly selected models can still run without speculation.
  if (candidate.modelId === GLIMMER_LOCAL_MODEL_ID &&
      (!contextPlan.draftOnGPU || contextPlan.executionMode !== LlamaCPPExecutionMode.GPU ||
        contextPlan.contextTokens < (settings?.context_size ?? PREFERRED_LOCAL_CONTEXT_TOKENS))) {
    throw new LlamaCPPCapacityError('Muse needs room for GPU drafting at the requested context.')
  }

  // Match the native placement rather than attaching hypothetical GPU speed to
  // a CPU allocation. Native memory estimates remain authoritative for fit.
  const estimateContext = getLLMFitContextTokens(contextPlan.contextTokens, modelMetadata.attention)
  const estimate = await runLLMFit([
    ...hardware.arguments,
    'plan', candidate.modelId, '--context', String(estimateContext),
    '--quant', candidate.llmfitQuantization, '--kv-quant', kvCacheType
  ])
  let speedEstimate = estimate.run_paths?.find((entry) =>
    entry.path === contextPlan.executionMode && entry.feasible)
  // llmfit omits CPU offload estimates on unified memory. CPU-only throughput
  // is a conservative comparison for such placements, never full-GPU speed.
  if (!speedEstimate && hardware.unifiedMemory &&
      contextPlan.executionMode === LlamaCPPExecutionMode.CPUOffload) {
    speedEstimate = estimate.run_paths?.find((entry) =>
      entry.path === LlamaCPPExecutionMode.CPUOnly && entry.feasible)
  }
  let estimatedTPS = speedEstimate?.estimated_tps
  const cpuShare = contextPlan.cpuOffloadedModelRatio
  const gpuTPS = estimate.run_paths?.find((entry) => entry.path === LlamaCPPExecutionMode.GPU)?.estimated_tps
  const offloaded = contextPlan.executionMode === LlamaCPPExecutionMode.CPUOffload
  if (offloaded && modelMetadata.expert_count > 0 && !hardware.unifiedMemory) {
    // Only uncached experts need host work on each token.
    const hostShare = contextPlan.uncachedOffloadRatio
    if (Number.isFinite(gpuTPS) && gpuTPS >= estimatedTPS && estimatedTPS > 0 &&
        Number.isFinite(hostShare) && hostShare >= 0 && hostShare <= 1) {
      estimatedTPS = 1 / ((1 - hostShare) / gpuTPS + hostShare / estimatedTPS)
    }
  } else if (offloaded && !modelMetadata.expert_count && cpuShare > 0) {
    const cpuTPS = estimate.run_paths?.find((entry) =>
      entry.path === LlamaCPPExecutionMode.CPUOnly && entry.feasible)?.estimated_tps
    if (!Number.isFinite(gpuTPS) || gpuTPS <= 0 || !Number.isFinite(cpuTPS) || cpuTPS <= 0) {
      throw new Error(`Missing placement throughput estimates for ${candidate.fileName}.`)
    }

    // Dense layers run sequentially across devices. Bound the catalog estimate
    // by the time each device needs to process its share of the weights.
    estimatedTPS = Math.min(estimatedTPS,
      1 / ((1 - cpuShare) / gpuTPS + cpuShare / cpuTPS))
  }
  if (!Number.isFinite(estimatedTPS) || estimatedTPS <= 0) {
    throw new Error(`Missing throughput estimate for ${candidate.fileName}.`)
  }

  // Scale the GPU estimate down for partial offload using the slowdown
  // observed in llmfit's two execution paths.
  let estimatedPrefillTPS
  if (contextPlan.executionMode === LlamaCPPExecutionMode.GPU) {
    estimatedPrefillTPS = candidate.gpuPrefillTPS
  } else if (offloaded && candidate.gpuPrefillTPS && gpuTPS > 0) {
    estimatedPrefillTPS = candidate.gpuPrefillTPS * Math.min(1, estimatedTPS / gpuTPS)
  }

  return { ...candidate, kvCacheType, estimatedPrefillTPS, maximumContextTokens: Math.min(maximumContextTokens,
    settings?.context_size ?? maximumContextTokens), contextPlan, estimatedTPS }
}

/**
 * Count every weight shard and companion file in the installation size.
 */
export function localModelSizeBytes(candidate) {
  return candidate.sizeBytes + (candidate.shards ?? []).reduce((sum, file) => sum + file.sizeBytes, 0) +
    (candidate.projector?.sizeBytes ?? 0) + (candidate.draft?.sizeBytes ?? 0)
}

/**
 * Plan a supported local model against current resources before downloading its
 * weights. Native allocation checks take precedence over catalog memory guesses.
 */
export async function planLocalLLMs(onProgress = () => {}, capability, signal) {
  const settings = CONFIG_MANAGER.getConfig().llm.providers?.llamacpp
  const { hostBudgetMiB, unifiedMemory } = getLlamaCPPHostMemoryBudget(settings?.memory_reserve_mib)
  const availableGiB = hostBudgetMiB / MIB_PER_GIB
  const hasGPU = capability?.hasGPU ?? await SystemHelper.hasGPU()
  const binary = getLlamaCPPServerBinaryPath()
  const runtimeBuild = getManagedLlamaCPPBuild()
  // The runtime selected by setup owns the live memory budget. The general
  // hardware probe may use a different backend on the same GPU.
  let availableVRAM = 0
  if (hasGPU) {
    const devices = await listLlamaCPPDevices(binary, { signal }).catch(() => [])
    signal?.throwIfAborted()
    const memory = devices.map(({ freeMiB }) => freeMiB).filter((freeMiB) => freeMiB !== null)
    availableVRAM = memory.length > 0
      ? memory.reduce((total, freeMiB) => total + freeMiB, 0) / MIB_PER_GIB
      : await SystemHelper.getFreeVRAM()
  }
  if (hasGPU && availableVRAM <= 0) {
    throw new LlamaCPPCapacityError('I could not find available GPU memory for local AI.')
  }
  const hardware = { hasGPU, unifiedMemory, arguments: [
    ...(hasGPU ? ['--memory', `${unifiedMemory ? Math.min(availableVRAM, availableGiB) : availableVRAM}G`] : []),
    '--ram', `${availableGiB}G`
  ] }
  const candidates = []
  const weightBudgetMiB = hostBudgetMiB + (unifiedMemory ? 0 : availableVRAM * MIB_PER_GIB)

  onProgress('Fetching local model metadata...')
  const endpoint = await NetworkHelper.setHuggingFaceURL(MODEL_URL)

  for (const model of LOCAL_LLM_MODELS) {
    if ((!hasGPU && model.id === GLIMMER_LOCAL_MODEL_ID) ||
        (runtimeBuild !== undefined && runtimeBuild < (model.minimumRuntimeBuild ?? 0))) {
      continue
    }
    signal?.throwIfAborted()
    const metadata = await readRepository(model.repository, model.revision, endpoint, signal)
    const projector = settings?.vision_enabled !== false ? readProjector(metadata, model) : undefined
    const draft = model.draftFileName && readModelFile(metadata, model, {
      fileName: model.draftFileName, repositoryPath: model.draftFileName
    })
    if (model.id === GLIMMER_LOCAL_MODEL_ID && !draft) {
      continue
    }

    // Older llmfit builds may only support the per-precision plan query.
    const gpuPrefillTPS = hasGPU
      ? await getGPUPrefillTPS(model, hardware).catch(() => undefined)
      : undefined

    for (const precision of model.precisions) {
      const files = getLocalLLMWeightFiles(model, precision.name).map((file) =>
        readModelFile(metadata, model, file))
      if (files.some((file) => !file)) {
        continue
      }
      const [primary, ...shards] = files
      // Reject impossible weights before spending network traffic on headers.
      // The standalone Engram shard is mapped from SSD instead of allocated.
      if (primary.sizeBytes > weightBudgetMiB * BYTES_PER_MIB) {
        continue
      }

      candidates.push({
        modelId: model.id, name: model.name, repository: model.repository,
        ...primary, precision: precision.name,
        llmfitQuantization: precision.llmfitQuantization ?? precision.name,
        quality: model.referenceQuality - (precision.qualityPenalty ?? 0), gpuPrefillTPS,
        ...(shards.length ? { shards } : {}), projector, ...(draft ? { draft } : {})
      })
    }
  }

  await fs.promises.mkdir(TMP_PATH, { recursive: true })
  const { readGgufFileInfo } = await import('node-llama-cpp')
  const directory = await fs.promises.mkdtemp(path.join(TMP_PATH, 'local-llm-plan-'))
  const headerDownloads = new AbortController()
  const headerSignal = signal ? AbortSignal.any([signal, headerDownloads.signal]) : headerDownloads.signal
  // Reuse the sparse GGUFs and metadata if no precision fits the preferred window.
  const prepared = []
  const prefetchHeaders = (offset) => Promise.allSettled(
    candidates.slice(offset, offset + HEADER_PREFETCH_BATCH_SIZE).map((candidate, index) => {
      const slot = offset + index

      prepared[slot] ??= prepareCandidateHeaders(
        candidate, directory, endpoint, readGgufFileInfo, headerSignal
      )

      return prepared[slot]
    })
  )
  let pendingHeaders

  const assess = async (minimumContextTokens) => {
    const plans = []
    const failures = []

    if (prepared.length > 0) {
      onProgress('Checking whether a shorter context fits...')
    }
    pendingHeaders = prefetchHeaders(0)
    for (let offset = 0; offset < candidates.length; offset += HEADER_PREFETCH_BATCH_SIZE) {
      signal?.throwIfAborted()
      const headers = await pendingHeaders
      // Overlap the next downloads with fitting. GPU memory probes stay serial
      // so one probe cannot change the available memory seen by another.
      pendingHeaders = prefetchHeaders(offset + HEADER_PREFETCH_BATCH_SIZE)

      for (const [index, header] of headers.entries()) {
        signal?.throwIfAborted()
        const candidate = candidates[offset + index]
        onProgress(`Assessing ${candidate.name} ${candidate.precision}...`)
        try {
          if (header.status === 'rejected') {
            throw header.reason
          }

          plans.push(await inspectCandidate(
            candidate, header.value, binary, settings, hardware, minimumContextTokens
          ))
        } catch (error) {
          if (error instanceof LlamaCPPBackendError) {
            throw error
          }
          if (!(error instanceof LlamaCPPCapacityError)) {
            failures.push(`${candidate.fileName}: ${error.message}`)
          }
        }
      }
    }

    // Metadata failures must not silently turn a temporary network outage into a
    // permanent model downgrade. Capacity failures are normal candidate rejection.
    if (failures.length > 0) {
      throw new Error(`I could not finish assessing the local models. ${failures.join(' ')}`)
    }
    if (plans.length === 0) {
      const context = minimumContextTokens.toLocaleString('en-US')
      throw new LlamaCPPCapacityError(`I couldn’t fit a supported local model with at least ${context} tokens of context in the available memory. Close other applications and retry.`)
    }

    return plans
  }

  let plans
  try {
    plans = await withLlamaCPPContextFallback(assess, settings?.context_size)
  } finally {
    headerDownloads.abort()
    await pendingHeaders
    await fs.promises.rm(directory, { recursive: true, force: true })
  }

  await fs.promises.mkdir(LLM_DIR_PATH, { recursive: true })
  const disk = await fs.promises.statfs(LLM_DIR_PATH)
  const freeBytes = disk.bavail * disk.bsize
  const free = (freeBytes / BYTES_PER_GIB).toFixed(1)
  const available = []
  const skipped = new Map()

  for (const candidate of rankLocalLLMPlans(plans)) {
    const { projector, draft } = candidate
    let requiredBytes = localModelSizeBytes(candidate)
    if (requiredBytes > freeBytes) {
      const installation = await resolveLocalLLMInstallation(candidate, signal)
      if (installation.files) {
        requiredBytes -= installation.files.reduce((sum, file) =>
          sum + (file.verified ? file.file.sizeBytes : 0), 0)
      } else if (installation.verified) {
        requiredBytes -= candidate.sizeBytes
      }
      if (requiredBytes > freeBytes && projector && await isLocalLLMFileVerified(
        getLocalLLMProjectorPath(path.dirname(installation.targetPath), projector), projector, signal
      )) {
        requiredBytes -= projector.sizeBytes
      }
      if (requiredBytes > freeBytes && draft && await isLocalLLMFileVerified(
        getLocalLLMDraftPath(path.dirname(installation.targetPath), draft), draft, signal
      )) {
        requiredBytes -= draft.sizeBytes
      }
    }
    if (requiredBytes <= freeBytes) {
      available.push(candidate)
    } else if (available.length === 0) {
      // Only higher-ranked options explain the selection. Count the files
      // still needed after checking the cache, including model companions.
      const precisions = skipped.get(candidate.name) ?? []
      const size = (requiredBytes / BYTES_PER_GIB).toFixed(1)
      const shortfall = size === free
        ? `, short by ${Math.ceil((requiredBytes - freeBytes) / BYTES_PER_MIB)} MiB`
        : ''

      precisions.push(`${candidate.precision} (${size} GiB${shortfall})`)
      skipped.set(candidate.name, precisions)
    }
  }

  if (skipped.size === 0) {
    return available
  }

  const requirements = Array.from(skipped, ([name, precisions]) =>
    `  ${name} · ${precisions.join(', ')}`
  ).join('\n')

  if (available.length === 0) {
    throw Object.assign(new Error(
      'I do not have enough free disk space to install a supported local model. ' +
      `I have ${free} GiB free. These are the space requirements after checking my cache.\n${requirements}`
    ), { code: 'ENOSPC' })
  }

  available[0].diskNotice = `I skipped these higher-ranked options because I have only ${free} GiB free on disk. ` +
    `Sizes exclude files I can reuse.\n${requirements}`

  return available
}

/**
 * Select the highest-ranked plan that fits current memory and disk budgets.
 */
export async function selectLocalLLM(onProgress = () => {}, capability, signal) {
  const [selected] = await planLocalLLMs(onProgress, capability, signal)
  return selected
}
