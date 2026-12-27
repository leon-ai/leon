import fs from 'node:fs/promises'
import path from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { createHash } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import setupLocalLLM, { downloadLocalLLM } from '@@/scripts/setup/setup-local-llm'
import { localModelSizeBytes } from '@@/scripts/setup/local-llm-selection'
import {
  getInstalledLocalLLMDraft, getInstalledLocalLLMProjector, getLocalLLMModelIdentifier,
  listInstalledLLMFiles, listInstalledLLMModels
} from '@/core/llm-manager/llm-routing'

const fixture = await vi.hoisted(async () => {
  const fs = await import('node:fs/promises')
  const path = await import('node:path')
  const os = await import('node:os')
  return {
    root: await fs.mkdtemp(path.join(os.tmpdir(), 'leon-model-install-')),
    config: { default: 'llamacpp', workflow: '', agent: '' },
    setValue: vi.fn(), select: vi.fn(), findProjector: vi.fn()
  }
})
vi.mock('@/constants', () => ({
  CODEBASE_PATH: process.cwd(),
  LLM_DIR_PATH: fixture.root,
  LLM_MANIFEST_PATH: path.join(fixture.root, 'manifest.json'),
  LLAMACPP_RELEASE_VERSION: 'fixture-runtime',
  LLAMACPP_DEFAULT_KV_CACHE_TYPE: 'q8_0'
}))
vi.mock('@/core/llm-manager/llm-providers/llamacpp/llamacpp-context', async (load) => ({
  ...await load<typeof import('@/core/llm-manager/llm-providers/llamacpp/llamacpp-context')>(),
  readLlamaCPPInstallation: (): null => null
}))
vi.mock('@/config', () => ({ CONFIG_MANAGER: {
  getConfig: (): object => ({ llm: fixture.config }), setValue: fixture.setValue
} }))
vi.mock('@@/scripts/setup/local-llm-selection', async (load) => ({
  ...await load<typeof import('@@/scripts/setup/local-llm-selection')>(),
  selectLocalLLM: fixture.select, findLocalLLMProjector: fixture.findProjector
}))
vi.mock('@/helpers/log-helper', () => ({
  LogHelper: { title: vi.fn(), info: vi.fn(), warning: vi.fn(), error: vi.fn(), success: vi.fn() }
}))

const weights = Buffer.from('verified model fixture')
let corrupt = false
const server = createServer((_request, response) => {
  const body = corrupt ? Buffer.alloc(weights.length) : weights
  response.setHeader('Content-Length', body.length)
  response.end(body)
})
let endpoint: string

beforeAll(async () => {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Missing fixture server address')
  }
  endpoint = `http://127.0.0.1:${address.port}/weights.gguf`
})
afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error)
      } else {
        resolve()
      }
    })
  })
  await fs.rm(fixture.root, { recursive: true, force: true })
})

function selected(fileName: string): Record<string, unknown> {
  return {
    fileName, name: 'Fixture', precision: 'BF16',
    sizeBytes: weights.length, downloadURL: endpoint,
    checksum: createHash('sha256').update(weights).digest('hex'),
    repository: 'publisher/fixture', revision: 'pinned-revision',
    estimatedTPS: 25, score: 90, kvCacheType: 'q4_0',
    contextPlan: { arguments: [], contextTokens: 65_536, estimatedMiB: 8_000,
      hostTotalMiB: 24_576, hostAvailableMiB: 16_384, hostBudgetMiB: 12_000,
      hostEstimatedMiB: 8_000, devices: [], executionMode: 'cpu_only', gpuLayers: 0 }
  }
}

describe('managed model downloads', () => {
  it('adds vision to a pinned model without changing its weights or exposing the projector as a model', async () => {
    const model = 'Ornith-1.5-9B-Q6_K.gguf'
    const repository = 'ornith-ai/Ornith-1.5-9B-GGUF'
    const modelPath = path.join(fixture.root, model)
    const projector = selected('mmproj-Ornith-1.5-9B-BF16.gguf')
    corrupt = false
    fixture.config = { default: `llamacpp/${model}`, agent: '', workflow: '' }
    fixture.select.mockClear()
    fixture.setValue.mockClear()
    fixture.findProjector.mockResolvedValueOnce(projector)
    await fs.writeFile(modelPath, 'already installed weights')
    await fs.writeFile(`${modelPath}.manifest.json`, JSON.stringify({
      defaultInstalledLLMPath: modelPath, repository, revision: 'weight-revision'
    }))

    await setupLocalLLM({ canInstallLocalAI: true, hasGPU: true }, { isInstalled: true })

    const installed = getInstalledLocalLLMProjector(modelPath)
    expect(installed).toBeDefined()
    expect(await fs.readFile(installed!.path)).toEqual(weights)
    expect(await fs.readFile(modelPath, 'utf8')).toBe('already installed weights')
    expect(await listInstalledLLMModels(fixture.root)).toEqual([model])
    expect(fixture.select).not.toHaveBeenCalled()
    expect(fixture.setValue).not.toHaveBeenCalled()
  })

  it('keeps a pinned text-only model without looking up its vision projector', async () => {
    const model = 'Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf'
    const modelPath = path.join(fixture.root, model)
    fixture.config = Object.assign({ default: `llamacpp/${model}`, agent: '', workflow: '' }, {
      providers: { llamacpp: { vision_enabled: false } }
    })
    fixture.select.mockClear()
    fixture.findProjector.mockClear()
    await fs.writeFile(modelPath, 'already installed weights')

    await setupLocalLLM({ canInstallLocalAI: true, hasGPU: true }, { isInstalled: true })

    expect(fixture.findProjector).not.toHaveBeenCalled()
    expect(fixture.select).not.toHaveBeenCalled()
    expect(await fs.readFile(modelPath, 'utf8')).toBe('already installed weights')
  })

  it('publishes verified weights without changing another profile’s shared default', async () => {
    const previousPath = path.join(fixture.root, 'previous.gguf')
    const manifestPath = path.join(fixture.root, 'manifest.json')
    const previousManifest = JSON.stringify({ defaultInstalledLLMPath: previousPath })
    await fs.writeFile(previousPath, 'previous working model')
    await fs.writeFile(manifestPath, previousManifest)
    corrupt = false

    const installed = await downloadLocalLLM(selected('selected.gguf'))
    expect(await fs.readFile(installed)).toEqual(weights)
    expect(await fs.readFile(previousPath, 'utf8')).toBe('previous working model')
    expect(await fs.readFile(manifestPath, 'utf8')).toBe(previousManifest)
    const metadata = JSON.parse(await fs.readFile(`${installed}.manifest.json`, 'utf8'))
    expect(metadata.revision).toBe('pinned-revision')
    expect(metadata.contextWindowTokens).toBe(65_536)
    expect(metadata.kvCacheType).toBe('q4_0')
  })

  it('publishes only the entry point of a complete split GGUF model', async () => {
    const stem = 'Qwen4-35B-A3B-UD-IQ4_XS'
    const primary = `${stem}-00001-of-00002.gguf`
    const engram = `${stem}-00002-of-00002.gguf`
    corrupt = false

    const transfers = new Map<string, string>()
    const installed = await downloadLocalLLM({
      ...selected(primary),
      name: 'Qwen4-35B-A3B',
      repository: 'unsloth/Qwen4-35B-A3B-GGUF',
      precision: 'UD-IQ4_XS',
      shards: [selected(engram)],
      projector: selected('mmproj-BF16.gguf')
    }, {
      onProgress({ kind, fileName, downloadedBytes }: { kind: string, fileName: string, downloadedBytes: number }) {
        if (downloadedBytes === weights.length) {
          transfers.set(fileName, kind)
        }
      }
    })
    expect([...transfers]).toEqual([[primary, 'weights'], [engram, 'weights'], ['mmproj-BF16.gguf', 'vision']])
    const relative = path.relative(fixture.root, installed)
    const engramPath = path.join(path.dirname(installed), engram)

    expect(path.basename(installed)).toBe(primary)
    expect(await fs.readFile(engramPath)).toEqual(weights)
    expect(getInstalledLocalLLMProjector(installed)).toBeDefined()
    expect(await listInstalledLLMFiles(fixture.root)).toContainEqual({
      model: relative, sizeBytes: 2 * weights.length
    })
    expect((await listInstalledLLMModels(fixture.root)).some((name) => name.endsWith(engram))).toBe(false)

    await fs.unlink(engramPath)
    expect(await listInstalledLLMModels(fixture.root)).not.toContain(relative)
  })

  it('leaves a cancelled split download unselectable and reuses its verified shard on retry', async () => {
    const primary = 'cancelled-00001-of-00002.gguf'
    const second = 'cancelled-00002-of-00002.gguf'
    const plan = { ...selected(primary), shards: [selected(second)] }
    const controller = new AbortController()
    corrupt = false
    await expect(downloadLocalLLM(plan, {
      signal: controller.signal,
      onProgress({ fileName }: { fileName: string }) {
        if (fileName === second) {
          controller.abort()
        }
      }
    })).rejects.toThrow()
    expect((await listInstalledLLMModels(fixture.root)).some((name) => name.endsWith(primary))).toBe(false)

    const transferred = new Set<string>()
    const installed = await downloadLocalLLM(plan, {
      onProgress: ({ fileName }: { fileName: string }) => transferred.add(fileName)
    })
    expect([...transferred]).toEqual([second])
    expect(await listInstalledLLMModels(fixture.root)).toContain(getLocalLLMModelIdentifier(installed, fixture.root))
  })

  it('installs the matching Glimmer drafter without exposing it as a language model', async () => {
    const model = 'Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf'
    const draft = 'dflash-Muse-Glimmer-1.5-30B-Q4_K_M.gguf'
    corrupt = false

    const plan = {
      ...selected(model),
      repository: 'unsloth/Muse-Glimmer-1.5-30B-GGUF',
      draft: selected(draft)
    }
    const transfers = new Map<string, string>()
    const modelPath = await downloadLocalLLM(plan, {
      onProgress: ({ fileName, kind }: { fileName: string, kind: string }) => transfers.set(fileName, kind)
    })

    expect(localModelSizeBytes(plan)).toBe(weights.length * 2)
    expect([...transfers]).toEqual([[model, 'weights'], [draft, 'draft']])

    const installed = getInstalledLocalLLMDraft(modelPath)
    expect(installed).toBeDefined()
    expect(await fs.readFile(installed!.path)).toEqual(weights)
    const models = await listInstalledLLMModels(fixture.root)
    expect(models).toContain(model)
    expect(models).not.toContain(draft)
  })

  it('retains working weights when a replacement fails checksum verification', async () => {
    const targetPath = path.join(fixture.root, 'replacement.gguf')
    await fs.writeFile(targetPath, 'working weights')
    corrupt = true

    await expect(downloadLocalLLM(selected('replacement.gguf'))).rejects.toThrow('checksum')
    expect(await fs.readFile(targetPath, 'utf8')).toBe('working weights')
    expect((await fs.readdir(fixture.root)).some((name) => name.endsWith('.download'))).toBe(false)
  })

  it('keeps an existing build when the source republishes the same filename', async () => {
    const previousPath = path.join(fixture.root, 'republished.gguf')
    await fs.writeFile(previousPath, 'previous working build')
    corrupt = false

    const installed = await downloadLocalLLM(selected('republished.gguf'))
    expect(installed).not.toBe(previousPath)
    expect(await fs.readFile(previousPath, 'utf8')).toBe('previous working build')
    expect(await fs.readFile(installed)).toEqual(weights)
  })

  it('pins new local choices to the profile while preserving remote overrides', async () => {
    fixture.config = { default: 'llamacpp', workflow: 'llamacpp', agent: 'openai/owner-model' }
    fixture.select.mockResolvedValue(selected('selected.gguf'))
    fixture.setValue.mockClear()
    corrupt = false

    await setupLocalLLM({ canInstallLocalAI: true, hasGPU: true })
    expect(fixture.select).toHaveBeenCalled()
    expect(fixture.setValue.mock.calls).toEqual([
      [['llm', 'default'], 'llamacpp/selected.gguf'],
      [['llm', 'workflow'], 'llamacpp/selected.gguf']
    ])
  })

  it('retains an explicit model without running automatic selection again', async () => {
    fixture.config = { default: 'llamacpp/owner.gguf', workflow: '', agent: '' }
    fixture.select.mockClear()
    fixture.setValue.mockClear()

    await setupLocalLLM({ canInstallLocalAI: true, hasGPU: true })
    expect(fixture.select).not.toHaveBeenCalled()
    expect(fixture.setValue).not.toHaveBeenCalled()
  })

  it('installs optional local weights while keeping the remote AI selected', async () => {
    fixture.config = { default: 'openai/owner-model', workflow: '', agent: '' }
    fixture.select.mockResolvedValue(selected('optional.gguf'))
    corrupt = false

    await setupLocalLLM({ canInstallLocalAI: true, hasGPU: true })

    expect(await fs.readFile(path.join(fixture.root, 'optional.gguf'))).toEqual(weights)
    expect(fixture.config).toEqual({ default: 'openai/owner-model', workflow: '', agent: '' })
    expect(fixture.setValue).not.toHaveBeenCalled()
  })

  it('binds a fresh profile only after the selected model has been verified', async () => {
    fixture.config = { default: '', workflow: '', agent: '' }
    fixture.select.mockResolvedValue(selected('selected.gguf'))
    fixture.setValue.mockClear()
    corrupt = false

    await setupLocalLLM({ canInstallLocalAI: true, hasGPU: true })
    expect(fixture.setValue.mock.calls).toEqual([
      [['llm', 'default'], 'llamacpp/selected.gguf']
    ])
  })

  it('caches an owner-requested reference without advertising an unverified allocation', async () => {
    const manifestPath = path.join(fixture.root, 'manifest.json')
    await fs.rm(manifestPath, { force: true })
    corrupt = false

    const installed = await downloadLocalLLM({ ...selected('reference.gguf'), contextPlan: undefined })
    expect(await fs.stat(manifestPath).catch(() => null)).toBeNull()
    const metadata = JSON.parse(await fs.readFile(`${installed}.manifest.json`, 'utf8'))
    expect(metadata.contextWindowTokens).toBeUndefined()
  })
})
