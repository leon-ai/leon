import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  context: '', disabled: [] as string[],
  bindings: {} as Record<string, string>,
  snapshot: null as { files: Record<string, string> } | null,
  generate: vi.fn(() => '> Local app inventory')
}))
vi.mock('@/core', () => ({
  TOOLKIT_REGISTRY: {}
}))
vi.mock('@/config', () => ({ CONFIG_MANAGER: { getConfig: vi.fn(() => ({
  context: { disabled_files: state.disabled }, satellite: { tools: state.bindings }
})) } }))
vi.mock('@/core/profile-runtime/profile-paths', () => ({
  getProfilePaths: vi.fn(() => ({
    name: 'owner-a', context: state.context,
    tools: path.join(state.context, 'profile-tools')
  }))
}))
vi.mock('@/constants', () => ({
  CODEBASE_CONTEXT_PATH: '', CODEBASE_PATH: '', NODE_RUNTIME_BIN_PATH: '', OXC_NODE_REGISTER: '',
  BIN_PATH: '/managed', LEON_VERSION: 'fixture', NODEJS_BRIDGE_VERSION: 'fixture',
  PYTHON_BRIDGE_VERSION: 'fixture', PYTHON_TCP_SERVER_VERSION: 'fixture',
  get TOOLS_PATH(): string {
    return path.join(state.context, 'tools')
  },
  get LEON_TOOLKITS_PATH(): string {
    return path.join(state.context, 'toolkits')
  }
}))
vi.mock('@/core/config-states/config-state', () => ({ CONFIG_STATE: {
  getRoutingModeState: vi.fn(() => ({ getRoutingMode: vi.fn(() => 'agent') })),
  getModelState: vi.fn(() => ({
    getWorkflowTarget: currentTarget,
    getAgentTarget: currentTarget
  }))
} }))
vi.mock('@/core/context-manager/context-probe-helper', () => ({ ContextProbeHelper: class {} }))
vi.mock('@/helpers/log-helper', () => ({ LogHelper: { title: vi.fn(), success: vi.fn(), error: vi.fn() } }))
vi.mock('@/core/context-manager/context-file-factory', () => ({
  DEFAULT_CONTEXT_REFRESH_TTL_MS: 600_000,
  createContextFiles: vi.fn(() => ['ACTIVITY.md', 'LOCAL_INVENTORY.md'].map((filename) => ({
    filename, ttlMs: 600_000, generate: state.generate
  })))
}))
vi.mock('@/core/satellite/satellite-registry', () => ({
  SATELLITE_REGISTRY: { getContext: vi.fn((owner: string, device: string) =>
    owner === 'owner-a' && device === 'device-a' ? state.snapshot : null) }
}))

import { getActiveConversationSessionModelTarget, runWithConversationSession } from '@/core/session-manager/session-context'
import { resolveConfiguredLLMTarget, type ResolvedLLMTarget } from '@/core/llm-manager/llm-routing'
import { createContextFiles } from '@/core/context-manager/context-file-factory'
import ContextManager from '@/core/context-manager/context-manager'
import { LeonRuntimeContextFile } from '@/core/context-manager/context-files/leon-runtime-context-file'
import { ContextProbeHelper, type CommandProbe } from '@/core/context-manager/context-probe-helper'
import { SystemHelper } from '@/helpers/system-helper'
import { resolveToolBinaryPath } from '@@/bridges/runtime/nodejs/tool-binary'

function currentTarget(): ResolvedLLMTarget {
  return resolveConfiguredLLMTarget(getActiveConversationSessionModelTarget() || 'openai/default', {
    defaultInstalledLLMPath: '', llmDirPath: ''
  })
}

beforeEach(() => {
  state.context = fs.mkdtempSync(path.join(os.tmpdir(), 'leon-discovery-'))
  state.disabled = []
  state.bindings = {}
  state.snapshot = null
})
afterEach(() => fs.rmSync(state.context, { recursive: true, force: true }))

it('replaces old server context for file tools and prompts, then fails closed when the device goes away', () => {
  state.bindings = { 'computer_use.cua': 'device-a' }
  fs.writeFileSync(path.join(state.context, 'ACTIVITY.md'), '> WRONG SERVER APPS')
  const manager = new ContextManager()
  Object.assign(manager, { _isLoaded: true })
  expect(manager.getContextFileContent('ACTIVITY.md')).toContain('unavailable')
  expect(state.generate).not.toHaveBeenCalled()
  state.snapshot = { files: { 'ACTIVITY.md': '> Owner terminal apps' } }
  expect(manager.getContextFileContent('ACTIVITY.md')).toContain('Owner terminal apps')
  expect(fs.readFileSync(path.join(state.context, 'ACTIVITY.md'), 'utf8')).not.toContain('WRONG SERVER')
  expect(manager.getManifest()).toContain('Paired device')
  state.snapshot = null
  manager.synchronizeDeviceContext()
  expect(fs.readFileSync(path.join(state.context, 'ACTIVITY.md'), 'utf8')).toContain('unavailable')
  expect(manager.getManifest()).not.toContain('Owner terminal apps')
  expect(manager.getManifest()).toContain('unavailable')
})

it('does not substitute another device, merge ambiguous bindings, or ignore disabled context', () => {
  state.snapshot = { files: { 'ACTIVITY.md': '> Owner terminal apps' } }
  state.bindings = { 'computer_use.cua': 'device-b' }
  const manager = new ContextManager()
  Object.assign(manager, { _isLoaded: true })
  expect(manager.getContextFileContent('ACTIVITY.md')).toContain('unavailable')
  state.bindings = { 'computer_use.cua': 'device-a', 'browser_use.browser-use': 'device-b' }
  expect(manager.getContextFileContent('ACTIVITY.md')).toContain('unavailable')
  state.disabled = ['*']
  const disabled = new ContextManager()
  Object.assign(disabled, { _isLoaded: true })
  expect(disabled.getContextFileContent('ACTIVITY.md')).toBeNull()
})

it('limits app hints to installed apps seen running on the current device in presence order', () => {
  const inventory = [
    '## Apps Seen Running in Periodic Snapshots',
    '- 1. obsidian | estimated process presence 5h',
    '- 2. helper | estimated process presence 3h',
    '- 3. Krita | estimated process presence 1h',
    '- 4. /private/project',
    '## Installed Apps Snapshot',
    '- 1. Krita',
    '- 2. Obsidian',
    '- 3. Never opened',
    '- 4. /private/project',
    '## Peripherals and I/O',
    '- 1. helper'
  ].join('\n')
  const manager = new ContextManager()
  Object.assign(manager, { _isLoaded: true })
  fs.writeFileSync(path.join(state.context, 'LOCAL_INVENTORY.md'), inventory)
  expect(manager.getObservedApplications()).toEqual(['Obsidian', 'Krita'])
  state.disabled = ['LOCAL_INVENTORY.md']
  const disabled = new ContextManager()
  Object.assign(disabled, { _isLoaded: true })
  expect(disabled.getObservedApplications()).toEqual([])
  state.bindings = { 'computer_use.cua': 'device-a' }
  expect(manager.getObservedApplications()).toEqual([])
})

it('keeps local generation when no device binding exists and omits disabled device snapshot files', async () => {
  const manager = new ContextManager()
  Object.assign(manager, { _isLoaded: true })
  expect(manager.getContextFileContent('LOCAL_INVENTORY.md', 'cached')).toBeNull()
  expect(state.generate).not.toHaveBeenCalled()
  expect(manager.getContextFileContent('LOCAL_INVENTORY.md')).toContain('Local app inventory')
  expect(manager.getContextFileContent('LOCAL_INVENTORY.md', 'cached')).toContain('Local app inventory')
  expect(state.generate).toHaveBeenCalledOnce()
  // A fresh local file can be exported without starting another probe worker.
  expect(await manager.getDeviceDiscoverySnapshot(['LOCAL_INVENTORY.md'])).toEqual({
    files: { 'LOCAL_INVENTORY.md': '> Local app inventory\n' }
  })
  state.disabled = ['*']
  expect(await new ContextManager().getDeviceDiscoverySnapshot(['LOCAL_INVENTORY.md'])).toEqual({ files: {} })
})

it('keeps cached host inventory while each turn sees its own model in prompts and context reads', async () => {
  const filename = 'LEON_RUNTIME.md'
  const snapshot = [
    '> LLM openai/default; managed node /bin/node',
    '- Active LLM provider: openai',
    '## Managed Binaries',
    '- git: available'
  ].join('\n')
  const file = path.join(state.context, filename)

  fs.writeFileSync(file, snapshot)
  fs.writeFileSync(path.join(state.context, 'ACTIVITY.md'), '> Shared activity')
  vi.mocked(createContextFiles).mockImplementationOnce((probe, ttl, runtime) => [
    new LeonRuntimeContextFile(probe, runtime, ttl),
    { filename: 'ACTIVITY.md', ttlMs: ttl, generate: state.generate }
  ])
  const manager = new ContextManager()
  Object.assign(manager, { _isLoaded: true })

  expect(manager.getManifest()).toContain('openai/default')
  await Promise.all(['deepseek/flash', 'anthropic/sonnet'].map(async (modelTarget, index) => {
    await runWithConversationSession({ sessionId: String(index), modelTarget }, async () => {
      await Promise.resolve()
      const manifest = manager.getManifest()
      const content = manager.getContextFileContent(filename)

      expect(manifest).toContain(modelTarget)
      expect(manifest).not.toContain('openai/default')
      expect(manifest).toContain('Shared activity')
      expect(manifest).toContain('managed node /bin/node')
      expect(content).toContain(modelTarget)
      expect(content).toContain(`Active LLM provider: ${modelTarget.split('/')[0]}`)
      expect(content).not.toContain('openai/default')
      expect(content).toContain('git: available')
      expect(manager.getSessionContextFiles()[filename]).toEqual(content)
    })
  }))

  expect(manager.getManifest()).toContain('openai/default')
  expect(fs.readFileSync(file, 'utf8')).toBe(snapshot)
})

it('grounds runtime context in the server process and exact host tool installations', () => {
  const toolkitPath = path.join(state.context, 'tools', 'documents')
  const manifestPath = path.join(toolkitPath, 'search', 'tool.json')
  const platform = SystemHelper.getBinariesFolderName()
  const manifest = {
    binaries: { [platform]: 'https://user:secret@example.com/search-2.0.tar.gz?token=private' }
  }
  const executable = resolveToolBinaryPath(
    path.join(state.context, 'toolkits'), 'documents', manifest.binaries[platform]!
  )

  fs.mkdirSync(path.dirname(manifestPath), { recursive: true })
  fs.mkdirSync(path.dirname(executable), { recursive: true })
  fs.writeFileSync(manifestPath, JSON.stringify(manifest))
  fs.writeFileSync(executable, '')

  const probe = Object.assign(new ContextProbeHelper(), {
    probeCommandVersion: vi.fn(() => ({ available: true, version: 'installed 1.0' })),
    formatCommandProbe: (result: CommandProbe) => result.version
  })
  const definition = new LeonRuntimeContextFile(probe, {
    nodeVersion: 'live 0.9', executable: '/running/node', pid: 123
  }, 600_000)
  const content = definition.generate()

  expect(content).toContain('Running server Node.js version: live 0.9')
  expect(content).toContain('Running server executable: /running/node')
  expect(content).toContain('Running server PID: 123')
  expect(content).toContain(`documents.search: installed; ${executable}`)
  expect(content).not.toContain('secret')
  expect(content).not.toContain('token=private')

  fs.unlinkSync(executable)

  expect(definition.generate()).toContain('documents.search: not installed;')
  expect(probe.probeCommandVersion).not.toHaveBeenCalledWith(executable, ['--version'])

  const profileManifest = path.join(state.context, 'profile-tools', 'documents', 'search', 'tool.json')
  fs.mkdirSync(path.dirname(profileManifest), { recursive: true })
  fs.writeFileSync(profileManifest, JSON.stringify({ binaries: {} }))

  expect(definition.generate()).not.toContain('documents.search:')
})
