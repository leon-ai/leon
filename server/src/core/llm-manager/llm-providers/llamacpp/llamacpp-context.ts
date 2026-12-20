import fs from 'node:fs'
import path from 'node:path'

import {
  LLAMACPP_BUILD_PATH, LLAMACPP_BUILD_MANIFEST_PATH,
  LLAMACPP_PATH, LLAMACPP_ROOT_MANIFEST_PATH,
  LLAMACPP_SOURCE_BUILD_PATH, LLAMACPP_SOURCE_PATH, LLAMACPP_SOURCE_MANIFEST_PATH,
  PREFERRED_LOCAL_CONTEXT_TOKENS, MINIMUM_LOCAL_CONTEXT_TOKENS, LLAMACPP_DEFAULT_KV_CACHE_TYPE
} from '@/constants'
import { RuntimeHelper } from '@/helpers/runtime-helper'
import { SystemHelper } from '@/helpers/system-helper'
import { CPUArchitectures } from '@/types'
import type { LeonConfigSchema } from '@/schemas/config-schema'
import {
  getLocalLLMModelForFile, GGUF_TOKENIZER_KEYS, ORNITH_GGUF_ARCHITECTURE,
  ORNITH_LOCAL_MODEL_NAME, QWEN4_GGUF_ARCHITECTURE, QWEN4_LOCAL_MODEL_ID
} from '@/core/llm-manager/local-model-catalog'

/**
 * Owner-selected precision shared by KV memory estimates and inference.
 */
export type LlamaCPPKVCacheType = NonNullable<LeonConfigSchema['llm']['providers']['llamacpp']['kv_cache_type']>

enum MemoryKind {
  Device = 'device',
  Host = 'host'
}

/**
 * Execution path selected by the native layer and tensor placement.
 */
export enum LlamaCPPExecutionMode {
  GPU = 'gpu',
  CPUOffload = 'cpu_offload',
  CPUOnly = 'cpu_only'
}

const BYTES_PER_MIB = 1_024 * 1_024
const MIB_PER_GIB = 1_024
const MEMORY_RESERVE_RATIO = 0.1
const MINIMUM_HOST_RESERVE_MIB = 2 * MIB_PER_GIB
const MINIMUM_DEVICE_RESERVE_MIB = MIB_PER_GIB
// llama-fit-params only counts language allocations. Leave room for the image
// encoder's working buffers in addition to its projector weights.
const PROJECTOR_WORKSPACE_MIB = 512
const MINIMUM_EXPERT_CACHE_MIB = 1_024
const EXPERT_CACHE_ALIGNMENT_MIB = 128
const CUDA_PREFILL_BATCH_TOKENS = 2_048
const NATIVE_DRAFT_DEPTH = 2
const QWEN4_CACHED_EXPERT_DRAFT_DEPTH = 1
const DFLASH_WORKSPACE_MIB = 1_024
const DFLASH_DEPTH = 7
// The fit executable measures the main context only. MTP shares the model
// weights but still needs a second context and working buffers.
const NATIVE_DRAFT_RESERVE_MIB = 2_048
const NATIVE_DRAFT_TYPE = 'draft-mtp'
const QWEN4_ENGRAM_OVERRIDE = 'per_layer_token_embd=CPU'
const MAXIMUM_PROMPT_CACHE_MIB = 8 * MIB_PER_GIB
const CONTEXT_ALIGNMENT = 256
const ESTIMATION_TIMEOUT_MS = 30_000
const DEVICE_LIST_TIMEOUT_MS = 10_000
const DEVICE_LIST_HEADER = 'Available devices:'
const DEVICE_LINE = /^(\S+): .+$/
const DEVICE_FREE_MEMORY = /\((?:\d+(?:\.\d+)?) MiB, (\d+(?:\.\d+)?) MiB free\)$/
const FIT_ARGUMENTS = new Set(['-c', '-ngl', '-ts', '-ot'])
const EXECUTION_LABELS = {
  [LlamaCPPExecutionMode.GPU]: 'GPU',
  [LlamaCPPExecutionMode.CPUOffload]: 'CPU + GPU',
  [LlamaCPPExecutionMode.CPUOnly]: 'CPU'
}

/**
 * A valid model cannot be allocated within the current reserved memory budgets.
 */
export class LlamaCPPCapacityError extends Error {}

/**
 * The managed runtime cannot provide the detected hardware's execution backend.
 */
export class LlamaCPPBackendError extends Error {}

/**
 * Resolve a managed installation. The current prebuilt takes precedence over
 * older layouts after setup publishes its manifest.
 */
export function readLlamaCPPInstallation(): {
  version: string
  runtimeDirectory: string
} | null {
  const binary = SystemHelper.isWindows() ? 'llama-server.exe' : 'llama-server'
  const manifests = [
    [LLAMACPP_BUILD_MANIFEST_PATH, LLAMACPP_BUILD_PATH],
    [LLAMACPP_SOURCE_MANIFEST_PATH, LLAMACPP_SOURCE_PATH],
    [LLAMACPP_ROOT_MANIFEST_PATH, LLAMACPP_PATH]
  ] as const

  for (const [manifestPath, root] of manifests) {
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
      if (typeof manifest.runtimePath !== 'string' || !manifest.runtimePath.trim()) {
        continue
      }
      const runtimeDirectory = path.join(root, manifest.runtimePath)
      if (fs.existsSync(path.join(runtimeDirectory, binary))) {
        return { version: manifest.version, runtimeDirectory }
      }
    } catch {
      // An older installation can still supply the runtime.
    }
  }

  return null
}

/**
 * Resolve the installed native runtime identically in setup and inference.
 */
export function getLlamaCPPServerBinaryPath(): string {
  const binary = SystemHelper.isWindows() ? 'llama-server.exe' : 'llama-server'
  const installation = readLlamaCPPInstallation()
  if (installation) {
    return path.join(installation.runtimeDirectory, binary)
  }

  const source = path.join(LLAMACPP_SOURCE_BUILD_PATH, binary)
  return fs.existsSync(source) ? source : path.join(LLAMACPP_BUILD_PATH, binary)
}

/**
 * Read the managed build number for model compatibility checks. Custom builds may omit it.
 */
export function getManagedLlamaCPPBuild(): number | undefined {
  const version = readLlamaCPPInstallation()?.version
  const build = typeof version === 'string' ? version.match(/^b(\d+)$/)?.[1] : undefined

  return build === undefined ? undefined : Number(build)
}

/**
 * Read actual devices from a native binary, excluding backend startup logs.
 */
export async function listLlamaCPPDevices(
  binary: string,
  { timeoutMs = DEVICE_LIST_TIMEOUT_MS, signal }: { timeoutMs?: number, signal?: AbortSignal } = {}
): Promise<{
  id: string
  freeMiB: number | null
}[]> {
  const output = await RuntimeHelper.runBinary(binary, ['--list-devices'], {
    timeoutMs, ...(signal && { signal })
  })
  const lines = output.split('\n').map((line) => line.trim())
  const header = lines.indexOf(DEVICE_LIST_HEADER)
  if (header < 0) {
    return []
  }

  return lines.slice(header + 1).flatMap((line) => {
    const id = line.match(DEVICE_LINE)?.[1]
    if (!id) {
      return []
    }
    const freeMemory = line.match(DEVICE_FREE_MEMORY)?.[1]

    return [{ id, freeMiB: freeMemory === undefined ? null : Number(freeMemory) }]
  })
}

/**
 * Keep setup estimates aligned with the native inference allocation settings.
 */
export function getLlamaCPPModelArguments(
  modelPath: string,
  kvCacheType: LlamaCPPKVCacheType = LLAMACPP_DEFAULT_KV_CACHE_TYPE
): string[] {
  return ['--model', modelPath, '--flash-attn', 'on',
    '--cache-type-k', kvCacheType, '--cache-type-v', kvCacheType]
}

/**
 * Uses the matched DFlash-2 checkpoint only after native memory fitting.
 */
export function getLlamaCPPDraftArguments(draftPath: string): string[] {
  return ['--spec-type', 'draft-dflash', '--spec-draft-model', draftPath,
    '--spec-draft-ngl', 'all', '--spec-draft-n-max', String(DFLASH_DEPTH)]
}

/**
 * Budget current host availability after reserving system and prompt-cache memory.
 */
export function getLlamaCPPHostMemoryBudget(reserveMiB?: number): {
  totalMiB: number
  availableMiB: number
  hostBudgetMiB: number
  cacheMiB: number
  unifiedMemory: boolean
} {
  const totalMiB = Math.floor(SystemHelper.getTotalRAM() * MIB_PER_GIB)
  const availableMiB = Math.min(totalMiB,
    Math.floor(SystemHelper.getFreeRAMInBytes() / BYTES_PER_MIB))
  const hostReserve = reserveMiB ?? Math.max(MINIMUM_HOST_RESERVE_MIB,
    Math.ceil(totalMiB * MEMORY_RESERVE_RATIO))
  const cacheMiB = Math.min(MAXIMUM_PROMPT_CACHE_MIB,
    Math.floor(availableMiB * MEMORY_RESERVE_RATIO))
  const hostBudgetMiB = availableMiB - hostReserve - cacheMiB

  if (hostBudgetMiB <= 0) {
    throw new LlamaCPPCapacityError('Not enough available RAM to load a local model while retaining the memory reserve.')
  }

  return {
    totalMiB, availableMiB, hostBudgetMiB, cacheMiB,
    unifiedMemory: SystemHelper.isMacOS() &&
      SystemHelper.getInformation().cpuArchitecture === CPUArchitectures.ARM64 }
}

interface MemoryRow {
  kind: MemoryKind
  name: string
  self: number
  model: number
  context: number
  compute: number
  total?: number
  free?: number
}

interface GGUFModelArchitecture {
  name?: string
  architecture: string
  draftLayers: number
}

/**
 * Native allocation and reserved capacity for one inference device, in MiB.
 */
export interface LlamaCPPDeviceAllocation {
  name: string
  totalMiB: number
  availableMiB: number
  estimatedMiB: number
  budgetMiB: number
  modelMiB: number
  contextMiB: number
  computeMiB: number
}

/**
 * A native allocation plan verified against device and host memory budgets.
 */
export interface LlamaCPPContextPlan {
  arguments: string[]
  contextTokens: number
  hostTotalMiB: number
  hostAvailableMiB: number
  hostBudgetMiB: number
  cacheMiB: number
  estimatedMiB: number
  hostEstimatedMiB: number
  devices: LlamaCPPDeviceAllocation[]
  executionMode: LlamaCPPExecutionMode
  gpuLayers: number
  projectorOnGPU?: boolean
  draftOnGPU?: boolean
  cpuOffloadedModelRatio: number
  uncachedOffloadRatio: number
  expertCacheMiB: number
  prefillBatchTokens?: number
  headroomRatio: number
  unifiedMemory: boolean
}

/**
 * Describe the execution path and each physical memory budget independently.
 */
export function describeLlamaCPPContextPlan(
  plan: LlamaCPPContextPlan, separator = '; '
): string {
  const gib = (mib: number): string => (mib / MIB_PER_GIB).toFixed(1)
  const memory = (
    label: string, total: number, available: number, budget: number, estimated: number
  ): string => {
    return `${label} (GiB) · ${gib(total)} total · ${gib(available)} available · ` +
      `${gib(available - budget)} reserved · ${gib(budget)} budget · ${gib(estimated)} estimated`
  }
  const allocations = [
    memory(
      plan.unifiedMemory ? 'Shared RAM' : 'RAM', plan.hostTotalMiB, plan.hostAvailableMiB,
      plan.hostBudgetMiB, plan.hostEstimatedMiB
    ),
    ...plan.devices.map((device) => memory(
      device.name, device.totalMiB, device.availableMiB, device.budgetMiB, device.estimatedMiB
    ))
  ]
  const projector = plan.projectorOnGPU === undefined ? '' :
    ` · vision projector on ${plan.projectorOnGPU ? 'GPU' : 'CPU'}`

  const expertCache = plan.expertCacheMiB
    ? ` · expert cache ${gib(plan.expertCacheMiB)} GiB`
    : ''
  const draft = plan.draftOnGPU ? ' · DFlash-2 on GPU' :
    plan.arguments.includes(NATIVE_DRAFT_TYPE) ? ' · MTP drafting' : ''
  const prefill = plan.prefillBatchTokens ? ` · prefill batch ${plan.prefillBatchTokens} tokens` : ''

  const execution = `${EXECUTION_LABELS[plan.executionMode]} execution${projector}${draft}${expertCache}${prefill}`

  return [execution, ...allocations].join(separator)
}

async function estimateMemory(binary: string, args: string[]): Promise<MemoryRow[]> {
  const output = await RuntimeHelper.runBinary(binary, [
    ...args, '--fit-print', 'on', '--log-jsonl', '--verbose'
  ], { timeoutMs: ESTIMATION_TIMEOUT_MS })
  let rows: unknown

  // The estimator mixes structured events with its human-readable summary.
  for (const line of output.split('\n')) {
    if (line.startsWith('{')) {
      const event = JSON.parse(line)
      if (event.type === 'fit_memory_breakdown' && event.data?.unit === 'MiB') {
        rows = event.data.rows
      }
    }
  }

  if (!Array.isArray(rows)) {
    throw new Error('llama.cpp did not report its estimated memory allocation.')
  }

  const allocations = rows.filter((row) =>
    row.kind === MemoryKind.Device || row.kind === MemoryKind.Host
  ) as MemoryRow[]
  if (!allocations.some((row) => row.kind === MemoryKind.Host) ||
      allocations.some((row) =>
        [row.self, row.model, row.context, row.compute].some((value) =>
          !Number.isSafeInteger(value) || value < 0
        ) ||
        (row.kind === MemoryKind.Device &&
          (!Number.isSafeInteger(row.total) || !Number.isSafeInteger(row.free) ||
            row.total! <= 0 || row.free! < 0)))) {
    throw new Error('llama.cpp returned an invalid memory estimate.')
  }

  return allocations
}

function parseFitArguments(output: string): string[] {
  const args: string[] = []
  const tokens = output.trim().split(' ')

  // These are native flag/value pairs, never a shell command. Tensor overrides
  // are quoted as one value by the estimator and passed directly to spawn.
  for (let index = 0; index < tokens.length; index += 1) {
    const flag = tokens[index]!
    let value = tokens[++index]
    if (value?.startsWith('"')) {
      while (!value.endsWith('"') && index + 1 < tokens.length) {
        value += ` ${tokens[++index]}`
      }
      if (!value.endsWith('"')) {
        throw new Error('llama.cpp returned an unterminated tensor override.')
      }
      value = value.slice(1, -1)
    }
    if (!FIT_ARGUMENTS.has(flag) || !value) {
      throw new Error('llama.cpp returned invalid fitted arguments.')
    }

    args.push(flag, value)
  }

  const context = Number(args[args.indexOf('-c') + 1])
  if (!args.includes('-c') || !Number.isSafeInteger(context) || context < 1) {
    throw new Error('llama.cpp did not select a valid context capacity.')
  }

  const gpuLayers = Number(args[args.indexOf('-ngl') + 1])
  if (!args.includes('-ngl') || !Number.isSafeInteger(gpuLayers) || gpuLayers < -2) {
    throw new Error('llama.cpp did not select a valid GPU layer allocation.')
  }

  return args
}

/**
 * Exhaust the full model search in setup, or all placements at startup, before
 * accepting shorter context. A fixed minimum limits a caller to one pass.
 */
export async function withLlamaCPPContextFallback<T>(
  fit: (minimumContextTokens: number) => Promise<T>,
  fixedMinimum?: number
): Promise<T> {
  if (fixedMinimum !== undefined) {
    return fit(fixedMinimum)
  }

  try {
    return await fit(PREFERRED_LOCAL_CONTEXT_TOKENS)
  } catch (error) {
    if (!(error instanceof LlamaCPPCapacityError)) {
      throw error
    }

    return fit(MINIMUM_LOCAL_CONTEXT_TOKENS)
  }
}

/**
 * Uses the managed runtime's own GGUF estimates and fitter before allocating
 * weights. CPU, discrete GPU and unified-memory machines retain host headroom;
 * cache storage is budgeted separately from the active model and context.
 */
export async function resolveLlamaCPPContextPlan(
  serverBinary: string,
  modelArguments: string[],
  reserveMiB?: number,
  fixedContextTokens?: number,
  options: {
    requireGPU?: boolean
    minimumContextTokens?: number
    projectorSizeBytes?: number
    draftSizeBytes?: number
    gguf?: GGUFModelArchitecture
  } = {}
): Promise<LlamaCPPContextPlan> {
  const modelPath = modelArguments[modelArguments.indexOf('--model') + 1] ?? ''
  const gguf = options.gguf ?? await readModelArchitecture(modelPath)
  const catalogModel = getLocalLLMModelForFile(path.basename(modelPath))
  const isQwen4 = gguf === undefined
    ? catalogModel?.id === QWEN4_LOCAL_MODEL_ID
    : gguf.architecture === QWEN4_GGUF_ARCHITECTURE
  const isOrnith = gguf?.architecture === ORNITH_GGUF_ARCHITECTURE &&
    (gguf.name ?? catalogModel?.name) === ORNITH_LOCAL_MODEL_NAME
  const useDraft = isQwen4 && (gguf === undefined || gguf.draftLayers > 0)
  const projectorMiB = options.projectorSizeBytes
    ? Math.ceil(options.projectorSizeBytes / BYTES_PER_MIB) + PROJECTOR_WORKSPACE_MIB
    : 0
  const fit = (
    minimumContextTokens: number,
    projectorOnGPU?: boolean,
    tuning?: {
      expertCacheMiB?: number
      prefillBatchTokens?: number
      useDraft?: boolean
      externalDraftMiB?: number
      allowContextFit?: boolean
    }
  ): Promise<LlamaCPPContextPlan> => {
    const contextTokens = tuning && !tuning.allowContextFit ? minimumContextTokens : fixedContextTokens

    return fitLlamaCPPContext(serverBinary, modelArguments, reserveMiB, contextTokens, {
      ...options, minimumContextTokens, isQwen4, useDraft,
      ...tuning,
      ...(projectorOnGPU === undefined ? {} : { projectorMiB, projectorOnGPU })
    })
  }

  const plan = await withLlamaCPPContextFallback(async (minimumContextTokens) => {
    let placement: LlamaCPPContextPlan | undefined
    if (projectorMiB) {
      if (options.requireGPU) {
        placement = await fit(minimumContextTokens, true).catch(allowCapacityFallback)
      }

      // Moving only the projector to CPU can keep language decoding on the GPU.
      if (placement?.executionMode !== LlamaCPPExecutionMode.GPU) {
        const cpuPlan = await fit(minimumContextTokens, false).catch(allowCapacityFallback)
        if (cpuPlan && (!placement || cpuPlan.cpuOffloadedModelRatio < placement.cpuOffloadedModelRatio)) {
          placement = cpuPlan
        }
      }
    }

    return placement ?? fit(minimumContextTokens)
  }, fixedContextTokens ?? options.minimumContextTokens)

  const singleCUDA = !plan.unifiedMemory && plan.devices.length === 1 &&
    plan.devices[0]!.name.startsWith('CUDA')

  // Fit the draft alongside the target and projector without reducing an
  // explicit context or going below the preferred window for automatic plans.
  const singleMetal = plan.unifiedMemory && plan.devices.length === 1 &&
    plan.devices[0]!.name.startsWith('MTL')
  if (options.draftSizeBytes && plan.executionMode === LlamaCPPExecutionMode.GPU &&
      (singleCUDA || singleMetal)) {
    const externalDraftMiB = Math.ceil(options.draftSizeBytes / BYTES_PER_MIB) + DFLASH_WORKSPACE_MIB
    const minimum = fixedContextTokens ?? options.minimumContextTokens ??
      Math.min(plan.contextTokens, PREFERRED_LOCAL_CONTEXT_TOKENS)
    const tuned = await fit(minimum, plan.projectorOnGPU, {
      externalDraftMiB, allowContextFit: true
    }).catch(allowCapacityFallback)
    if (tuned?.executionMode === LlamaCPPExecutionMode.GPU) {
      return { ...tuned, draftOnGPU: true }
    }
  }

  if (isOrnith && singleCUDA && plan.executionMode === LlamaCPPExecutionMode.GPU) {
    // Prefer native drafts for generation. Keep language weights on the GPU
    // even when the second context or a larger prefill workspace cannot fit.
    const wide = { prefillBatchTokens: CUDA_PREFILL_BATCH_TOKENS }
    const candidates = gguf.draftLayers > 0
      ? [{ ...wide, useDraft: true }, { useDraft: true }, wide]
      : [wide]

    for (const candidate of candidates) {
      const tuned = await fit(plan.contextTokens, plan.projectorOnGPU, candidate)
        .catch(allowCapacityFallback)
      if (tuned?.executionMode === LlamaCPPExecutionMode.GPU && tuned.contextTokens === plan.contextTokens) {
        return tuned
      }
    }
    return plan
  }
  if (!isQwen4 || !plan.arguments.includes('-ot') ||
      !plan.devices.some(({ name }) => name.startsWith('CUDA'))) {
    return plan
  }

  // Trade permanent GPU weights for routed experts in proportion to the
  // spilled weights. Every displaced weight also needs room in host RAM.
  let cacheMiB = MINIMUM_EXPERT_CACHE_MIB
  if (singleCUDA) {
    const available = Math.min(
      plan.devices[0]!.modelMiB * plan.cpuOffloadedModelRatio,
      plan.hostBudgetMiB - plan.hostEstimatedMiB
    )
    cacheMiB = Math.max(cacheMiB,
      Math.floor(available / EXPERT_CACHE_ALIGNMENT_MIB) * EXPERT_CACHE_ALIGNMENT_MIB)
  }

  // Fit the larger prefill workspace at the selected context and projector placement.
  // Give up the extra workspace before reducing the expert cache used during decoding.
  const largerBatches = singleCUDA ? [CUDA_PREFILL_BATCH_TOKENS] : []
  for (const size of new Set([cacheMiB, MINIMUM_EXPERT_CACHE_MIB, 0])) {
    // The uncached plan already covers the native default batch.
    for (const batch of size ? [...largerBatches, undefined] : largerBatches) {
      const candidate = await fit(plan.contextTokens, plan.projectorOnGPU, {
        expertCacheMiB: size,
        ...(batch ? { prefillBatchTokens: batch } : {})
      }).catch(allowCapacityFallback)
      if (candidate && candidate.contextTokens === plan.contextTokens &&
          candidate.executionMode === LlamaCPPExecutionMode.CPUOffload && candidate.arguments.includes('-ot')) {
        return candidate
      }
    }
  }
  return plan
}

/**
 * Read the language architecture from the local entry shard, including renamed
 * GGUFs. llama.cpp still owns format validation for files its JS reader cannot parse.
 */
async function readModelArchitecture(modelPath: string): Promise<GGUFModelArchitecture | undefined> {
  try {
    const { readGgufFileInfo } = await import('node-llama-cpp')
    const { metadata, architectureMetadata } = await readGgufFileInfo(modelPath, {
      sourceType: 'filesystem', readTensorInfo: false, spliceSplitFiles: false,
      ignoreKeys: GGUF_TOKENIZER_KEYS, logWarnings: false,
      signal: AbortSignal.timeout(ESTIMATION_TIMEOUT_MS)
    })
    return {
      ...(metadata.general.name ? { name: metadata.general.name } : {}),
      architecture: metadata.general.architecture,
      draftLayers: architectureMetadata?.nextn_predict_layers ?? 0
    }
  } catch {
    return undefined
  }
}

function allowCapacityFallback(error: unknown): undefined {
  if (!(error instanceof LlamaCPPCapacityError)) {
    throw error
  }

  return undefined
}

async function fitLlamaCPPContext(
  serverBinary: string,
  modelArguments: string[],
  reserveMiB: number | undefined,
  fixedContextTokens: number | undefined,
  options: {
    requireGPU?: boolean
    minimumContextTokens: number
    projectorMiB?: number
    projectorOnGPU?: boolean
    useDraft: boolean
    isQwen4: boolean
    expertCacheMiB?: number
    prefillBatchTokens?: number
    externalDraftMiB?: number
  }
): Promise<LlamaCPPContextPlan> {
  const binary = path.join(path.dirname(serverBinary),
    SystemHelper.isWindows() ? 'llama-fit-params.exe' : 'llama-fit-params')
  const hostBudget = getLlamaCPPHostMemoryBudget(reserveMiB)
  const { totalMiB, availableMiB, cacheMiB, unifiedMemory } = hostBudget
  const projectorMiB = options.projectorMiB ?? 0
  const draftMiB = options.externalDraftMiB ?? (options.useDraft ? NATIVE_DRAFT_RESERVE_MIB : 0)
  const expertCacheArguments = options.expertCacheMiB
    ? ['--moe-cache-mib', String(options.expertCacheMiB)] : []
  const hostBudgetMiB = hostBudget.hostBudgetMiB -
    (unifiedMemory || !options.projectorOnGPU ? projectorMiB : 0) -
    (unifiedMemory || !options.externalDraftMiB ? draftMiB : 0)

  if (hostBudgetMiB <= 0) {
    throw new LlamaCPPCapacityError('Not enough available RAM for the local model and its inference buffers.')
  }

  const loadArguments = options.isQwen4 ? ['--load-mode', 'mmap', '--lazy-mode', 'on'] : []
  const batchArguments = options.prefillBatchTokens
    ? ['--batch-size', String(options.prefillBatchTokens), '--ubatch-size', String(options.prefillBatchTokens)]
    : []
  const fitModelArguments = [...modelArguments, ...loadArguments, ...expertCacheArguments, ...batchArguments]
  // A model's native maximum can inflate the host workspace and cause the
  // fitter to offload layers that fit at the requested context.
  const initial = await estimateMemory(binary, fixedContextTokens === undefined
    ? fitModelArguments
    : [...fitModelArguments, '--ctx-size', String(fixedContextTokens)])
  const devices = initial.filter((row) => row.kind === MemoryKind.Device)
  if (options.requireGPU && devices.length === 0) {
    throw new LlamaCPPBackendError('I cannot use the detected GPU with my managed llama.cpp runtime. Check its backend, runtime libraries and graphics driver before selecting a local model.')
  }

  const deviceReserve = (row: MemoryRow): number => (reserveMiB ??
    Math.max(MINIMUM_DEVICE_RESERVE_MIB, Math.ceil(row.total! * MEMORY_RESERVE_RATIO))) +
    (!unifiedMemory ? draftMiB : 0) +
    // Ornith's dense draft head needs a second compute workspace comparable
    // to the main context's. Its size depends on the physical prefill batch.
    (options.useDraft && !options.isQwen4 ? row.compute : 0) +
    (options.projectorOnGPU && row.name === devices[0]?.name ? projectorMiB : 0)
  const hostAllocation = initial.find((row) => row.kind === MemoryKind.Host)!.self
  const margins = devices.length > 0
    ? devices.map((row) => Math.max(deviceReserve(row), unifiedMemory
        ? row.free! - Math.max(0, hostBudgetMiB - hostAllocation)
        : 0))
    // Native CPU fitting uses total RAM, so include memory already in use.
    : [totalMiB - hostBudgetMiB]
  const { minimumContextTokens } = options
  const fitArguments = ['--fit-target', margins.join(','),
    '--fit-ctx', String(minimumContextTokens)]
  let contextLimit = fixedContextTokens

  while (true) {
    let output: string
    try {
      output = await RuntimeHelper.runBinary(binary, [
        ...fitModelArguments, ...fitArguments,
        ...(contextLimit ? ['--ctx-size', String(contextLimit)] : []),
        '--log-disable'
      ], { timeoutMs: ESTIMATION_TIMEOUT_MS })
    } catch (error) {
      if ((error as { code?: unknown }).code === 1) {
        throw new LlamaCPPCapacityError('The native fitter could not allocate this model.', { cause: error })
      }
      throw error
    }
    const fitted = parseFitArguments(output)
    // The fitter refuses explicit tensor overrides during automatic placement.
    // Keep the Engram on CPU in the final allocation check and at startup.
    const allocationArguments = options.isQwen4
      ? [...fitted, '--override-tensor', QWEN4_ENGRAM_OVERRIDE]
      : fitted
    const contextTokens = Number(fitted[fitted.indexOf('-c') + 1])
    // A native fit can be limited by the model's trained context. Enforce the
    // current pass even when the fitter returns a smaller window.
    if (contextTokens < minimumContextTokens) {
      throw new LlamaCPPCapacityError(`The local model cannot retain the required ${minimumContextTokens.toLocaleString('en-US')}-token context within the available memory budgets.`)
    }

    const rows = await estimateMemory(binary, [...fitModelArguments, ...allocationArguments])
    const hostMiB = rows.filter((row) => unifiedMemory || row.kind === MemoryKind.Host)
      .reduce((total, row) => total + row.self, 0)
    const devicesFit = rows.every((row) => row.kind !== MemoryKind.Device ||
      row.self <= row.free! - deviceReserve(row))
    if (hostMiB <= hostBudgetMiB && devicesFit) {
      const gpuLayers = Number(fitted[fitted.indexOf('-ngl') + 1])
      const deviceAllocations = rows.filter((row) => row.kind === MemoryKind.Device)
        .map((row) => ({
          name: row.name,
          totalMiB: row.total!,
          availableMiB: row.free!,
          estimatedMiB: row.self,
          budgetMiB: Math.max(0, row.free! - deviceReserve(row)),
          modelMiB: row.model,
          contextMiB: row.context,
          computeMiB: row.compute
        }))
      const usesGPU = gpuLayers !== 0 && deviceAllocations.some((device) => device.modelMiB > 0)
      const fullGPUModelMiB = devices.reduce((total, device) => total + device.model, 0)
      const residentGPUModelMiB = deviceAllocations.reduce((total, device) => total + device.modelMiB, 0)
      const executionMode = !usesGPU
        ? LlamaCPPExecutionMode.CPUOnly
        : gpuLayers >= 0 || fitted.includes('-ot')
          ? LlamaCPPExecutionMode.CPUOffload
          : LlamaCPPExecutionMode.GPU

      if (options.requireGPU && executionMode === LlamaCPPExecutionMode.CPUOnly) {
        throw new LlamaCPPCapacityError('I cannot use the detected GPU for this local model within the available memory budgets.')
      }

      return {
        arguments: [
          ...loadArguments,
          ...allocationArguments,
          ...expertCacheArguments,
          ...batchArguments,
          ...(options.useDraft
            // Shorter drafts limit the extra expert work when some weights
            // remain on the host and verified tokens use the device cache.
            ? ['--spec-type', NATIVE_DRAFT_TYPE, '--spec-draft-n-max',
                String(options.expertCacheMiB ? QWEN4_CACHED_EXPERT_DRAFT_DEPTH : NATIVE_DRAFT_DEPTH),
                '--spec-draft-type-k', modelArguments[modelArguments.indexOf('--cache-type-k') + 1]!,
                '--spec-draft-type-v', modelArguments[modelArguments.indexOf('--cache-type-v') + 1]!]
            : []),
          '--fit', 'off', '--cache-ram', String(cacheMiB)
        ],
        contextTokens, hostBudgetMiB, cacheMiB,
        hostTotalMiB: totalMiB,
        hostAvailableMiB: availableMiB,
        estimatedMiB: rows.reduce((total, row) => total + row.self, 0),
        hostEstimatedMiB: hostMiB,
        devices: deviceAllocations,
        executionMode,
        gpuLayers,
        ...(options.projectorOnGPU === undefined ? {} : { projectorOnGPU: options.projectorOnGPU }),
        // Compare weights with the initial all-GPU allocation so host-mapped
        // embeddings are not mistaken for layers executing on the CPU.
        cpuOffloadedModelRatio: fullGPUModelMiB > 0
          ? Math.max(0, Math.min(1, 1 - residentGPUModelMiB / fullGPUModelMiB))
          : 0,
        expertCacheMiB: options.expertCacheMiB ?? 0,
        ...(options.prefillBatchTokens ? { prefillBatchTokens: options.prefillBatchTokens } : {}),
        // Cache capacity approximates how much of the spilled model can be
        // reused on device. Actual misses depend on routing for each prompt.
        uncachedOffloadRatio: fullGPUModelMiB > 0
          ? Math.max(0, 1 - (residentGPUModelMiB + (options.expertCacheMiB ?? 0)) / fullGPUModelMiB)
          : 0,
        unifiedMemory,
        // Free system RAM cannot hide a nearly full discrete GPU.
        headroomRatio: Math.max(0, Math.min(
          1 - hostMiB / hostBudgetMiB,
          ...deviceAllocations.map((device) =>
            device.budgetMiB > 0 ? 1 - device.estimatedMiB / device.budgetMiB : 0
          )
        ))
      }
    }

    // Device fitting can spill weights into host RAM. Recheck the complete
    // placement and reduce context if either memory budget is still exceeded.
    if (fixedContextTokens !== undefined || contextTokens <= minimumContextTokens) {
      throw new LlamaCPPCapacityError('The local model cannot fit in available memory while retaining the memory reserve.')
    }
    contextLimit = Math.max(minimumContextTokens,
      Math.floor(contextTokens / 2 / CONTEXT_ALIGNMENT) * CONTEXT_ALIGNMENT)
  }
}
