import fs from 'node:fs/promises'
import path from 'node:path'

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { planLocalLLMs, selectLocalLLM, rankLocalLLMPlans } from '@@/scripts/setup/local-llm-selection'
import { getLocalLLMWeightFiles, LOCAL_LLM_MODELS } from '@/core/llm-manager/local-model-catalog'
import { LlamaCPPBackendError, LlamaCPPCapacityError, LlamaCPPExecutionMode } from '@/core/llm-manager/llm-providers/llamacpp/llamacpp-context'

const fixture = await vi.hoisted(async () => {
  const fs = await import('node:fs/promises')
  const path = await import('node:path')
  const os = await import('node:os')
  return {
    root: await fs.mkdtemp(path.join(os.tmpdir(), 'leon-model-selection-')),
    run: vi.fn(), get: vi.fn(), read: vi.fn(), fit: vi.fn(), devices: vi.fn(),
    selectEndpoint: vi.fn(),
    budget: { hostBudgetMiB: 12_000, cacheMiB: 1_000, unifiedMemory: true },
    settings: {} as { context_size?: number, kv_cache_type?: 'q4_0' | 'q8_0' }
  }
})

vi.mock('@/constants', () => ({
  CODEBASE_PATH: process.cwd(),
  LLM_DIR_PATH: path.join(fixture.root, 'models'),
  LLMFIT_INSTALL_PATH: path.join(fixture.root, 'bin'),
  TMP_PATH: path.join(fixture.root, 'tmp'),
  PREFERRED_LOCAL_CONTEXT_TOKENS: 131_072,
  MINIMUM_LOCAL_CONTEXT_TOKENS: 32_768,
  LLAMACPP_DEFAULT_KV_CACHE_TYPE: 'q8_0'
}))
vi.mock('@/config', () => ({
  CONFIG_MANAGER: { getConfig: (): object => ({ llm: { providers: { llamacpp: fixture.settings } } }) }
}))
vi.mock('@/helpers/runtime-helper', () => ({ RuntimeHelper: { runBinary: fixture.run } }))
vi.mock('@/helpers/system-helper', () => ({ SystemHelper: {
  isWindows: (): boolean => false,
  hasGPU: async (): Promise<boolean> => true,
  getFreeVRAM: async (): Promise<number> => 12
} }))
vi.mock('@/helpers/network-helper', () => ({ NetworkHelper: { setHuggingFaceURL: fixture.selectEndpoint } }))
vi.mock('axios', () => ({ default: { get: fixture.get } }))
vi.mock('node-llama-cpp', () => ({ readGgufFileInfo: fixture.read }))
vi.mock('@/core/llm-manager/llm-providers/llamacpp/llamacpp-context', async (load) => ({
  ...await load<typeof import('@/core/llm-manager/llm-providers/llamacpp/llamacpp-context')>(),
  getLlamaCPPHostMemoryBudget: (): object => fixture.budget,
  getLlamaCPPServerBinaryPath: (): string => '/fixture/llama-server',
  getManagedLlamaCPPBuild: (): undefined => undefined,
  listLlamaCPPDevices: fixture.devices,
  getLlamaCPPModelArguments: (model: string, cacheType: string): string[] => [
    '--model', model, '--cache-type-k', cacheType, '--cache-type-v', cacheType
  ],
  resolveLlamaCPPContextPlan: fixture.fit
}))

beforeEach(() => {
  fixture.budget.hostBudgetMiB = 12_000
  fixture.budget.unifiedMemory = true
  fixture.settings = {}
  fixture.devices.mockReset().mockResolvedValue([])
  fixture.selectEndpoint.mockReset().mockImplementation(async (url: string) => url)
  fixture.get.mockReset().mockImplementation(async (url: string, options?: { responseType?: string }) =>
    options?.responseType === 'arraybuffer' ? { data: Buffer.from('GGUF') } : { data: {
    sha: LOCAL_LLM_MODELS.find((model) => url.includes(model.repository))?.revision ?? 'pinned-revision',
    siblings: LOCAL_LLM_MODELS.filter((model) => url.includes(model.repository)).flatMap((model) => [
      ...model.precisions.flatMap(({ name }) => getLocalLLMWeightFiles(model, name).map(({ repositoryPath }) => ({
        rfilename: repositoryPath, size: 1_024, lfs: { sha256: 'a'.repeat(64) }
      }))),
      { rfilename: model.projectorFileName, size: 2_048, lfs: { sha256: 'b'.repeat(64) } },
      ...(model.draftFileName
        ? [{ rfilename: model.draftFileName, size: 3_072, lfs: { sha256: 'c'.repeat(64) } }]
        : [])
    ])
    } })
  fixture.run.mockReset().mockResolvedValue(JSON.stringify({
    run_paths: [
      { path: 'gpu', feasible: true, estimated_tps: 25 },
      { path: 'cpu_offload', feasible: true, estimated_tps: 3 },
      { path: 'cpu_only', feasible: true, estimated_tps: 1 }
    ]
  }))
  fixture.read.mockReset().mockImplementation(async (file: string) => ({
    metadata: {
      general: { architecture: 'fixture' },
      fixture: {
        context_length: file.includes('Muse-Glimmer-1.5-30B') ? 1_048_576 : 262_144,
        ...(file.includes('Qwen4-35B-A3B') ? { expert_count: 256 } : {})
      }
    },
    infoEndOffset: 4
  }))
  fixture.fit.mockReset().mockResolvedValue({
    arguments: [], contextTokens: 262_144, hostBudgetMiB: 12_000,
    estimatedMiB: 8_000, cacheMiB: 1_000, draftOnGPU: true,
    executionMode: LlamaCPPExecutionMode.GPU, headroomRatio: 0.3
  })
})

afterAll(async () => {
  await fs.rm(fixture.root, { recursive: true, force: true })
})

describe('local model selection', () => {
  it('reports disk requirements only for higher-ranked options that cannot be installed', async () => {
    const gib = 1_024 ** 3
    const disk = await fs.statfs(fixture.root)
    const get = fixture.get.getMockImplementation()!

    vi.spyOn(fs, 'statfs').mockResolvedValue({ ...disk, bsize: gib, bavail: 2 })
    fixture.get.mockImplementation(async (url: string, options?: { responseType?: string }) => {
      const result = await get(url, options)

      for (const file of result.data.siblings ?? []) {
        if (file.rfilename === 'dflash-Muse-Glimmer-1.5-30B-Q4_K_M.gguf') {
          file.size = 3 * gib
        }
        if (file.rfilename === 'mmproj-Ornith-1.5-9B-BF16.gguf') {
          file.size = 4 * gib
        }
      }

      return result
    })

    const selected = await selectLocalLLM()

    expect(selected.name).toBe('Qwen4-35B-A3B')
    expect(selected.diskNotice).toContain('2.0 GiB free')
    expect(selected.diskNotice).toContain('Muse-Glimmer-1.5-30B')
    expect(selected.diskNotice).toContain('UD-Q4_K_XL (3.0 GiB)')
    expect(selected.diskNotice).not.toContain('Ornith')
  })

  it('reports the shortfall when free and required space round to the same GiB value', async () => {
    const disk = await fs.statfs(fixture.root)

    vi.spyOn(fs, 'statfs').mockResolvedValue({ ...disk, bavail: 0 })

    await expect(selectLocalLLM()).rejects.toThrow('short by 1 MiB')
  })

  it('evaluates original precision through metadata and cleans up all planning files', async () => {
    const steps: string[] = []
    const selected = await selectLocalLLM((label: string) => steps.push(label))
    expect(steps).toContain(`Assessing ${selected.name} ${selected.precision}...`)
    expect(fixture.read.mock.calls.some(([url]) => url.includes('-BF16.gguf'))).toBe(true)
    expect(await fs.readdir(path.join(fixture.root, 'tmp'))).toEqual([])
  })

  it('prefetches headers during serial native fitting through one selected endpoint', async () => {
    const get = fixture.get.getMockImplementation()!
    const fit = fixture.fit.getMockImplementation()!
    let downloads = 0
    let simultaneousDownloads = 0
    let fitting = false
    let overlapped = false

    fixture.get.mockImplementation(async (url: string, options?: { responseType?: string }) => {
      if (options?.responseType !== 'arraybuffer') {
        return get(url, options)
      }

      downloads++
      simultaneousDownloads = Math.max(simultaneousDownloads, downloads)
      await new Promise<void>((resolve) => setImmediate(resolve))
      downloads--
      return get(url, options)
    })
    fixture.fit.mockImplementation(async (...args: unknown[]) => {
      expect(fitting).toBe(false)
      fitting = true
      overlapped ||= downloads > 0
      await new Promise<void>((resolve) => setImmediate(resolve))
      fitting = false
      return fit(...args)
    })

    await selectLocalLLM()
    expect(fixture.selectEndpoint).toHaveBeenCalledOnce()
    expect(simultaneousDownloads).toBeGreaterThan(1)
    expect(simultaneousDownloads).toBeLessThanOrEqual(3)
    expect(overlapped).toBe(true)
  })

  it('tries a larger range when the first response lacks the full tensor table', async () => {
    const get = fixture.get.getMockImplementation()!
    const read = fixture.read.getMockImplementation()!
    const ranges: string[] = []
    const fileName = 'Ornith-1.5-9B-Q6_K.gguf'
    const mib = 1_024 * 1_024

    fixture.get.mockImplementation(async (url: string, options?: {
      responseType?: string
      headers?: { Range: string }
    }) => {
      const result = await get(url, options)
      if (url.endsWith(fileName) && options?.headers) {
        ranges.push(options.headers.Range)
        return ranges.length === 1 ? result : { data: Buffer.alloc(8) }
      }
      const file = result.data.siblings?.find(({ rfilename }: { rfilename: string }) =>
        rfilename === fileName)
      if (file) {
        file.size = 20 * mib
      }
      return result
    })
    fixture.read.mockImplementation(async (file: string) => {
      const info = await read(file)
      return file.endsWith(fileName) ? { ...info, infoEndOffset: 8 } : info
    })

    await selectLocalLLM()
    expect(ranges).toEqual([`bytes=0-${12 * mib - 1}`, `bytes=0-${16 * mib - 1}`])
  })

  it('rejects weights exceeding available memory before fetching their headers', async () => {
    const getMetadata = fixture.get.getMockImplementation()!
    fixture.get.mockImplementation(async (url: string) => {
      const result = await getMetadata(url)
      for (const file of result.data.siblings) {
        file.size = 20_000 * 1_024 * 1_024
      }
      return result
    })
    await expect(selectLocalLLM()).rejects.toThrow('available memory')
    expect(fixture.read).not.toHaveBeenCalled()
  })

  it('keeps a full-context model ahead of a more capable model that needs shorter context', async () => {
    const fit = fixture.fit.getMockImplementation()!

    fixture.fit.mockImplementation(async (
      _binary, args: string[], _reserve, _context, { minimumContextTokens }
    ) => {
      const capacity = args.some((arg) => arg.includes('Ornith-1.5-9B')) ? 131_072 : 65_536

      if (capacity < minimumContextTokens) {
        throw new LlamaCPPCapacityError('No available device memory')
      }

      return { ...await fit(), contextTokens: capacity }
    })

    const plans = await planLocalLLMs()

    expect(plans.length).toBeGreaterThan(0)
    expect(plans.every((plan) => plan.name === 'Ornith-1.5-9B')).toBe(true)
  })

  it('reuses inspected weights for a shorter window only after exhausting every precision', async () => {
    const fit = fixture.fit.getMockImplementation()!
    const attempted = new Set<string>()
    const count = LOCAL_LLM_MODELS.reduce((sum, model) => sum + model.precisions.length, 0)

    fixture.fit.mockImplementation(async (
      _binary, args: string[], _reserve, _context, { minimumContextTokens }
    ) => {
      if (minimumContextTokens > 65_536) {
        attempted.add(args[args.indexOf('--model') + 1]!)
        throw new LlamaCPPCapacityError('Insufficient shared memory')
      }

      expect(attempted.size).toBe(count)
      return { ...await fit(), contextTokens: 65_536 }
    })

    const selected = await selectLocalLLM()

    expect(selected.contextPlan.contextTokens).toBe(65_536)
    expect(fixture.read).toHaveBeenCalledTimes(count)
    expect(await fs.readdir(path.join(fixture.root, 'tmp'))).toEqual([])
  })

  it('skips models with insufficient native context without treating their metadata as broken', async () => {
    fixture.read.mockImplementation(async (file: string) => ({
      metadata: { general: { architecture: 'fixture' }, fixture: {
        context_length: file.includes('Ornith-1.5-9B') ? 262_144 : 65_536
      } },
      infoEndOffset: 4
    }))

    expect((await selectLocalLLM()).name).toBe('Ornith-1.5-9B')
    expect(await fs.readdir(path.join(fixture.root, 'tmp'))).toEqual([])
  })

  it('uses the installed runtime’s free GPU memory separately from host memory', async () => {
    fixture.budget.unifiedMemory = false
    fixture.budget.hostBudgetMiB = 1
    fixture.devices.mockResolvedValue([{ id: 'CUDA0', freeMiB: 8_192 }])
    const getMetadata = fixture.get.getMockImplementation()!
    fixture.get.mockImplementation(async (url: string, options?: { responseType?: string }) => {
      const result = await getMetadata(url, options)
      if (options?.responseType === 'arraybuffer') {
        return result
      }
      for (const file of result.data.siblings) {
        if (file.size > 0) {
          file.size = 2 * 1_024 * 1_024
        }
      }
      return result
    })
    await expect(selectLocalLLM()).resolves.toHaveProperty('precision')
    const args = fixture.run.mock.calls[0]![1] as string[]
    expect(args[args.indexOf('--memory') + 1]).toBe('8G')
  })

  it('does not silently downgrade after an incomplete metadata inspection', async () => {
    fixture.read.mockRejectedValueOnce(new Error('Metadata request timed out'))
    await expect(selectLocalLLM()).rejects.toThrow('could not finish assessing')
    expect(await fs.readdir(path.join(fixture.root, 'tmp'))).toEqual([])
  })

  it('stops probing candidates when the managed GPU backend is unavailable and cleans up', async () => {
    fixture.fit.mockRejectedValue(new LlamaCPPBackendError('GPU backend unavailable'))

    await expect(selectLocalLLM()).rejects.toThrow('GPU backend unavailable')
    expect(fixture.fit).toHaveBeenCalledTimes(1)
    expect(await fs.readdir(path.join(fixture.root, 'tmp'))).toEqual([])
  })

  it('prefers useful context over a marginal increase in weight precision', () => {
    const base = {
      maximumContextTokens: 262_144, quality: 90, estimatedTPS: 25, sizeBytes: 1_024,
      contextPlan: { contextTokens: 262_144, headroomRatio: 0.3,
        executionMode: LlamaCPPExecutionMode.GPU }
    }
    const ranked = rankLocalLLMPlans([
      { ...base, precision: 'Q6_K', quality: 89 },
      { ...base, precision: 'Q8_0', contextPlan: { ...base.contextPlan, contextTokens: 131_072 } }
    ])
    expect(ranked[0].precision).toBe('Q6_K')
  })

  it('selects both Qwen4 shards when Muse cannot keep its drafter on the GPU', async () => {
    const fit = fixture.fit.getMockImplementation()!
    fixture.fit.mockImplementation(async () => ({ ...await fit(), draftOnGPU: false }))

    const selected = await selectLocalLLM()

    expect(fixture.get.mock.calls.some(([url]) =>
      url.includes(`/${selected.repository}/revision/${selected.revision}?`))).toBe(true)
    expect(selected).toMatchObject({
      fileName: 'Qwen4-35B-A3B-UD-Q8_K_XL-00001-of-00002.gguf',
      shards: [{
        fileName: 'Qwen4-35B-A3B-UD-Q8_K_XL-00002-of-00002.gguf',
        downloadURL: expect.stringContaining('/UD-Q8_K_XL/Qwen4-35B-A3B-UD-Q8_K_XL-00002-of-00002.gguf')
      }],
      projector: { fileName: 'mmproj-BF16.gguf' }
    })
    expect(fixture.run.mock.calls.some(([, args]) =>
      args.includes(selected.modelId) && args.includes('Q8_0'))).toBe(true)
  })

  it('uses prompt processing to distinguish models with similar generation speeds', async () => {
    const run = fixture.run.getMockImplementation()!
    fixture.run.mockImplementation(async (binary: string, args: string[]) => {
      if (args.includes('info')) {
        const name = args[args.indexOf('info') + 1]!
        const prefill = name.startsWith('Qwen/') ? 1_000 : 300

        return JSON.stringify({ models: [{ name, prefill_tps: prefill }] })
      }

      return run(binary, args)
    })

    expect(await selectLocalLLM()).toMatchObject({
      name: 'Qwen4-35B-A3B', estimatedPrefillTPS: 1_000
    })
  })

  it('uses calibrated Metal throughput when the device has no prefill estimate', async () => {
    const run = fixture.run.getMockImplementation()!
    fixture.run.mockImplementation(async (binary: string, args: string[]) => {
      if (args.includes('info')) {
        const name = args[args.indexOf('info') + 1]
        return JSON.stringify({
          system: { backend: 'Metal' },
          models: [{ name, prefill_tps: null, estimate_basis: { gpu_bandwidth_gbps: 307 } }]
        })
      }

      return run(binary, args)
    })

    const plans = await planLocalLLMs()
    const qwen = plans.find(({ name }) => name === 'Qwen4-35B-A3B')
    const muse = plans.find(({ name }) => name === 'Muse-Glimmer-1.5-30B')

    expect(qwen.estimatedPrefillTPS).toBeGreaterThan(muse.estimatedPrefillTPS)
    expect(plans[0].name).toBe(qwen.name)
  })

  it('fits the preferred Glimmer build at long context with its matching companions', async () => {
    const selected = await selectLocalLLM()

    expect(selected).toMatchObject({
      precision: 'UD-Q4_K_XL',
      fileName: 'Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf',
      projector: {
        fileName: 'mmproj-Muse-Glimmer-1.5-30B-Q4_K_M.gguf',
        revision: 'pinned-revision',
        sizeBytes: 2_048
      },
      draft: {
        fileName: 'dflash-Muse-Glimmer-1.5-30B-Q4_K_M.gguf',
        revision: 'pinned-revision',
        sizeBytes: 3_072
      },
      contextPlan: { contextTokens: 262_144 }
    })
    expect(fixture.fit.mock.calls.at(-1)?.[4]).toMatchObject({
      projectorSizeBytes: 2_048, draftSizeBytes: 3_072
    })
    expect(fixture.run.mock.calls.some(([, args]) =>
      args.includes('plan') && args.includes(selected.modelId) &&
      args.includes('262144') && args.includes('Q4_K_M'))).toBe(true)
  })

  it('accounts for sliding-window layers when ranking a full-context plan', async () => {
    const read = fixture.read.getMockImplementation()!
    fixture.read.mockImplementation(async (file: string) => {
      const info = await read(file)
      if (file.includes('Muse-Glimmer-1.5-30B')) {
        info.metadata.fixture.attention = {
          sliding_window: 2_048,
          sliding_window_pattern: [true, true, true, false]
        }
      }
      return info
    })

    const selected = await selectLocalLLM()

    expect(selected.contextPlan.contextTokens).toBe(262_144)
    expect(fixture.run.mock.calls.some(([, args]) =>
      args.includes(selected.modelId) && args.includes('67072'))).toBe(true)
  })

  it('skips precisions outside the supported ladder even when the repository offers them', async () => {
    const unsupported = [
      'Ornith-1.5-9B-Q3_K_M.gguf', 'Muse-Glimmer-1.5-30B-UD-IQ2_M.gguf',
      'UD-IQ3_XXS/Qwen4-35B-A3B-UD-IQ3_XXS-00001-of-00002.gguf',
      'UD-IQ3_XXS/Qwen4-35B-A3B-UD-IQ3_XXS-00002-of-00002.gguf'
    ]
    const get = fixture.get.getMockImplementation()!
    fixture.get.mockImplementation(async (url: string, options?: { responseType?: string }) => {
      const result = await get(url, options)
      if (options?.responseType !== 'arraybuffer') {
        result.data.siblings.push(...unsupported.map((rfilename) => ({
          rfilename, size: 512, lfs: { sha256: 'b'.repeat(64) }
        })))
      }
      return result
    })
    await selectLocalLLM()
    expect(fixture.get.mock.calls.some(([url]) =>
      unsupported.some((file) => url.endsWith(file)))).toBe(false)
  })

  it('estimates the native execution path at its fitted context with the same hardware budget', async () => {
    fixture.budget.unifiedMemory = false
    fixture.fit.mockResolvedValue({
      contextTokens: 262_144, headroomRatio: 0.3,
      executionMode: LlamaCPPExecutionMode.CPUOffload
    })

    const selected = await selectLocalLLM()
    const args = fixture.run.mock.calls.find(([, args]) => args.includes('plan'))![1] as string[]
    expect(args[args.indexOf('--context') + 1]).toBe('262144')
    expect(args[args.indexOf('--memory') + 1]).toBe('12G')
    expect(args[args.indexOf('--ram') + 1]).toBe(`${12_000 / 1_024}G`)
    expect(selected.estimatedTPS).toBe(3)
  })

  it('allows useful partial offload to compete on quality with full GPU execution', () => {
    const base = {
      maximumContextTokens: 262_144, estimatedTPS: 50, sizeBytes: 1_024,
      contextPlan: { contextTokens: 262_144, headroomRatio: 0.3 }
    }
    const ranked = rankLocalLLMPlans([
      { ...base, name: 'offloaded', quality: 100, estimatedTPS: 16,
        contextPlan: { ...base.contextPlan, executionMode: LlamaCPPExecutionMode.CPUOffload } },
      { ...base, name: 'accelerated', quality: 70,
        contextPlan: { ...base.contextPlan, executionMode: LlamaCPPExecutionMode.GPU } }
    ])

    expect(ranked[0].name).toBe('offloaded')
  })

  it('estimates dense and expert offload using the weights each device serves', async () => {
    fixture.budget.unifiedMemory = false
    fixture.fit.mockResolvedValue({
      contextTokens: 131_072, headroomRatio: 0.3,
      executionMode: LlamaCPPExecutionMode.CPUOffload, cpuOffloadedModelRatio: 0.5, uncachedOffloadRatio: 0.25
    })

    const plans = await planLocalLLMs()
    const dense = plans.find(({ name }) => name === 'Ornith-1.5-9B')
    const sparse = plans.find(({ name }) => name === 'Qwen4-35B-A3B')
    expect(dense?.estimatedTPS).toBeCloseTo(1 / (0.5 / 25 + 0.5 / 1))
    expect(dense?.contextPlan.contextTokens).toBe(131_072)
    expect(sparse?.estimatedTPS).toBeCloseTo(1 / (0.75 / 25 + 0.25 / 3))
  })

  it('uses conservative CPU throughput for unified-memory offload instead of hypothetical GPU speed', async () => {
    fixture.fit.mockResolvedValue({
      contextTokens: 262_144, headroomRatio: 0.3,
      executionMode: LlamaCPPExecutionMode.CPUOffload
    })
    const run = fixture.run.getMockImplementation()!
    fixture.run.mockImplementation(async (binary: string, args: string[]) => {
      const result = JSON.parse(await run(binary, args))
      if (result.run_paths) {
        result.run_paths.find((entry: { path: string }) => entry.path === 'cpu_offload').feasible = false
      }
      return JSON.stringify(result)
    })

    expect((await selectLocalLLM()).estimatedTPS).toBe(1)
  })

  it('rewards interactive generation when prompt processing is comparable', () => {
    const base = {
      maximumContextTokens: 262_144, sizeBytes: 1_024,
      contextPlan: { contextTokens: 262_144, headroomRatio: 0.3,
        executionMode: LlamaCPPExecutionMode.GPU }
    }
    const ranked = rankLocalLLMPlans([
      { ...base, name: 'slower', quality: 95, estimatedTPS: 5 },
      { ...base, name: 'interactive', quality: 85, estimatedTPS: 50 }
    ])

    expect(ranked[0].name).toBe('interactive')
  })

  it('prefers a more capable interactive model with ample context over a faster smaller model', () => {
    const base = {
      maximumContextTokens: 262_144, sizeBytes: 1_024,
      contextPlan: { contextTokens: 262_144, headroomRatio: 0.3,
        executionMode: LlamaCPPExecutionMode.GPU }
    }
    const ranked = rankLocalLLMPlans([
      { ...base, name: 'smaller', quality: 79, estimatedTPS: 107 },
      { ...base, name: 'larger', quality: 99, estimatedTPS: 32,
        contextPlan: { ...base.contextPlan, contextTokens: 131_072, headroomRatio: 0.05 } }
    ])

    expect(ranked[0].name).toBe('larger')
  })

  it('values absolute usable context rather than the fraction of a models native maximum', () => {
    const base = {
      quality: 90, estimatedTPS: 30, sizeBytes: 1_024,
      contextPlan: { contextTokens: 131_072, headroomRatio: 0.3,
        executionMode: LlamaCPPExecutionMode.GPU }
    }
    const ranked = rankLocalLLMPlans([
      { ...base, name: 'short context', maximumContextTokens: 131_072 },
      { ...base, name: 'long context', maximumContextTokens: 524_288,
        contextPlan: { ...base.contextPlan, contextTokens: 262_144 } }
    ])

    expect(ranked[0].name).toBe('long context')
  })

  it('limits prompt processing to 15 points and generation to 10', () => {
    const base = {
      maximumContextTokens: 262_144, sizeBytes: 1_024,
      contextPlan: { contextTokens: 262_144, headroomRatio: 0.3,
        executionMode: LlamaCPPExecutionMode.GPU }
    }
    const ranked = rankLocalLLMPlans([
      { ...base, name: 'slower', quality: 100, estimatedTPS: 0.001 },
      { ...base, name: 'fast generation', quality: 50, estimatedTPS: 500 },
      { ...base, name: 'fast both', quality: 50, estimatedTPS: 500, estimatedPrefillTPS: 10_000 }
    ])

    expect(ranked.map(({ name }) => name)).toEqual(['slower', 'fast both', 'fast generation'])
    // The 50-point quality gap contributes 27.5 points before speed.
    expect(ranked[0].score - ranked[1].score).toBeCloseTo(2.5)
    expect(ranked[1].score - ranked[2].score).toBeCloseTo(15)
  })

  it('uses the owners KV precision and fixed context for native fitting and throughput estimates', async () => {
    fixture.settings = { kv_cache_type: 'q4_0', context_size: 65_536 }
    fixture.fit.mockResolvedValue({
      contextTokens: 65_536, headroomRatio: 0.3,
      executionMode: LlamaCPPExecutionMode.GPU
    })

    await selectLocalLLM()
    const fitArgs = fixture.fit.mock.calls[0]!
    expect(fitArgs[1]).toEqual(expect.arrayContaining([
      '--cache-type-k', 'q4_0', '--cache-type-v', 'q4_0'
    ]))
    expect(fitArgs[3]).toBe(65_536)
    const args = fixture.run.mock.calls.find(([, args]) => args.includes('plan'))![1] as string[]
    expect(args[args.indexOf('--kv-quant') + 1]).toBe('q4_0')
    expect(args[args.indexOf('--context') + 1]).toBe('65536')
  })
})
