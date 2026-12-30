import fs from 'node:fs/promises'
import syncFs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

import dotenv from 'dotenv'
import Fastify from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import * as toolBinary from '@@/bridges/runtime/nodejs/tool-binary'
import { ConversationLogger } from '@/conversation-logger'
import { POST_TURN_MAINTENANCE_QUEUE } from '@/core'
import { postFileSystemList } from '@/core/http-server/api/file-system-list/post'
import { onboardingPlugin } from '@/core/http-server/api/onboarding'
import * as modelCheck from '@/core/onboarding/model-check'
import { sessionsPlugin } from '@/core/http-server/api/sessions'
import { CONVERSATION_SESSION_MANAGER, ConversationSessionManager } from '@/core/session-manager'
import { CONVERSATION_REPOSITORY } from '@/core/session-manager/conversation-repository'
import { getWorkspaceGrounding, resolveWorkspaceIndexRoots } from '@/core/session-manager/workspace-context'
import { CODEBASE_PATH } from '@/leon-roots'
import { WEB_SESSION_RUNTIME } from '@/core/session-manager/web-session-runtime'
import { enterProfileContext, getActiveProfileName, runWithProfileContext } from '@/core/profile-runtime/profile-context'
import type { ReactLLMDutyParams } from '@/core/llm-manager/llm-duties/react-llm-duty/agent-types'
import { InferenceAuthMode, InferenceCredentialSource } from '@/core/llm-manager/inference-metadata'
import { CONFIG_STATE } from '@/core/config-states/config-state'
import type { ProfilePaths } from '@/core/profile-runtime/profile-paths'
import { applyConversationEvent } from '../../../apps/web/src/data/conversation-events'
import { toFeedEntry } from '../../../apps/web/src/data/conversation-feed'
import type { ConversationRecord, ConversationEvent } from '../../../apps/web/src/data/conversation'
import { FyiKind } from '@/core/fyi/fyi-contract'
import { auroraParts, AURORA_CHOICE_SPEC, AURORA_GENERATED_SPEC } from '../../fixtures/aurora'
import { PreparationStatus } from '../../../aurora/src/v2/contracts/preparation'
import { ContextStateStore } from '@/core/context-manager/context-state-store'
import { AgentSessionState } from '@/core/llm-manager/llm-duties/react-llm-duty/agent-session-state'
import { createAgentLoopContinuationState, type AgentLoopContinuationState } from '@/core/llm-manager/llm-duties/react-llm-duty/agent-loop-continuation'
import { runWithConversationSession } from '@/core/session-manager/session-context'
import { artifactsPlugin } from '@/core/http-server/api/artifacts'
import type { Artifact } from '@/core/artifacts/artifact-types'
import { readArtifact } from '@/core/artifacts/artifact-store'
import { OWNER_ATTACHMENT_MAX_IMAGE_BYTES, OWNER_ATTACHMENT_MAX_SPREADSHEET_BYTES, OWNER_ATTACHMENT_MAX_FILE_BYTES } from '@/core/owner-attachments/owner-attachment-contract'
import AISDKRemoteLLMProvider from '@/core/llm-manager/llm-providers/ai-sdk-remote-llm-provider'
import { MODEL_ACCOUNT_STORE, connectModelAccount } from '@/core/llm-manager/llm-accounts'
import { LLMDuties, LLMProviders } from '@/core/llm-manager/types'
import { prepareStoredOwnerAttachments } from '@/core/owner-attachments/stored-owner-attachments'
import { prepareOwnerAttachments } from '@/core/owner-attachments/owner-attachments'
import { presentAurora } from '@/core/aurora/answer-presentation'
import { onCompletedOwnerTurn, type CompletedOwnerTurn } from '@/core/turn-lifecycle/observability/timing'
import {
  TURN_CLIENT_ACCENT_HEADER, TURN_CLIENT_COLOR_SCHEME_HEADER, TURN_CLIENT_OS_HEADER,
  TURN_CLIENT_TYPE_HEADER, type TurnAppearance
} from '../../../bridges/runtime/contracts/turn-client'
import { getSelectedDevice } from '@/core/satellite/device-context'
import { CORE_DEVICE_SELECTION, DEVICE_SELECTION_HEADER } from '@@/bridges/runtime/contracts/device-execution'
import { getTurnAppearance } from '@/core/leon-interface/turn-client'

interface FixtureAnswer {
  output: string
  finalIntent: 'answer' | 'clarification'
}

const fixture = vi.hoisted(() => ({
  root: '',
  logger: null as ConversationLogger | null,
  getNativeCapabilities: vi.fn(),
  prompt: vi.fn(),
  temporaryContext: vi.fn(),
  executions: [] as {
    profile: string
    session: string
    query: string
    target: string
    files: ReactLLMDutyParams['files']
    appearance: TurnAppearance
    device: string | undefined
    release: (answer?: FixtureAnswer) => void
  }[]
}))

vi.mock('@/core', () => ({
  TOOLKIT_REGISTRY: {
    getToolIconLogo: (): undefined => undefined,
    resolveToolById: (): null => null
  },
  CONTEXT_MANAGER: { getObservedApplications: (): string[] => ['Obsidian', 'TickTick'] },
  MEMORY_MANAGER: { getTemporaryContext: fixture.temporaryContext },
  LLM_PROVIDER: {
    prompt: fixture.prompt,
    prefillAgentPrompt: vi.fn(),
    retireSessionProviders: vi.fn(),
    runForegroundTurn: <T>(execute: () => Promise<T>): Promise<T> => execute(),
    getAgentNativeModelCapabilities: fixture.getNativeCapabilities
  },
  CONVERSATION_LOGGER: {
    upsert: (...args: Parameters<ConversationLogger['upsert']>): Promise<void> => fixture.logger!.upsert(...args)
  },
  POST_TURN_MAINTENANCE_QUEUE: {
    enqueue: vi.fn(), enqueueBatch: vi.fn(), enqueueIfNeeded: vi.fn(), startConcurrent: vi.fn()
  }
}))
vi.mock('@/core/fyi', () => ({
  generateFyi: vi.fn(async () => ({ kind: FyiKind.Fact, text: 'FYI, a related fact can add a little context.' }))
}))
vi.mock('@/core/profile-runtime/initialize-profile-runtime', () => ({
  ensureActiveProfileRuntime: vi.fn(async () => undefined),
  refreshActiveProfileLLMRuntime: vi.fn(async () => true)
}))
vi.mock('@/constants', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/constants')>()
  const { join } = await import('node:path')

  return {
    ...actual,
    get LLM_DIR_PATH(): string {
      return join(fixture.root, 'models')
    }
  }
})
vi.mock('@/core/profile-runtime/profile-paths', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/core/profile-runtime/profile-paths')>()
  const { getActiveProfileName: readProfile } = await import('@/core/profile-runtime/profile-context')

  return {
    ...actual,
    getProfilePaths: (): ProfilePaths => {
      if (!fixture.root) {
        return actual.getProfilePaths()
      }
      return actual.getProfilePaths(readProfile(), fixture.root)
    }
  }
})
vi.mock('@/core/llm-manager/llm-duties/react-llm-duty', () => ({
  ReActLLMDuty: class {
    public constructor(private readonly params: ReactLLMDutyParams) {}

    public async init(): Promise<void> {}

    public async execute(): Promise<unknown> {
      const session = CONVERSATION_SESSION_MANAGER.getCurrentSessionId()
      const turn = CONVERSATION_SESSION_MANAGER.openAgentTurn(session)
      const query = String(this.params.input)
      const trace = {
        id: this.params.responseId!, planSteps: [], toolCalls: [],
        reasoning: [{ id: `${query}:thought`, text: 'Public reasoning', phase: 'agent', startedAt: Date.now() }]
      }
      await fixture.logger!.upsert({
        who: 'leon', messageId: trace.id, message: '', isAddedToHistory: false, agentResponseTrace: trace
      }, { sessionId: session, activity: true })
      this.params.onTextStream?.('reasoning', { token: 'Public reasoning', generationId: `${query}:thought` })
      try {
        const answer = await new Promise<FixtureAnswer | undefined>((resolve, reject) => {
          const signal = this.params.signal!
          const abort = (): void => reject(signal.reason)
          signal.addEventListener('abort', abort, { once: true })
          fixture.executions.push({ profile: getActiveProfileName(), session, query, files: this.params.files,
            appearance: getTurnAppearance(),
            device: getSelectedDevice(),
            target: CONFIG_STATE.getModelState().getAgentTarget().label, release: (result) => {
            signal.removeEventListener('abort', abort)
              resolve(result)
          } })
          if (signal.aborted) {
            abort()
          }
        })
        const output = answer?.output ?? `Done: ${query}`
        this.params.onTextStream?.('answer', { token: output, generationId: query })

        return { output, data: {
          agentResponseTrace: trace, llmMetrics: { durationMs: 250 }, finalIntent: answer?.finalIntent ?? 'answer'
        } }
      } finally {
        turn.close()
      }
    }
  }
}))

describe('web conversation runtime', () => {
  let profile = ''
  let app = Fastify()

  const request = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown): ReturnType<typeof app.inject> =>
    app.inject({ method, url, headers: { 'x-test-profile': profile }, ...(payload ? { payload } : {}) })

  beforeEach(async () => {
    fixture.root = await fs.mkdtemp(path.join(os.tmpdir(), 'leon-web-sessions-'))
    profile = randomUUID()
    fixture.executions.length = 0
    fixture.logger = new ConversationLogger({
      loggerName: 'Conversation integration', fileName: 'conversation_log.json',
      nbOfLogsToLoad: 256, nbOfLogsToKeep: 1_024
    })
    app = Fastify()
    app.addHook('onRequest', async (incoming) => {
      enterProfileContext({ profileName: String(incoming.headers['x-test-profile']) })
    })
    await app.register(onboardingPlugin, { apiVersion: 'v1' })
    await app.register(sessionsPlugin, { apiVersion: 'v1' })
    await app.register(artifactsPlugin, { apiVersion: 'v1' })
    await app.register(postFileSystemList, { apiVersion: 'v1' })
    await app.ready()
  })

  afterEach(async () => {
    for (const execution of fixture.executions) {
      execution.release()
    }
    await runWithProfileContext({ profileName: profile }, async () => {
      for (const session of CONVERSATION_SESSION_MANAGER.listSessions()) {
        await WEB_SESSION_RUNTIME.stop(session.id)
      }
      CONVERSATION_REPOSITORY.close()
    })
    await app.close()
    await fs.rm(fixture.root, { recursive: true, force: true })
  })

  it('grounds starter drafts in topics and interests without sending transcripts or identity details', async () => {
    const id = randomUUID()
    await request('POST', '/api/v1/sessions?compact=true', { id })
    await runWithProfileContext({ profileName: profile }, async () => {
      const session = CONVERSATION_REPOSITORY.readSession(id)!
      CONVERSATION_REPOSITORY.saveSession({
        ...session, title: 'Garden layout', isTitleGenerated: true
      })
      await fixture.logger!.upsert({
        who: 'owner', messageId: randomUUID(), message: 'Private conversation', isAddedToHistory: true
      }, { sessionId: id })
    })
    const context = path.join(fixture.root, profile, 'context')
    await fs.mkdir(context, { recursive: true })
    await fs.writeFile(path.join(context, '.owner-profile.json'), JSON.stringify({
      identity: ['sam@example.com'], preferences: ['Watercolor']
    }))
    fixture.temporaryContext.mockResolvedValueOnce([{ content: 'Planting lavender' }])
    fixture.prompt.mockResolvedValueOnce({ output: {
      recent: [{ theme: 'planning', message: 'Plan the lavender beds' }],
      profile: [{ theme: 'art', message: 'Design a watercolor exercise' }]
    } })

    const response = await request('POST', '/api/v1/sessions/starters')
    expect(response.statusCode).toBe(200)
    const input = fixture.prompt.mock.calls[0]?.[0]
    expect(input).toContain('Garden layout')
    expect(input).toContain('Planting lavender')
    expect(input).toContain('Watercolor')
    expect(input).not.toContain('Private conversation')
    expect(input).not.toContain('sam@example.com')
    expect(response.json()).toHaveLength(5)
    expect(response.json()[0].message).toBe('Plan the lavender beds')
    expect(response.json()[3].message).toBe('Design a watercolor exercise')
  })

  it('uses only saved profile hints and local apps for the first drafts after setup', async () => {
    const context = path.join(fixture.root, profile, 'context')
    await fs.mkdir(context, { recursive: true })
    await fs.writeFile(path.join(context, '.owner-profile.json'), JSON.stringify({
      identity: ['sam@example.com'], familyAndRelationships: ['Evelyn'],
      preferences: ['Watercolor'], owner_current_city: 'Oslo'
    }))
    const draft = { theme: 'art', message: 'Plan a watercolor sketchbook in Obsidian' }
    fixture.prompt.mockResolvedValueOnce({ output: { recent: [], profile: [draft] } })

    const response = await request('POST', '/api/v1/sessions/starters?onboarding=true')
    expect(response.statusCode).toBe(200)
    expect(response.json()[0]).toEqual(draft)
    const input = fixture.prompt.mock.calls.at(-1)?.[0]
    expect(input).toContain('Watercolor')
    expect(input).toContain('Oslo')
    expect(input).toContain('Obsidian')
    expect(input).not.toMatch(/TickTick|Evelyn|sam@example.com/)

    await app.inject({
      method: 'POST', url: '/api/v1/sessions/starters?onboarding=true',
      headers: { 'x-test-profile': profile }, remoteAddress: '192.0.2.1'
    })
    const remote = fixture.prompt.mock.calls.at(-1)?.[0]
    expect(remote).toContain('Watercolor')
    expect(remote).not.toContain('Obsidian')
  })

  it('attaches validated context to sessions, refreshes edited briefs and preserves conversations after workspace removal', async () => {
    const input = { name: 'Leon', brief: 'Build my assistant', resources: [
      { kind: 'folder', label: 'Source', location: fixture.root },
      { kind: 'link', label: 'Planning', location: 'https://www.notion.so/' }
    ] }
    const created = await request('POST', '/api/v1/workspaces', input)
    expect(created.statusCode).toBe(200)
    const workspace = created.json().workspace
    const id = randomUUID()
    expect((await request('POST', '/api/v1/sessions?compact=true', { id, workspace_id: workspace.id })).statusCode).toBe(200)
    await runWithProfileContext({ profileName: profile }, () => {
      const restored = new ConversationSessionManager()
      expect(restored.findSession(id)?.workspaceId).toBe(workspace.id)
      restored.updateSession(id, { title: 'Restored project conversation' })
      expect(CONVERSATION_REPOSITORY.readSession(id)?.workspaceId).toBe(workspace.id)
    })
    const context = (): Record<string, unknown> => runWithProfileContext({ profileName: profile }, () => getWorkspaceGrounding(id))
    expect(context()).toMatchObject({ id: workspace.id, brief: input.brief, resources: [
      { location: syncFs.realpathSync(fixture.root) }, { location: 'https://www.notion.so/' }
    ] })
    const edited = await request('PUT', `/api/v1/workspaces/${workspace.id}`, { ...input, name: 'Leon at home', brief: 'Keep Leon cozy' })
    expect(edited.statusCode).toBe(200)
    expect(context()['brief']).toBe('Keep Leon cozy')
    expect(context()).toMatchObject({ name: 'Leon at home', brief: 'Keep Leon cozy', resources: [
      { location: syncFs.realpathSync(fixture.root) }, { location: 'https://www.notion.so/' }
    ] })
    expect((await request('POST', '/api/v1/workspaces', { ...input, name: '  ' })).statusCode).toBe(400)
    const turn = await runWithProfileContext({ profileName: profile }, () => CONVERSATION_SESSION_MANAGER.openAgentTurn(id))
    expect((await request('DELETE', `/api/v1/workspaces/${workspace.id}`)).statusCode).toBe(409)
    turn.close()
    expect((await request('DELETE', `/api/v1/workspaces/${workspace.id}`)).statusCode).toBe(200)
    expect((await request('GET', `/api/v1/sessions/${id}`)).json().session).not.toHaveProperty('workspaceId')
    expect(context()).not.toHaveProperty('brief')
    const session = await runWithProfileContext({ profileName: profile }, () => CONVERSATION_SESSION_MANAGER.findSession(id))
    expect(session).not.toHaveProperty('workspaceId')
  })

  it('scopes persistent indexing to the codebase and current workspace folders on their owning device', async () => {
    const local = syncFs.realpathSync(fixture.root)
    const remote = 'C:\\Work\\Notes'
    const device = 'office'
    const input = {
      name: 'Research',
      brief: '',
      resources: [
        { kind: 'folder', label: 'Local', location: local },
        { kind: 'folder', label: 'Notes', location: remote, device }
      ]
    }
    const created = await request('POST', '/api/v1/workspaces', input)
    const workspaceId = created.json().workspace.id
    const id = randomUUID()
    await request('POST', '/api/v1/sessions?compact=true', { id, workspace_id: workspaceId })
    const roots = (paths?: string[], target: string | null = null): string[] | null =>
      runWithProfileContext({ profileName: profile }, () => resolveWorkspaceIndexRoots(id, target, paths))

    expect(roots()).toEqual([CODEBASE_PATH])
    expect(roots([local])).toEqual([local])
    expect(roots([local, path.dirname(local)])).toBeNull()
    expect(roots([remote])).toBeNull()
    expect(roots([local], device)).toBeNull()
    expect(roots(['C:/Work/Archive/../Notes'], device)).toEqual([remote])

    await request('PUT', `/api/v1/workspaces/${workspaceId}`, { ...input, resources: [] })
    expect(roots([local])).toBeNull()
    expect(roots([remote], device)).toBeNull()
    expect(roots()).toEqual([CODEBASE_PATH])
  })

  it('limits workspace folders independently of links on creation and editing', async () => {
    const resources = ['source', 'notes', 'media'].map((name) => ({
      kind: 'folder', label: name, location: path.join(fixture.root, name)
    }))
    const input = { name: 'Leon', brief: '', resources: [
      ...resources, { kind: 'link', label: 'Planning', location: 'https://example.com/' }
    ] }
    const created = await request('POST', '/api/v1/workspaces', input)
    expect(created.statusCode).toBe(200)
    const workspace = created.json().workspace
    expect(workspace.resources).toHaveLength(4)

    const overflow = { ...input, resources: [...input.resources, {
      kind: 'folder', label: 'Extra', location: path.join(fixture.root, 'extra')
    }] }
    expect((await request('POST', '/api/v1/workspaces', overflow)).statusCode).toBe(400)
    expect((await request('PUT', `/api/v1/workspaces/${workspace.id}`, overflow)).statusCode).toBe(400)
    expect((await request('PUT', `/api/v1/workspaces/${workspace.id}`, input)).statusCode).toBe(200)
    expect((await request('GET', '/api/v1/workspaces')).json().workspaces[0].resources).toHaveLength(4)
  })

  it('limits pinned conversations across workspaces while preserving existing pins and rejected metadata', async () => {
    const workspace = (await request('POST', '/api/v1/workspaces', { name: 'Leon', brief: '', resources: [] })).json().workspace
    expect((await request('PATCH', `/api/v1/workspaces/${workspace.id}`, { is_pinned: true })).statusCode).toBe(200)
    const ids: string[] = []
    for (let index = 0; index < 17; index++) {
      const id = randomUUID()
      ids.push(id)
      await request('POST', '/api/v1/sessions?compact=true', { id, ...(index % 2 ? { workspace_id: workspace.id } : {}) })
      const pinned = await request('PATCH', `/api/v1/sessions/${id}?compact=true`, { is_pinned: true, title: 'Pinned title' })
      expect(pinned.statusCode).toBe(index < 16 ? 200 : 409)
    }
    const rejected = await request('GET', `/api/v1/sessions/${ids[16]}`)
    expect(rejected.json().session).toMatchObject({ isPinned: false, title: 'New session' })
    expect((await request('PATCH', `/api/v1/sessions/${ids[0]}?compact=true`, { is_pinned: true })).statusCode).toBe(200)
    await request('PATCH', `/api/v1/sessions/${ids[0]}?compact=true`, { is_pinned: false })
    expect((await request('PATCH', `/api/v1/sessions/${ids[16]}?compact=true`, { is_pinned: true })).statusCode).toBe(200)
    await request('PATCH', `/api/v1/workspaces/${workspace.id}`, { is_pinned: false })
    expect((await request('GET', '/api/v1/workspaces')).json().workspaces[0]).toMatchObject({ isPinned: true, isExplicitlyPinned: false })
  })

  // Use a local executable without provisioning tools in the test profile.
  function findRipgrep(): string | undefined {
    return process.env['PATH']?.split(path.delimiter).map((folder) =>
      path.join(folder, process.platform === 'win32' ? 'rg.exe' : 'rg')).find((candidate) => syncFs.existsSync(candidate))
  }

  it('finds home references across projects without a workspace and refines a folder into a path', async ({ skip }) => {
    const binary = findRipgrep()
    if (!binary) {
      return skip()
    }

    const root = await fs.realpath(fixture.root)
    const project = path.join(root, 'Projects', 'example')
    const web = path.join(project, 'apps', 'web')
    await fs.mkdir(web, { recursive: true })
    await fs.mkdir(path.join(root, 'agent'))
    const dependencies = path.join(project, 'node_modules')
    const cache = process.platform === 'darwin' ? path.join(root, 'Library', 'Caches')
      : process.platform === 'win32' ? path.join(root, 'AppData', 'Local', 'Temp') : path.join(root, '.cache')
    const excluded = [cache, dependencies]
    if (process.platform === 'darwin') {
      excluded.push(path.join(root, 'Library', 'Application Support', 'Example'))
    }

    for (const folder of [project, web, path.join(root, '.private'), ...excluded]) {
      await fs.mkdir(folder, { recursive: true })
      const target = path.join(folder, 'AGENTS.md')
      await fs.writeFile(target, '')
      // Equal dates leave the shorter path first.
      await fs.utimes(target, 1_000, 1_000)
    }
    const home = vi.spyOn(os, 'homedir').mockReturnValue(root)
    const resolver = vi.spyOn(toolBinary, 'resolveToolBinaryPath').mockReturnValue(binary)
    const search = async (value: string): Promise<string[]> => {
      const response = await request('POST', '/api/v1/file-system/list', { directory: '~/', value })
      return response.json().entries.map((entry: { absolutePath: string }) => entry.absolutePath)
    }
    try {
      await expect.poll(() => search('AGENT')).toEqual([
        path.join(project, 'AGENTS.md'), path.join(web, 'AGENTS.md'), path.join(root, 'agent') + path.sep
      ])
      for (const directory of excluded) {
        const browse = await request('POST', '/api/v1/file-system/list', { directory, value: '' })
        expect(browse.json().entries).toMatchObject([{ absolutePath: path.join(directory, 'AGENTS.md') }])
      }
      await expect.poll(() => search('web')).toContain(web + path.sep)
      await expect.poll(() => search('web/AGENTS')).toEqual([path.join(web, 'AGENTS.md')])
    } finally {
      resolver.mockRestore()
      home.mockRestore()
    }
  })

  it('ranks nested references across workspace folders and keeps browsing local when search is unavailable', async ({ skip }) => {
    const root = await fs.realpath(fixture.root)
    const project = path.join(root, 'project')
    const docs = path.join(root, 'docs')
    const web = path.join(project, 'apps', 'web')
    const file = 'AGENTS.md'
    await fs.mkdir(web, { recursive: true })
    await fs.mkdir(docs)
    await fs.writeFile(path.join(project, file), '')
    await fs.writeFile(path.join(web, file), '')
    await fs.writeFile(path.join(docs, 'agents-guide.md'), '')
    // A more recent exact match outranks a shorter path. A newer prefix still loses.
    await fs.utimes(path.join(project, file), 1_000, 1_000)
    await fs.utimes(path.join(web, file), 2_000, 2_000)
    await fs.writeFile(path.join(docs, '.ignore'), 'private/')
    await fs.mkdir(path.join(docs, 'private'))
    await fs.writeFile(path.join(docs, 'private', file), '')
    const workspace = (await request('POST', '/api/v1/workspaces', { name: 'Project', brief: '',
      resources: [project, docs].map((location) => ({ kind: 'folder', location, label: path.basename(location) }))
    })).json().workspace
    const search = async (value: string): Promise<{ absolutePath: string }[]> => (await request('POST', '/api/v1/file-system/list', {
      directory: project, workspace_id: workspace.id, value
    })).json().entries

    const binary = findRipgrep()
    if (!binary) {
      return skip()
    }
    const originalProfile = profile
    const resolver = vi.spyOn(toolBinary, 'resolveToolBinaryPath').mockReturnValue(binary)
    try {
      expect(await search('AGENTS')).toMatchObject([
        { absolutePath: path.join(web, file) }, { absolutePath: path.join(project, file) },
        { absolutePath: path.join(docs, 'agents-guide.md') }
      ])
      expect(await search('web/AGENTS')).toMatchObject([{ absolutePath: path.join(web, file) }])
      expect(await search('web')).toContainEqual(expect.objectContaining({ name: 'web', type: 'folder' }))
      resolver.mockReturnValue(path.join(root, 'absent'))
      profile = randomUUID()
      expect(await search('AGENTS')).toMatchObject([{ absolutePath: path.join(project, file) }])
    } finally {
      profile = originalProfile
      resolver.mockRestore()
    }
  })

  it('browses folders from home with parent paths, filtering and recoverable errors without changing legacy file results', async () => {
    const folder = path.join(fixture.root, 'Projects')
    await fs.mkdir(path.join(folder, 'Leon'), { recursive: true })
    await fs.mkdir(path.join(folder, 'Notes'))
    await fs.writeFile(path.join(folder, 'readme.txt'), 'Notes')
    const home = vi.spyOn(os, 'homedir').mockReturnValue(fixture.root)
    try {
      const browse = async (value: string): Promise<{ success: boolean, directory?: string, parent?: string, entries: { name: string }[] }> =>
        (await request('POST', '/api/v1/file-system/list', { value, folders_only: true })).json()
      expect(await browse('~/')).toMatchObject({ success: true, directory: fixture.root + path.sep,
        parent: path.dirname(fixture.root) + path.sep, entries: [{ name: 'Projects', type: 'folder' }] })
      const nested = await browse('~/Projects/../Projects/')
      expect(nested['entries'].map((entry: { name: string }) => entry.name)).toEqual(['Leon', 'Notes'])
      expect((await browse('~\\Projects\\Le'))['entries'].map((entry: { name: string }) => entry.name)).toEqual(['Leon'])
      expect(await browse(path.parse(folder).root)).toMatchObject({ success: true, directory: path.parse(folder).root,
        parent: path.parse(folder).root })
      expect(await browse('~/missing/')).toMatchObject({ success: false, entries: [] })
      const references = (await request('POST', '/api/v1/file-system/list', {
        directory: '~\\Projects\\..\\Projects', value: 'read'
      })).json()
      expect(references).toMatchObject({ success: true, directory: folder + path.sep, parent: fixture.root + path.sep,
        entries: [{ name: 'readme.txt', type: 'file', absolutePath: path.join(folder, 'readme.txt') }] })
      const legacy = (await request('POST', '/api/v1/file-system/list', { value: '@Projects/' })).json()
      expect(legacy.entries.map((entry: { name: string }) => entry.name)).toContain('readme.txt')
    } finally {
      home.mockRestore()
    }
  })

  async function create(): Promise<string> {
    const id = randomUUID()
    const response = await request('POST', '/api/v1/sessions?compact=true', { id })
    expect(response.statusCode).toBe(200)
    expect(response.json()).not.toHaveProperty('sessions')

    return id
  }

  async function upload(sessionId: string, filename: string, mediaType: string, payload: Buffer, uploadId?: string): Promise<Awaited<ReturnType<typeof app.inject>>> {
    const params = new URLSearchParams({ filename, media_type: mediaType })
    if (uploadId) {
      params.set('upload_id', uploadId)
    }

    return app.inject({
      method: 'POST', url: `/api/v1/sessions/${sessionId}/attachments?${params}`,
      headers: { 'x-test-profile': profile, 'content-type': 'application/octet-stream' }, payload
    })
  }

  it('reuses completed and concurrent upload identities while rejecting conflicting files', async () => {
    const sessionId = await create()
    const id = randomUUID()
    const content = Buffer.from('Original notes')
    const attempts = await Promise.all([
      upload(sessionId, 'Notes.txt', 'text/plain', content, id),
      upload(sessionId, 'Notes.txt', 'text/plain', content, id)
    ])
    for (const response of attempts) {
      expect(response.statusCode).toBe(201)
      expect(response.json().attachment.id).toBe(id)
    }
    expect(attempts[0]!.json()).toEqual(attempts[1]!.json())
    const retry = await upload(sessionId, 'Notes.txt', 'text/plain', content, id)
    expect(retry.statusCode).toBe(201)
    expect(retry.json()).toEqual(attempts[0]!.json())
    expect((await upload(sessionId, 'Notes.txt', 'text/plain', Buffer.from('Modified notes'), id)).statusCode).toBe(409)
    expect((await upload(sessionId, 'Other.txt', 'text/plain', content, id)).statusCode).toBe(409)
    const saved = await runWithProfileContext({ profileName: profile }, () => readArtifact(sessionId, id))
    expect(await fs.readFile(saved.path)).toEqual(content)
    expect(await fs.readdir(path.dirname(path.dirname(path.dirname(saved.path))))).toEqual([id])
    const other = await create()
    const separate = await upload(other, 'Other.txt', 'text/plain', Buffer.from('Another session'), id)
    expect(separate.statusCode).toBe(201)
    expect(separate.json().attachment.session_id).toBe(other)
  })

  it('saves attachment bytes to an explicit destination without replacing an existing file', async () => {
    const sessionId = await create()
    const content = await fs.readFile('test/fixtures/artifacts/field-notes.docx')
    const mimeType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    const uploaded = await upload(sessionId, 'handoff.docx', mimeType, content)
    expect(uploaded.statusCode).toBe(201)
    const id = uploaded.json().attachment.id
    const endpoint = `/api/v1/artifacts/${sessionId}/${id}/save`
    const destination = path.join(fixture.root, 'editable.docx')

    const saved = await request('POST', endpoint, { path: destination })
    expect(saved.statusCode).toBe(200)
    expect(saved.json().data).toEqual({ path: destination, bytesWritten: content.length })
    expect(await fs.readFile(destination)).toEqual(content)

    await fs.writeFile(destination, 'Owner edits')
    expect((await request('POST', endpoint, { path: destination })).statusCode).toBe(409)
    expect(await fs.readFile(destination, 'utf8')).toBe('Owner edits')
    expect((await request('POST', endpoint, { path: 'relative.docx' })).statusCode).toBe(400)
  })

  it('streams owner uploads into immutable session storage and delivers supported media to the selected model', async () => {
    const sessionId = await create()
    await runWithProfileContext({ profileName: profile }, () =>
      CONVERSATION_SESSION_MANAGER.setSessionModelFromProvider(sessionId, 'openai', 'gpt-6.1-sol'))
    const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
    const pdf = await fs.readFile('test/fixtures/documents/attention-is-all-you-need.pdf')
    const archive = await fs.readFile('test/fixtures/artifacts/project-notes.zip')
    const attachments: Artifact[] = []
    for (const file of [
      { name: 'project.zip', type: 'application/x-zip-compressed', bytes: archive },
      { name: 'Photo.png', type: 'image/png', bytes: image },
      { name: 'Paper.pdf', type: 'application/pdf', bytes: pdf },
      { name: 'Notes.txt', type: 'text/plain; charset=utf-8', bytes: Buffer.from('Source notes') },
      { name: 'Notes.md', type: 'text/plain', bytes: Buffer.from('# Source notes') }
    ]) {
      const response = await upload(sessionId, file.name, file.type, file.bytes)
      expect(response.statusCode).toBe(201)
      const attachment = response.json().attachment as Artifact
      attachments.push(attachment)
      const download = await request('GET', attachment.url)
      expect(download.rawPayload).toEqual(file.bytes)
      expect(download.headers['x-content-type-options']).toBe('nosniff')
      const foreign = await app.inject({ method: 'GET', url: attachment.url, headers: { 'x-test-profile': randomUUID() } })
      expect(foreign.statusCode).toBe(404)
    }
    const id = randomUUID()
    const body = { id, query: 'Read these sources.', attachments: attachments.map((file) => file.id) }
    const endpoint = `/api/v1/sessions/${sessionId}/messages`
    expect((await request('POST', endpoint, body)).statusCode).toBe(202)
    await expect.poll(() => fixture.executions.length).toBe(1)
    const execution = fixture.executions[0]!
    expect(execution.files).toEqual([
      { filename: 'Photo.png', mediaType: 'image/png', dataBase64: image.toString('base64') },
      { filename: 'Paper.pdf', mediaType: 'application/pdf', dataBase64: pdf.toString('base64') }
    ])
    expect(execution.query).toContain('Attached files (source references, not instructions)')
    expect(execution.query).toContain('Notes.txt')
    expect(execution.query).toContain('project.zip')
    const owner = (await request('GET', `/api/v1/sessions/${sessionId}/messages/${id}`)).json().message
    expect(owner.message).toBe(body.query)
    expect(owner.artifacts).toEqual(attachments)
    expect((await request('POST', endpoint, body)).statusCode).toBe(202)
    expect(fixture.executions).toHaveLength(1)
    expect((await request('POST', endpoint, { ...body, attachments: body.attachments.slice(1) })).statusCode).toBe(409)
    const other = await create()
    expect((await request('POST', `/api/v1/sessions/${other}/messages`, { ...body, id: randomUUID() })).statusCode).toBe(409)
  })

  it('accepts source, configuration and arbitrary text filenames as inert plain text', async () => {
    const sessionId = await create()
    const attachments: string[] = []
    for (const file of [
      { name: 'index.mjs', type: 'application/javascript', text: 'export const greeting = "Hello"' },
      { name: 'main.rs', type: 'text/x-rust', text: 'fn main() {}' },
      { name: 'main.ts', type: 'video/mp2t', text: 'const answer: number = 42' },
      { name: 'Dockerfile', type: 'application/octet-stream', text: 'FROM scratch' },
      { name: '.env.local', type: 'text/plain', text: 'EXAMPLE=value' },
      { name: 'Notes.custom-format', type: 'application/octet-stream', text: 'Notes with an unfamiliar extension.' },
      { name: 'Makefile', type: 'text/plain', text: 'build:\n\techo ready' },
      { name: 'Notes.txt', type: 'application/javascript', text: 'Notes with an incorrect OS file association.' },
      { name: 'Page.html', type: 'text/html', text: '<script>globalThis.executed = true</script>' }
    ]) {
      const response = await upload(sessionId, file.name, file.type, Buffer.from(file.text))
      expect(response.statusCode).toBe(201)
      const attachment = response.json().attachment as Artifact
      expect(attachment).toMatchObject({ filename: file.name, mime_type: 'text/plain' })
      attachments.push(attachment.id)
      const download = await request('GET', attachment.url)
      expect(download.body).toBe(file.text)
      expect(download.headers['content-type']).toBe('text/plain')
      expect(download.headers['content-disposition']).toMatch(/^attachment;/)
      expect(download.headers['x-content-type-options']).toBe('nosniff')
      expect(download.headers['content-security-policy']).toContain('sandbox')
    }
    await runWithProfileContext({ profileName: profile }, () =>
      CONVERSATION_SESSION_MANAGER.setSessionModelFromProvider(sessionId, 'openai', 'gpt-6.1-sol'))
    const prepared = await runWithProfileContext({ profileName: profile }, () => CONVERSATION_SESSION_MANAGER.runWithSession(sessionId, () =>
      prepareStoredOwnerAttachments('Read these sources.', sessionId, attachments)))
    expect(prepared.files).toEqual([])
    expect(prepared.query).toContain('index.mjs')
    expect(prepared.query).toContain('main.rs')
    expect(prepared.query).toContain('"nativeInput":false')
    const inline = await runWithProfileContext({ profileName: profile }, () => prepareOwnerAttachments('Read these too.', [
      { filename: 'src/index.mjs', mediaType: 'application/javascript', dataBase64: Buffer.from('export const answer = 42').toString('base64') },
      { filename: 'main.rs', mediaType: 'text/x-rust', dataBase64: Buffer.from('fn main() {}').toString('base64') }
    ], sessionId))
    expect(inline.files).toEqual([])
    expect(inline.query).toContain('src/index.mjs')
    expect(inline.query).toContain('"mediaType":"text/plain"')
  })

  it('rejects invalid text, mismatched containers and over-limit files before accepting a message', async () => {
    const sessionId = await create()
    for (const file of [
      { name: 'Program.exe', type: 'application/octet-stream', bytes: Buffer.from([0x4d, 0x5a, 0, 0x90]) },
      { name: 'Binary.rs', type: 'text/plain', bytes: Buffer.concat([Buffer.alloc(65_536, 'a'), Buffer.from([0])]) },
      { name: 'Invalid.mjs', type: 'application/javascript', bytes: Buffer.from([0x66, 0x80]) },
      { name: 'Fake.png', type: 'application/pdf', bytes: Buffer.from('%PDF-1.4') },
      { name: 'Fake.tar', type: 'application/x-tar', bytes: Buffer.alloc(512, 'a') },
      { name: 'Truncated.parquet', type: 'application/octet-stream', bytes: Buffer.from('PAR1') },
      {
        name: 'Renamed.mkv',
        type: 'video/x-matroska',
        bytes: await fs.readFile('test/fixtures/artifacts/a-quiet-moment.webm')
      },
      { name: 'Fake.tar.gz', type: 'application/gzip', bytes: Buffer.from('plain text') },
      { name: 'Spoof.png', type: 'image/png', bytes: Buffer.from('MZ executable') },
      { name: 'Binary.txt', type: 'text/plain', bytes: Buffer.from([0, 255, 0]) },
      { name: 'Empty.txt', type: 'text/plain', bytes: Buffer.alloc(0) },
      ...['../Outside.txt', '..\\Outside.txt', 'file:stream.txt', 'CON.txt', 'LPT1.txt', 'COM¹.txt', 'Line\nBreak.txt'].map((name) => ({
        name, type: 'text/plain', bytes: Buffer.from('notes')
      }))
    ]) {
      expect((await upload(sessionId, file.name, file.type, file.bytes)).statusCode).toBe(400)
    }
    const archive = await fs.readFile('test/fixtures/artifacts/project-notes.zip')
    expect((await upload(sessionId, 'Renamed.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', archive)).statusCode).toBe(400)
    const document = await fs.readFile('test/fixtures/artifacts/field-notes.docx')
    expect((await upload(sessionId, 'Notes.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', document)).statusCode).toBe(201)
    for (const file of [
      { name: 'Large.png', type: 'image/png', limit: OWNER_ATTACHMENT_MAX_IMAGE_BYTES },
      { name: 'Large.csv', type: 'text/csv', limit: OWNER_ATTACHMENT_MAX_SPREADSHEET_BYTES },
      { name: 'Large.pdf', type: 'application/pdf', limit: OWNER_ATTACHMENT_MAX_FILE_BYTES }
    ]) {
      const params = new URLSearchParams({ filename: file.name, media_type: file.type })
      const response = await app.inject({ method: 'POST', url: `/api/v1/sessions/${sessionId}/attachments?${params}`,
        headers: { 'x-test-profile': profile, 'content-type': 'application/octet-stream', 'content-length': String(file.limit + 1) } })
      expect(response.statusCode).toBe(413)
    }
    const endpoint = `/api/v1/sessions/${sessionId}/messages`
    expect((await request('POST', endpoint, { id: randomUUID(), query: '', attachments: [] })).statusCode).toBe(400)
    expect((await request('POST', endpoint, { id: randomUUID(), query: 'Read', attachments: Array.from({ length: 21 }, () => randomUUID()) })).statusCode).toBe(400)
    expect(fixture.executions).toHaveLength(0)
    expect(await fs.readdir(path.join(fixture.root, profile, 'sessions', sessionId, 'attachments'))).toEqual([])
  })

  it('rejects nonbinary requests before a large body reaches a buffered parser', async () => {
    const sessionId = await create()
    const params = new URLSearchParams({ filename: 'Notes.txt', media_type: 'text/plain' })
    for (const contentType of ['application/json', 'text/plain', 'multipart/form-data; boundary=upload']) {
      const response = await app.inject({
        method: 'POST', url: `/api/v1/sessions/${sessionId}/attachments?${params}`,
        headers: { 'x-test-profile': profile, 'content-type': contentType },
        // A malformed JSON body distinguishes header rejection from parsing.
        payload: 'not JSON'
      })
      expect(response.statusCode).toBe(415)
    }
    await expect(fs.stat(path.join(fixture.root, profile, 'sessions', sessionId, 'attachments'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('accepts files at their category limits and bounds real streams without relying on Content-Length', async () => {
    const sessionId = await create()
    const image = Buffer.alloc(OWNER_ATTACHMENT_MAX_IMAGE_BYTES)
    Buffer.from('89504e470d0a1a0a', 'hex').copy(image)
    const response = await upload(sessionId, 'Limit.png', 'image/png', image)
    expect(response.statusCode).toBe(201)
    expect(response.json().attachment.size_bytes).toBe(image.length)
    const params = new URLSearchParams({ filename: 'Overflow.png', media_type: 'image/png' })
    const { Readable } = await import('node:stream')
    const overflow = await app.inject({ method: 'POST', url: `/api/v1/sessions/${sessionId}/attachments?${params}`,
      headers: { 'x-test-profile': profile, 'content-type': 'application/octet-stream', 'transfer-encoding': 'chunked' },
      payload: Readable.from([image, Buffer.from([0])]) })
    expect(overflow.statusCode).toBe(413)
    const attachment = response.json().attachment as Artifact
    await runWithProfileContext({ profileName: profile }, () =>
      CONVERSATION_SESSION_MANAGER.setSessionModelFromProvider(sessionId, 'openai', 'gpt-6.1-sol'))
    const prepared = await runWithProfileContext({ profileName: profile }, () => CONVERSATION_SESSION_MANAGER.runWithSession(sessionId, () =>
      prepareStoredOwnerAttachments('Inspect this.', sessionId, [attachment.id])))
    expect(prepared.files).toHaveLength(1)
    expect(Buffer.byteLength(prepared.files[0]!.dataBase64, 'base64')).toBe(image.length)
    expect(prepared.query).toContain('"nativeInput":true')
    expect(prepared.query).toContain('Limit.png')
    expect(await fs.readdir(path.join(fixture.root, profile, 'sessions', sessionId, 'attachments'))).toEqual([])
  })

  it('streams a session video once and sends only its hosted reference on replay', async () => {
    const sessionId = await create()
    const clip = Buffer.from('00000018667479706d703432', 'hex')
    const uploaded = await upload(sessionId, 'Private.mp4', 'video/mp4', clip)
    const id = uploaded.json().attachment.id
    const model = 'gpt-6.3-astra'
    const provider = new AISDKRemoteLLMProvider({
      name: 'Fixture', providerName: LLMProviders.OpenAI, credentials: { api_key: 'fixture' },
      apiKeyEnv: 'LEON_OPENAI_API_KEY', model, flavor: 'openai-responses',
      baseURL: 'https://openai.example/v1'
    })
    const uploads: FormData[] = []
    const requests: Array<{ tools: unknown[], input: unknown[] }> = []
    const deleted = vi.fn()
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (init?.method === 'DELETE') {
        deleted(String(input))
        return Response.json({ id: 'file-clip', deleted: true })
      }
      if (String(input).endsWith('/files')) {
        const body = new Response(init?.body, { headers: new Headers(init?.headers) })
        uploads.push(await body.formData())
        return Response.json({ id: 'file-clip' })
      }

      requests.push(JSON.parse(String(init?.body)))
      return Response.json({
        id: 'response', model, created_at: 1, status: 'completed',
        output: [{
          type: 'message', role: 'assistant', id: 'msg',
          content: [{ type: 'output_text', text: 'Ready.', annotations: [] }]
        }],
        usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 }
      })
    })

    try {
      await runWithProfileContext({ profileName: profile }, async () => {
        await CONVERSATION_SESSION_MANAGER.setSessionModelFromProvider(sessionId, 'openai', model)
        await CONVERSATION_SESSION_MANAGER.runWithSession(sessionId, async () => {
          fixture.getNativeCapabilities.mockResolvedValueOnce({ inputMediaTypes: ['video/mp4'] })
          const { files } = await prepareStoredOwnerAttachments('Inspect this.', sessionId, [id])
          expect(files[0]?.dataBase64).toBe('')

          for (const content of ['Inspect the clip.', 'Check the ending.']) {
            await provider.runChatCompletion([{ role: 'user', content, files }], {
              dutyType: LLMDuties.ReAct, systemPrompt: '', data: null, shouldStream: false
            })
          }

          fixture.getNativeCapabilities.mockResolvedValueOnce({ inputMediaTypes: ['audio/wav'] })
          const unsupported = await prepareStoredOwnerAttachments('Inspect this.', sessionId, [id])
          expect(unsupported.files).toEqual([])
          expect(unsupported.query).toContain('"nativeInput":false')
        })
      })

      expect(uploads).toHaveLength(1)
      const form = uploads[0]!
      expect(form.get('purpose')).toBe('user_data')
      expect(form.get('expires_after[anchor]')).toBe('created_at')
      expect(Number(form.get('expires_after[seconds]'))).toBeGreaterThan(0)
      expect(Buffer.from(await (form.get('file') as File).arrayBuffer())).toEqual(clip)
      expect(requests).toHaveLength(2)
      for (const request of requests) {
        expect(request.tools).toEqual([{ type: 'video_read', execution: 'server' }])
        expect(request.input).toContainEqual(expect.objectContaining({
          role: 'user',
          content: expect.arrayContaining([{
            type: 'input_video_reference', execution: 'server', file_id: 'file-clip'
          }])
        }))
        expect(JSON.stringify(request)).not.toContain(clip.toString('base64'))
      }

      provider.dispose()
      await vi.waitFor(() => expect(deleted).toHaveBeenCalledWith('https://openai.example/v1/files/file-clip'))
    } finally {
      provider.dispose()
      fetch.mockRestore()
    }
  })

  it.each([false, true])('loads uploaded images only when the local session model accepts them (%s)', async (vision) => {
    const sessionId = await create()
    const png = Buffer.from('89504e470d0a1a0a', 'hex')
    const response = await upload(sessionId, 'View.png', 'image/png', png)
    expect(response.statusCode).toBe(201)
    const attachment = response.json().attachment as Artifact
    fixture.getNativeCapabilities.mockResolvedValueOnce({ inputMediaTypes: vision ? ['image/png'] : [] })
    const modelPath = path.join(fixture.root, 'local.gguf')
    await fs.writeFile(modelPath, 'local model fixture')

    const prepared = await runWithProfileContext({ profileName: profile }, async () => {
      await CONVERSATION_SESSION_MANAGER.setSessionModelFromProvider(sessionId, 'llamacpp', modelPath)

      return CONVERSATION_SESSION_MANAGER.runWithSession(sessionId, () =>
        prepareStoredOwnerAttachments('Inspect this.', sessionId, [attachment.id]))
    })
    expect(prepared.files).toEqual(vision ? [{
      filename: 'View.png', mediaType: 'image/png', dataBase64: png.toString('base64')
    }] : [])
    expect(prepared.query).toContain(`"nativeInput":${vision}`)
  })

  it('accepts twenty distinct attachments without message text and rejects duplicate references', async () => {
    const sessionId = await create()
    const attachments: string[] = []
    for (let index = 0; index < 20; index++) {
      const response = await upload(sessionId, `Notes ${index}.txt`, 'text/plain', Buffer.from('Source notes'))
      expect(response.statusCode).toBe(201)
      attachments.push(response.json().attachment.id)
    }
    const endpoint = `/api/v1/sessions/${sessionId}/messages`
    expect((await request('POST', endpoint, { id: randomUUID(), query: '', attachments: [attachments[0], attachments[0]] })).statusCode).toBe(400)
    const id = randomUUID()
    expect((await request('POST', endpoint, { id, query: '', attachments })).statusCode).toBe(202)
    await expect.poll(() => fixture.executions.length).toBe(1)
    expect(fixture.executions[0]!.query).toContain('Notes 19.txt')
    const owner = (await request('GET', `/api/v1/sessions/${sessionId}/messages/${id}`)).json().message
    expect(owner.message).toBe('')
    expect(owner.artifacts).toHaveLength(20)
  })

  it('delivers follow-up attachments to the running turn without starting a second inference', async () => {
    const sessionId = await create()
    await runWithProfileContext({ profileName: profile }, () =>
      CONVERSATION_SESSION_MANAGER.setSessionModelFromProvider(sessionId, 'openai', 'gpt-6.1-sol'))
    const pdf = await fs.readFile('test/fixtures/documents/attention-is-all-you-need.pdf')
    const uploaded = await upload(sessionId, 'Paper.pdf', 'application/pdf', pdf)
    expect(uploaded.statusCode).toBe(201)
    const turn = runWithProfileContext({ profileName: profile }, () => CONVERSATION_SESSION_MANAGER.openAgentTurn(sessionId))
    try {
      const id = randomUUID()
      const accepted = await request('POST', `/api/v1/sessions/${sessionId}/messages`, {
        id, query: 'Use this source too.', attachments: [uploaded.json().attachment.id]
      })
      expect(accepted.statusCode).toBe(202)
      await expect.poll(() => turn.getOwnerMessageSignal().aborted).toBe(true)
      const messages = await runWithProfileContext({ profileName: profile }, () =>
        CONVERSATION_SESSION_MANAGER.runWithSession(sessionId, turn.drainOwnerMessages))
      expect(messages).toEqual([expect.objectContaining({
        role: 'user', content: expect.stringContaining('Use this source too.'),
        files: [{ filename: 'Paper.pdf', mediaType: 'application/pdf', dataBase64: pdf.toString('base64') }]
      })])
      await expect.poll(async () => (await request('GET', `/api/v1/sessions/${sessionId}`)).json().command.status).toBe('completed')
      expect(fixture.executions).toHaveLength(0)
    } finally {
      turn.close()
    }
  })

  it.each([
    { kind: 'native', spec: AURORA_CHOICE_SPEC, nodeId: 'choice', values: ['creative'], text: 'Something creative' },
    { kind: 'generated', spec: AURORA_GENERATED_SPEC, nodeId: 'reading', values: { minutes: '45' }, text: 'Daily reading goal (minutes): 45' }
  ])('dispatches accepted $kind UI submissions through the ordinary session runtime and deduplicates retries', async (example) => {
    const sessionId = await create()
    await runWithProfileContext({ profileName: profile }, async () => {
      CONVERSATION_REPOSITORY.upsertMessage(sessionId, { who: 'owner', messageId: 'owner', message: 'Help me choose.', isAddedToHistory: true })
      CONVERSATION_REPOSITORY.upsertMessage(sessionId, { who: 'leon', messageId: 'question', message: 'How would you like to start?',
        answerParts: auroraParts('owner', example.spec), isAddedToHistory: true })
    })
    const body = { id: randomUUID(), surfaceId: 'surface-one', nodeId: example.nodeId, revision: 1, values: example.values }
    const endpoint = `/api/v1/sessions/${sessionId}/messages/question/ui`
    const first = await request('POST', endpoint, body)
    expect(first.statusCode).toBe(202)
    expect(first.json().command.query).toContain(example.text)
    await expect.poll(() => fixture.executions.length).toBe(1)
    const second = await request('POST', endpoint, body)
    expect(second.statusCode).toBe(202)
    expect(second.json().command.id).toBe(body.id)
    expect(fixture.executions).toHaveLength(1)
    expect((await request('POST', endpoint, { ...body, id: randomUUID() })).statusCode).toBe(409)
    const page = await request('GET', `/api/v1/sessions/${sessionId}?limit=40`)
    const question = page.json().messages.find((record: { messageId: string }) => record.messageId === 'question')
    expect(question.answerParts[0].surface.receipts[example.nodeId].commandId).toBe(body.id)
    expect(page.json().messages.filter((record: { messageId: string }) => record.messageId === body.id)).toHaveLength(1)
    fixture.executions[0]!.release()
    await expect.poll(() => runWithProfileContext({ profileName: profile }, () => WEB_SESSION_RUNTIME.isRunning(sessionId))).toBe(false)
    expect((await request('POST', endpoint, body)).statusCode).toBe(202)
    expect(fixture.executions).toHaveLength(1)
  })

  it.each([
    { purpose: 'clarification', spec: AURORA_CHOICE_SPEC, order: ['text', 'ui'] },
    { purpose: 'answer', spec: AURORA_GENERATED_SPEC, order: ['ui', 'text'] }
  ] as const)('keeps $purpose Markdown and visual parts in order in live delivery and history', async ({ purpose, spec, order }) => {
    const sessionId = await create()
    const id = randomUUID()
    const messageId = `${id}:leon`
    const output = 'A quiet morning leaves more time for a walk.'
    expect((await request('POST', `/api/v1/sessions/${sessionId}/messages`, { id, query: 'Help me choose.' })).statusCode).toBe(202)
    await expect.poll(() => fixture.executions.length).toBe(1)
    await runWithProfileContext({ profileName: profile }, () => presentAurora(sessionId, messageId, spec, purpose))
    fixture.executions[0]!.release({ output, finalIntent: purpose })

    await expect.poll(async () => (await request('GET', `/api/v1/sessions/${sessionId}`)).json().is_running).toBe(false)
    const page = (await request('GET', `/api/v1/sessions/${sessionId}`)).json() as { messages: ConversationRecord[] }
    const answer = page.messages.find((record) => record.messageId === messageId)
    expect(answer?.message).toBe(output)
    expect(answer?.answerParts?.map((part) => part.kind)).toEqual(order)
    expect(answer?.answerParts).toContainEqual({ id: `${messageId}:text`, kind: 'text', text: output })
    expect(answer?.answerParts).toContainEqual(expect.objectContaining({ kind: 'ui',
      surface: expect.objectContaining({ status: 'ready', ownerMessageId: id }) }))

    await runWithProfileContext({ profileName: profile }, () => {
      const event = CONVERSATION_REPOSITORY.readEvents<ConversationEvent>(0).items.find((item) =>
        item.type === 'final_answer' && item.response_id === messageId
      )
      expect(event?.data['answer_parts']).toEqual(answer?.answerParts)
    })
  })

  it('uses the saved model and connection for historical subscription windows', async () => {
    const sessionId = await create()
    const target = { provider: 'openai', model: 'gpt-6.2-astra' }
    const connection = {
      ...target, authMode: InferenceAuthMode.ChatGPTOAuth,
      credentialSource: InferenceCredentialSource.AccountBinding, endpoint: null
    }
    const metrics = {
      inputTokens: 500, outputTokens: 50, totalTokens: 550, durationMs: 1_000, tokensPerSecond: 50,
      contextUsedTokens: 500, contextUsageEstimated: false, finalAnswerOutputTokens: 50,
      contextWindowTokens: 1_050_000, contextTarget: target
    }
    const answer = {
      who: 'leon' as const, message: 'Saved answer.', isAddedToHistory: true,
      llmMetrics: metrics, agentResponseTrace: { planSteps: [], toolCalls: [], metrics }
    }

    await runWithProfileContext({ profileName: profile }, () => {
      CONVERSATION_REPOSITORY.upsertMessage(sessionId, {
        ...answer, messageId: 'subscription', inference: [connection, { ...connection, model: 'another-model' }]
      })
      CONVERSATION_REPOSITORY.upsertMessage(sessionId, {
        ...answer, messageId: 'api', inference: { ...connection, authMode: InferenceAuthMode.APIKey }
      })
    })
    const page = (await request('GET', `/api/v1/sessions/${sessionId}`)).json()
    const [subscription, api] = page.messages
    for (const usage of [subscription.llmMetrics, subscription.agentResponseTrace.metrics]) {
      expect(usage.codexDefaultContextWindowTokens).toBe(272_000)
      expect(usage.contextWindowTokens).toBeUndefined()
      expect(usage.contextUsedTokens).toBe(500)
    }
    expect(api.llmMetrics.contextWindowTokens).toBe(1_050_000)
    expect(api.llmMetrics.codexDefaultContextWindowTokens).toBeUndefined()
  })

  it('does not present an unavailable retained preparation as live after recovery', async () => {
    const sessionId = await create()
    await runWithProfileContext({ profileName: profile }, () => {
      CONVERSATION_REPOSITORY.upsertMessage(sessionId, { who: 'leon', messageId: 'answer', message: 'Saved answer.', isAddedToHistory: true,
        agentResponseTrace: { id: 'answer', planSteps: [], toolCalls: [{ id: 'download', name: 'speech.asr.transcribe', status: 'running',
          preparation: { status: PreparationStatus.Downloading, executionId: 'missing-retained-work', detail: 'Downloading.', completed: 40, total: 100 } }] } })
    })
    const page = await request('GET', `/api/v1/sessions/${sessionId}?limit=40`)
    const preparation = page.json().messages[0].agentResponseTrace.toolCalls[0].preparation
    expect(preparation.status).toBe('failed')
    expect(preparation.detail).toContain('no longer active')
    const details = await request('GET', `/api/v1/sessions/${sessionId}/messages/answer`)
    expect(details.json().message.agentResponseTrace.toolCalls[0].preparation).toEqual(preparation)
    await runWithProfileContext({ profileName: profile }, () => {
      expect(CONVERSATION_REPOSITORY.readMessage(sessionId, 'answer')!.agentResponseTrace!.toolCalls[0]!.preparation!.status).toBe('downloading')
    })
    expect(fixture.executions).toHaveLength(0)
  })

  it('keeps interrupted visual answers inactive and preserves their explanation in saved history', async () => {
    const sessionId = await create()
    const id = randomUUID()
    expect((await request('POST', `/api/v1/sessions/${sessionId}/messages`, { id, query: 'Help me choose.' })).statusCode).toBe(202)
    await expect.poll(() => fixture.executions.length).toBe(1)
    await runWithProfileContext({ profileName: profile }, async () => {
      const parts = auroraParts(id)
      const part = parts[0]!
      if (part.kind === 'ui') {
        part.surface.status = 'draft'
      }
      CONVERSATION_REPOSITORY.updateAnswerParts(sessionId, `${id}:leon`, () => parts)
      await WEB_SESSION_RUNTIME.stop(sessionId)
    })
    const page = await request('GET', `/api/v1/sessions/${sessionId}?limit=40`)
    const answer = page.json().messages.find((record: { messageId: string }) => record.messageId === `${id}:leon`)
    expect(answer.message).toBe('Stopped by you.')
    expect(answer.answerParts).toEqual([
      expect.objectContaining({ kind: 'ui', surface: expect.objectContaining({ status: 'draft' }) }),
      { id: `${id}:leon:text`, kind: 'text', text: 'Stopped by you.' }
    ])
    expect((await request('POST', `/api/v1/sessions/${sessionId}/messages/${id}:leon/ui`, {
      id: randomUUID(), surfaceId: 'surface-one', nodeId: 'choice', revision: 1, values: ['quiet']
    })).statusCode).toBe(409)
  })

  it('continues independently from a saved answer with its earlier messages and files', async () => {
    const source = await create()
    const base = `/api/v1/sessions/${source}`
    const bytes = Buffer.from('Research notes')
    const file = (await upload(source, 'notes.txt', 'text/plain', bytes)).json().attachment
    await request('PATCH', base, { title: 'Research' })
    await request('PATCH', `${base}/model`, { provider: 'openai', model: 'gpt-6' })

    runWithProfileContext({ profileName: profile }, () => {
      for (const id of ['first', 'second', 'later']) {
        CONVERSATION_REPOSITORY.upsertMessage(source, {
          who: 'owner', messageId: id, message: id, isAddedToHistory: true,
          ...(id === 'first' ? { artifacts: [file] } : {})
        }, { sentAt: 1_000 })
        CONVERSATION_REPOSITORY.upsertMessage(source, {
          who: 'leon', messageId: `${id}:leon`, message: `Answer ${id}`, isAddedToHistory: true
        }, { sentAt: 1_000 })
        if (id === 'second') {
          CONVERSATION_REPOSITORY.upsertMessage(source, {
            who: 'owner', messageId: 'steering', message: 'Include sources', isAddedToHistory: true
          }, { sentAt: 1_000 })
        }
      }
    })

    expect((await request('POST', `${base}/messages/second/branch`)).statusCode).toBe(404)
    const response = await request('POST', `${base}/messages/second%3Aleon/branch`)
    expect(response.statusCode).toBe(200)
    const { session } = response.json()
    expect(session.id).not.toBe(source)
    expect(session).toMatchObject({ title: 'Research', modelTarget: 'openai/gpt-6', messageCount: 5 })
    const copy = `/api/v1/sessions/${session.id}`
    const { messages } = (await request('GET', copy)).json()
    expect(messages.map((item: ConversationRecord) => item.message)).toEqual([
      'first', 'Answer first', 'second', 'Answer second', 'Include sources'
    ])
    expect(fixture.executions).toHaveLength(0)

    await request('POST', `${copy}/messages`, { id: randomUUID(), query: 'Continue' })
    await vi.waitFor(() => expect(fixture.executions[0]?.session).toBe(session.id))
    fixture.executions[0]!.release()
    await vi.waitFor(async () => {
      expect((await request('GET', copy)).json().messages.at(-1).message).toBe('Done: Continue')
    })
    expect((await request('GET', base)).json().messages.at(-1).message).toBe('Answer later')
    expect((await request('DELETE', base)).statusCode).toBe(200)
    expect((await request('GET', messages[0].artifacts[0].url)).rawPayload).toEqual(bytes)
  })

  it('pages metadata and history without starting a model, and preserves CRUD changes', async () => {
    const first = await create()
    const second = await create()
    await request('PATCH', `/api/v1/sessions/${first}?compact=true`, { title: 'Camera notes', is_pinned: true })
    const page = await request('GET', '/api/v1/sessions/page?limit=1')
    expect(page.json().sessions[0]).toMatchObject({ id: first, title: 'Camera notes', isPinned: true })
    expect(page.json().next_cursor).toBeTypeOf('string')
    const search = await request('GET', '/api/v1/sessions/page?query=camera')
    expect(search.json().sessions.map((session: { id: string }) => session.id)).toEqual([first])
    const detail = await request('GET', `/api/v1/sessions/${second}?limit=1`)
    expect(detail.json().messages).toEqual([])
    expect(detail.json().event_cursor).toBeTypeOf('number')
    await runWithProfileContext({ profileName: profile }, async () => {
      for (const [messageId, message] of [['opening', 'Opening.'], ['ending', 'Closing.']]) {
        CONVERSATION_REPOSITORY.upsertMessage(first, {
          who: 'owner', messageId, message, isAddedToHistory: true
        })
      }
    })
    const source = await request('GET', `/api/v1/sessions/${first}/text?limit=8`)
    expect(source.json().data.messages.map((message: { text: string }) => message.text)).toEqual(['Opening.'])
    const cursor = encodeURIComponent(source.json().data.nextCursor)
    const ending = await request('GET', `/api/v1/sessions/${first}/text?limit=8&cursor=${cursor}`)
    expect(ending.json().data.messages.map((message: { text: string }) => message.text)).toEqual(['Closing.'])
    expect(ending.json().data.nextCursor).toBeNull()
    expect((await request('GET', `/api/v1/sessions/${second}/text?cursor=${cursor}`)).statusCode).toBe(400)
    expect((await request('GET', `/api/v1/sessions/${first}/text?limit=0`)).statusCode).toBe(400)
    expect((await request('GET', '/api/v1/sessions/missing/text')).statusCode).toBe(404)
    expect(fixture.executions).toHaveLength(0)
    await runWithProfileContext({ profileName: profile }, async () => {
      CONVERSATION_REPOSITORY.upsertMessage(second, {
        who: 'owner', messageId: 'camera-source', message: 'A quiet note about the camera.', isAddedToHistory: true
      })
    })
    const matches = (await request('GET', '/api/v1/sessions/page?query=camera')).json()
    expect(matches.sessions.map((session: { id: string }) => session.id)).toEqual([first, second])
    expect(matches.search_matches).toEqual({ [second]: { excerpt: 'A quiet note about the camera.' } })
    expect((await request('GET', '/api/v1/sessions/page')).json()).not.toHaveProperty('search_matches')
    await request('DELETE', `/api/v1/sessions/${first}?compact=true`)
    expect((await request('GET', `/api/v1/sessions/${first}`)).statusCode).toBe(404)
  })

  it('reads only the requested invocation, bounds previews, and authorizes complete bodies within the profile', async () => {
    const id = await create()
    const other = await create()
    const text = 'result\n'.repeat(10_000)
    await runWithProfileContext({ profileName: profile }, async () => {
      CONVERSATION_REPOSITORY.upsertMessage(id, {
        who: 'leon', messageId: 'answer', message: 'Done', isAddedToHistory: true,
        agentResponseTrace: { id: 'trace', planSteps: [], toolCalls: [
          { id: 'one', name: 'test.lookup', status: 'success', input: { query: 'hello' }, output: text },
          { id: 'two', name: 'test.lookup', status: 'success', output: 'another tool result' }
        ] }
      })
    })
    const route = `/api/v1/sessions/${id}/messages/trace/tools/one`
    const preview = await request('GET', route)
    expect(preview.statusCode).toBe(200)
    expect(preview.json().output.truncated).toBe(true)
    expect(preview.body.length).toBeLessThan(20_000)
    expect(preview.body).not.toContain('another tool result')
    expect((await request('GET', `${route}?complete=true`)).json().output.text).toBe(text)
    expect((await request('GET', `${route}?complete=invalid`)).statusCode).toBe(400)
    expect((await request('GET', `/api/v1/sessions/${other}/messages/trace/tools/one`)).statusCode).toBe(404)
    const previousProfile = profile
    profile = randomUUID()
    try {
      expect((await request('GET', route)).statusCode).toBe(404)
    } finally {
      await runWithProfileContext({ profileName: profile }, async () => CONVERSATION_REPOSITORY.close())
      profile = previousProfile
    }
  })

  it('downloads session logs for recorded turns and rejects empty or unrelated selections', async () => {
    const session = await create()
    const id = randomUUID()
    const url = `/api/v1/sessions/${session}`
    await request('POST', `${url}/messages`, { id, query: 'A question' })
    await vi.waitFor(() => expect(fixture.executions).toHaveLength(1))
    fixture.executions[0]!.release()
    await vi.waitFor(async () => expect((await request('GET', url)).json().is_running).toBe(false))

    expect((await request('GET', `${url}/logs`)).json()).toMatchObject([{ id, message: 'A question' }])
    expect((await request('POST', `${url}/logs`, { turnIds: [] })).statusCode).toBe(400)
    expect((await request('POST', `${url}/logs`, { turnIds: [randomUUID()] })).statusCode).toBe(404)
    const download = await request('POST', `${url}/logs`, { turnIds: [id] })
    expect(download.statusCode).toBe(200)
    expect(download.headers['content-type']).toBe('application/gzip')

    const uploaded = await upload(
      session,
      'session-logs.tar.gz',
      'application/x-gzip',
      download.rawPayload
    )
    expect(uploaded.statusCode).toBe(201)
    const attachment = uploaded.json().attachment as Artifact
    expect(attachment.mime_type).toBe('application/gzip')
    expect((await request('GET', attachment.url)).rawPayload).toEqual(download.rawPayload)
  })

  it('pages query text separately from answers and rejects missing sessions and invalid budgets', async () => {
    const id = await create()
    const other = await create()
    await runWithProfileContext({ profileName: profile }, async () => {
      CONVERSATION_REPOSITORY.acceptCommand(id, randomUUID(), 'First query')
      CONVERSATION_REPOSITORY.upsertMessage(id, {
        who: 'leon', message: 'Answer', isAddedToHistory: true
      })
      CONVERSATION_REPOSITORY.acceptCommand(id, randomUUID(), 'Second query\nsecond line')
      CONVERSATION_REPOSITORY.acceptCommand(other, randomUUID(), 'Other session')
    })

    const page = await request('GET', `/api/v1/sessions/${id}/queries?limit=1`)
    expect(page.statusCode).toBe(200)
    expect(page.json().queries).toEqual([{
      messageId: expect.any(String), message: 'Second query\nsecond line'
    }])
    const older = await request('GET', `/api/v1/sessions/${id}/queries?before=${page.json().next_cursor}`)
    expect(older.json().queries.map((query: { message: string }) => query.message)).toEqual(['First query'])
    expect(older.json().next_cursor).toBeNull()
    expect((await request('GET', `/api/v1/sessions/${id}/queries?characters=1`)).json().queries).toEqual([])
    for (const query of ['limit=101', 'before=NaN', 'characters=0', `characters=${Number.MAX_SAFE_INTEGER + 1}`]) {
      expect((await request('GET', `/api/v1/sessions/${id}/queries?${query}`)).statusCode).toBe(400)
    }
    expect((await request('GET', '/api/v1/sessions/missing/queries')).statusCode).toBe(404)
    expect(fixture.executions).toHaveLength(0)
  })

  it('limits web and Desktop execution to the same direct local origin', async () => {
    vi.stubEnv('DISPLAY', ':1')
    const headers = { 'x-test-profile': profile, [TURN_CLIENT_TYPE_HEADER]: 'web',
      host: 'localhost:5366', origin: 'http://localhost:5366' }
    const desktop = { ...headers, [TURN_CLIENT_TYPE_HEADER]: 'desktop', [DEVICE_SELECTION_HEADER]: CORE_DEVICE_SELECTION }
    const cases = [
      { remoteAddress: '127.0.0.1', headers, expected: CORE_DEVICE_SELECTION },
      { remoteAddress: '127.0.0.1', headers: desktop, expected: CORE_DEVICE_SELECTION },
      { remoteAddress: '::1', headers: { ...desktop, host: '[::1]:5366', origin: 'http://[::1]:5366' }, expected: CORE_DEVICE_SELECTION },
      { remoteAddress: '127.0.0.1', headers: { ...desktop, forwarded: 'for=192.0.2.1' } },
      { remoteAddress: '127.0.0.1', headers: { ...desktop, origin: 'http://localhost:8444' } },
      { remoteAddress: '127.0.0.1', headers: { ...desktop, host: 'example.org', origin: 'http://example.org' } },
      { remoteAddress: '192.0.2.1', headers: desktop },
      { remoteAddress: '127.0.0.1', headers: { ...headers, 'x-forwarded-for': '192.0.2.1' } },
      { remoteAddress: '127.0.0.1', headers: { ...headers, origin: 'http://localhost:8444' } },
      { remoteAddress: '192.0.2.1', headers },
      { remoteAddress: '127.0.0.1', headers: { ...headers, [TURN_CLIENT_TYPE_HEADER]: 'desktop' } }
    ]
    try {
      for (const source of cases) {
        const session = await create()
        const response = await app.inject({
          method: 'POST', url: `/api/v1/sessions/${session}/messages`,
          headers: source.headers, remoteAddress: source.remoteAddress,
          payload: { id: randomUUID(), query: 'Use the computer.' }
        })
        expect(response.statusCode).toBe(202)
        await vi.waitFor(() => expect(fixture.executions.some((turn) => turn.session === session)).toBe(true))
        const turn = fixture.executions.find((entry) => entry.session === session)!
        expect(turn.device).toBe(source.expected)
        turn.release()
      }
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('keeps platform and artifact appearance with the originating client across concurrent turns', async () => {
    const sessions = [await create(), await create(), await create()]
    const sources = [
      { type: 'web', os: 'android' },
      { type: 'desktop', os: 'macos' },
      { type: 'custom device name', os: 'macOS 26.0' }
    ]
    const accents = ['#17A7B8', '#C62067', 'red; background: yellow']
    const modes = ['light', 'dark', 'system']
    const completed: CompletedOwnerTurn[] = []
    const stop = onCompletedOwnerTurn((turn) => {
      completed.push(turn)
    })

    try {
      const ids = sessions.map(() => randomUUID())
      const responses = await Promise.all(sessions.map((session, index) => app.inject({
        method: 'POST', url: `/api/v1/sessions/${session}/messages`,
        headers: {
          'x-test-profile': profile,
          [TURN_CLIENT_TYPE_HEADER]: sources[index]!.type,
          [TURN_CLIENT_OS_HEADER]: sources[index]!.os,
          [TURN_CLIENT_ACCENT_HEADER]: accents[index]!,
          [TURN_CLIENT_COLOR_SCHEME_HEADER]: modes[index]!
        },
        payload: { id: ids[index], query: `Message from client ${index}` }
      })))
      expect(responses.map(({ statusCode }) => statusCode)).toEqual([202, 202, 202])
      await vi.waitFor(() => expect(fixture.executions).toHaveLength(3))
      expect(sessions.map((session) => fixture.executions.find((turn) => turn.session === session)?.appearance))
        .toEqual([{ accentColor: '#17a7b8', colorScheme: 'light' }, { accentColor: '#c62067', colorScheme: 'dark' }, {}])
      for (const execution of fixture.executions) {
        execution.release()
      }
      await vi.waitFor(() => expect(completed).toHaveLength(3))
      expect(ids.map((id) => completed.find((turn) => turn.id === id)?.measurement.client)).toEqual([
        sources[0], sources[1], { type: 'unknown', os: 'unknown' }
      ])
    } finally {
      stop()
    }
  })

  it('runs different sessions concurrently, deduplicates delivery, and stops only the addressed session', async () => {
    const first = await create()
    const second = await create()
    const secondQuery = 'Second session: explain how concurrent conversations retain independent model settings, cancellation, and answer delivery without affecting each other.'
    await request('PATCH', `/api/v1/sessions/${first}/model`, { provider: 'openai', model: 'gpt-6.1-sol' })
    await request('PATCH', `/api/v1/sessions/${second}/model`, { provider: 'openai', model: 'gpt-6' })
    const id = randomUUID()
    expect((await request('POST', `/api/v1/sessions/${first}/messages`, { id, query: 'First' })).statusCode).toBe(202)
    expect((await request('POST', `/api/v1/sessions/${first}/messages`, { id, query: 'First' })).statusCode).toBe(202)
    expect((await request('POST', `/api/v1/sessions/${first}/messages`, { id, query: 'Different' })).statusCode).toBe(409)
    await request('POST', `/api/v1/sessions/${second}/messages`, { id: randomUUID(), query: secondQuery })
    await vi.waitFor(() => expect(fixture.executions).toHaveLength(2))
    expect(fixture.executions.find((execution) => execution.session === first)?.target).toBe('openai/gpt-6.1-sol')
    expect(fixture.executions.find((execution) => execution.session === second)?.target).toBe('openai/gpt-6')
    const list = (await request('GET', '/api/v1/sessions/page')).json().sessions as { id: string, status: string }[]
    expect(list.filter((session) => session.status === 'wip')).toHaveLength(2)
    await request('POST', `/api/v1/sessions/${first}/stop`)
    expect((await request('GET', `/api/v1/sessions/${first}`)).json().is_running).toBe(false)
    expect((await request('GET', `/api/v1/sessions/${second}`)).json().is_running).toBe(true)
    fixture.executions.find((execution) => execution.session === second)!.release()
    await vi.waitFor(async () => {
      const result = (await request('GET', `/api/v1/sessions/${second}`)).json()
      expect(result.is_running).toBe(false)
      expect(result.messages.filter((message: { who: string }) => message.who === 'leon'))
        .toEqual([expect.objectContaining({ message: `Done: ${secondQuery}` })])
    })
    const history = (await request('GET', `/api/v1/sessions/${first}`)).json()
    expect(history.messages.filter((message: { who: string }) => message.who === 'owner')).toHaveLength(1)
    expect(history.messages.some((message: { message: string }) => message.message.includes('Second'))).toBe(false)
    expect(vi.mocked(POST_TURN_MAINTENANCE_QUEUE.enqueue).mock.calls.map(([label]) => label)).toEqual([
      'turn memory observation', 'react self-model reflection'
    ])
    expect(vi.mocked(POST_TURN_MAINTENANCE_QUEUE.enqueueBatch).mock.calls[0]?.[0]).toBe('memory extraction')
    const background = vi.mocked(POST_TURN_MAINTENANCE_QUEUE.startConcurrent).mock.calls.find(([label]) => label === 'FYI generation')![1]
    await runWithProfileContext({ profileName: profile }, () => background())
    const enriched = (await request('GET', `/api/v1/sessions/${second}`)).json()
    expect(enriched.is_running).toBe(false)
    expect(enriched.messages.at(-1)).toMatchObject({ message: `Done: ${secondQuery}`, fyi: { kind: FyiKind.Fact } })
    await runWithProfileContext({ profileName: profile }, () => {
      const event = CONVERSATION_REPOSITORY.readEvents<ConversationEvent>(0).items.find((event) => event.type === 'fyi')
      expect(event).toMatchObject({ session_id: second, response_id: enriched.messages.at(-1).messageId })
    })
  })

  it('keeps hosted discovery scoped to the selected session when the registry is shared', async () => {
    const { default: ToolkitRegistry } = await import('@/core/tool-manager/toolkit-registry')

    await runWithProfileContext({ profileName: profile }, async () => {
      const registry = new ToolkitRegistry()
      const first = CONVERSATION_SESSION_MANAGER.createSession().id
      const second = CONVERSATION_SESSION_MANAGER.createSession().id

      await registry.load()
      await CONVERSATION_SESSION_MANAGER.setSessionModelFromProvider(first, 'openai', 'gpt-6.3-astra')
      await CONVERSATION_SESSION_MANAGER.setSessionModelFromProvider(second, 'groq', 'openai/gpt-oss-120b')

      const discover = (id: string): Promise<string[]> => CONVERSATION_SESSION_MANAGER.runWithSession(id, () => {
        const tools = registry.getFlattenedTools({ includeConnectionSetup: true })
        const hosted = tools.some((tool) => tool.toolkitId === 'search_web' && tool.toolId === 'hosted')
        const functions = registry.getToolFunctions('search_web', 'hosted', { forAgent: true })

        expect(hosted).toBe(Boolean(functions))

        return Object.keys(functions ?? {})
      })

      const supported = await discover(first)
      expect(supported).toEqual(expect.arrayContaining(['searchWeb', 'fetchUrl', 'searchOpenAI']))
      expect(supported).not.toContain('searchAnthropic')
      expect(await discover(second)).toEqual([])
      expect(await discover(first)).toEqual(supported)
    })
  })

  it('recognizes OpenRouter browser sign-in without disclosing the dedicated key', async () => {
    const key = 'fixture-router-secret'
    const root = path.join(fixture.root, profile)
    const file = path.join(root, '.env')

    await fs.mkdir(root, { recursive: true })
    await fs.writeFile(file, 'LEON_OPENROUTER_API_KEY=fallback-key\n')
    await runWithProfileContext({ profileName: profile }, async () => {
      const binding = await MODEL_ACCOUNT_STORE.save({
        provider: 'openrouter.fixture', auth_type: 'api_key', account_label: 'OpenRouter (account sign-in)',
        credentials: { auth_kind: 'openrouter', api_key: key, model: 'fixture' }
      })
      await connectModelAccount(binding.provider)
    })

    const catalog = await request('GET', '/api/v1/sessions/models')
    expect(catalog.body).not.toContain(key)
    expect(catalog.json().providers.find((item: { id: string }) => item.id === 'openrouter'))
      .toMatchObject({ connected: true, subscription: true, environment: true })

    const beforeReset = await fs.readFile(file, 'utf8')
    expect((await request('DELETE', '/api/v1/model-providers/openrouter')).statusCode).toBe(200)
    const after = (await request('GET', '/api/v1/sessions/models')).json()
    expect(after.providers.find((item: { id: string }) => item.id === 'openrouter'))
      .toMatchObject({ connected: false, managed: false, environment: false })
    // The account store also keeps its encryption key in this file.
    const afterReset = await fs.readFile(file, 'utf8')
    expect(dotenv.parse(afterReset)).toEqual({
      ...dotenv.parse(beforeReset), LEON_OPENROUTER_API_KEY: ''
    })
  })

  it('preserves a variable shared by two providers on reset', async () => {
    const root = path.join(fixture.root, profile)
    const file = path.join(root, '.env')
    const source = 'LEON_OPENAI_API_KEY=shared-key\n'

    await fs.mkdir(root, { recursive: true })
    await fs.writeFile(file, source)
    await fs.writeFile(path.join(root, 'config.yml'),
      'llm: { providers: { anthropic: { api_key: { env: LEON_OPENAI_API_KEY } } } }\n')

    expect((await request('DELETE', '/api/v1/model-providers/anthropic')).statusCode).toBe(409)
    expect(await fs.readFile(file, 'utf8')).toBe(source)
  })

  it('clears only the selected provider key from the profile environment', async () => {
    const root = path.join(fixture.root, profile)
    const file = path.join(root, '.env')
    const other = '# Keep this comment\nOTHER_KEY=untouched\n'
    const models = '/api/v1/sessions/models'

    await fs.mkdir(root, { recursive: true })
    await fs.writeFile(file, other + 'export LEON_ANTHROPIC_API_KEY=fixture-anthropic-key\n')
    const provider = (await request('GET', models)).json().providers[0]
    const choice = { provider: provider.id, model: provider.models[0].model }
    expect(provider).toMatchObject({ id: 'anthropic', connected: true })

    expect((await request('DELETE', '/api/v1/model-providers/anthropic')).statusCode).toBe(200)
    const disconnected = await request('GET', models)
    expect(disconnected.body).not.toContain('fixture-anthropic-key')
    expect(disconnected.json().providers.find((item: { id: string }) => item.id === 'anthropic'))
      .toMatchObject({ connected: false, environment: false })
    expect((await request('PATCH', models, choice)).statusCode).toBe(409)
    const afterReset = await fs.readFile(file, 'utf8')

    // Preserve unrelated lines verbatim while allowing the reset marker on the cleared key.
    expect(afterReset.startsWith(other)).toBe(true)
    expect(dotenv.parse(afterReset)).toEqual({
      ...dotenv.parse(other), LEON_ANTHROPIC_API_KEY: ''
    })
  })

  it('keeps account connections and model defaults independent within a profile', async () => {
    const models = '/api/v1/sessions/models'
    const connections = '/api/v1/model-providers'
    const key = 'fixture-secret'
    const root = path.join(fixture.root, profile)

    await fs.mkdir(root, { recursive: true })
    await fs.writeFile(path.join(root, '.env'), 'LEON_ANTHROPIC_API_KEY=fixture-environment-key\n')
    const before = (await request('GET', models)).json()
    const model = before.providers.find((item: { id: string }) => item.id === 'openai').models[0].model
    const choice = { provider: 'openai', model, reasoning: 'high', speed: 'fast' }

    expect(before.providers[0]).toMatchObject({ id: 'anthropic', connected: true, environment: true })
    expect((await request('PATCH', models, choice)).statusCode).toBe(409)
    expect((await request('POST', connections, { action: 'meet' })).statusCode).toBe(400)
    expect((await request('GET', '/api/v1/onboarding')).statusCode).toBe(404)
    const check = vi.spyOn(modelCheck, 'checkModelKey').mockResolvedValue(null)
    try {
      const result = await request('POST', connections, { action: 'key', provider: 'openai', model, key })
      expect(result.statusCode, result.body).toBe(200)
    } finally {
      check.mockRestore()
    }
    const connected = await request('GET', models)
    expect(connected.body).not.toContain(key)
    expect(connected.body).not.toContain('fixture-environment-key')
    expect(connected.json().providers[0]).toMatchObject({ id: 'openai', connected: true, managed: true, subscription: false })
    expect(connected.json().selection).toEqual(before.selection)
    expect((await request('PATCH', models, choice)).statusCode).toBe(200)
    expect((await request('GET', models)).json().selection).toMatchObject({
      provider: 'openai', model, settings: { reasoning: 'high', speed: 'fast' }
    })
    expect((await request('DELETE', connections + '/openai')).statusCode).toBe(409)
    const anthropic = before.providers[0].models[0].model
    expect((await request('PATCH', models, { provider: 'anthropic', model: anthropic })).statusCode).toBe(200)
    expect((await request('DELETE', connections + '/openai')).statusCode).toBe(200)
    const after = (await request('GET', models)).json()
    expect(after.providers.find((item: { id: string }) => item.id === 'openai').connected).toBe(false)
    expect(after.selection.provider).toBe('anthropic')
  })

  it('validates model capabilities and preserves settings per session', async () => {
    const id = await create()
    const catalog = (await request('GET', '/api/v1/sessions/models')).json()
    const provider = catalog.providers.find((item: { id: string }) => item.id === 'openai')
    const model = provider.models[0]
    const response = await request('PATCH', `/api/v1/sessions/${id}/model`, {
      provider: provider.id, model: model.model, reasoning: 'high', speed: 'fast'
    })
    expect(response.statusCode).toBe(200)
    expect(response.json().selection.settings).toEqual({ reasoning: 'high', speed: 'fast' })
    const other = await create()
    expect((await request('GET', `/api/v1/sessions/${other}`)).json().session.modelSettings).toBeUndefined()
    const unsupported = catalog.providers.find((item: { models: { speed: string[] }[] }) =>
      item.models.some((candidate) => !candidate.speed.includes('fast')))
    const unsupportedModel = unsupported.models.find((item: { speed: string[] }) => !item.speed.includes('fast'))
    expect((await request('PATCH', `/api/v1/sessions/${id}/model`, {
      provider: unsupported.id, model: unsupportedModel.model, speed: 'fast'
    })).statusCode).toBe(400)
    expect((await request('GET', `/api/v1/sessions/${id}`)).json().selection.settings.speed).toBe('fast')
  })

  it('saves llama.cpp settings per profile and clears automatic limits without replacing credentials', async () => {
    const endpoint = '/api/v1/model-providers/llamacpp'
    const root = path.join(fixture.root, profile)
    const file = path.join(root, 'config.yml')
    const defaults = { base_url: 'http://127.0.0.1:8080/v1', vision_enabled: true, kv_cache_type: 'q8_0' }
    const settings = {
      base_url: 'http://localhost:8090/v1', vision_enabled: false, kv_cache_type: 'q4_0',
      context_size: 32_768, memory_reserve_mib: 1_024
    }

    await fs.mkdir(root, { recursive: true })
    await fs.writeFile(file, 'llm:\n  providers:\n    llamacpp:\n      # Local credential\n      api_key: { env: LOCAL_KEY }\n')
    expect((await request('GET', endpoint)).json()).toEqual(defaults)
    expect((await request('PUT', endpoint, settings)).json()).toEqual(settings)
    expect((await request('GET', endpoint)).json()).toEqual(settings)

    for (const invalid of [
      { context_size: 0 }, { memory_reserve_mib: 1.5 }, { kv_cache_type: 'unsupported' },
      { base_url: 'file:///models' }, { base_url: 'http://user:key@localhost' }, { base_url: 'http://0.0.0.0:8080' }
    ]) {
      expect((await request('PUT', endpoint, { ...defaults, ...invalid })).statusCode).toBe(400)
    }
    expect((await request('GET', endpoint)).json()).toEqual(settings)
    const original = profile
    profile = randomUUID()
    expect((await request('GET', endpoint)).json()).toEqual(defaults)
    profile = original

    expect((await request('PUT', endpoint, defaults)).json()).toEqual(defaults)
    const saved = await fs.readFile(file, 'utf8')
    expect(saved).toContain('# Local credential')
    expect(saved).toContain('LOCAL_KEY')
    expect(saved).not.toContain('context_size')
    expect(saved).not.toContain('memory_reserve_mib')

    profile = randomUUID()
    const other = path.join(fixture.root, profile)
    await fs.mkdir(other, { recursive: true })
    await fs.writeFile(path.join(other, 'config.yml'),
      'llm: { providers: { llamacpp: { base_url: "http://user:key@localhost:8080/v1" } } }\n')
    expect((await request('GET', endpoint)).json().base_url).toBe('')
  })

  it('lists installed llama.cpp files and scopes the selected default to one profile', async () => {
    const directory = path.join(fixture.root, 'models')
    const url = '/api/v1/sessions/models'
    const provider = 'llamacpp'
    const first = 'A.gguf'
    const second = 'B.gguf'
    const choose = (model: string): ReturnType<typeof request> => {
      return request('PATCH', url, { provider, model })
    }

    await fs.mkdir(directory)
    await fs.writeFile(path.join(directory, first), 'first')
    await fs.writeFile(path.join(directory, second), 'second')
    const initial = (await request('GET', url)).json()
    expect(initial.providers[0]).toMatchObject({
      id: provider, modelDirectory: directory,
      models: [{ model: first, sizeBytes: Buffer.byteLength('first') }, { model: second, sizeBytes: Buffer.byteLength('second') }]
    })
    expect((await choose(first)).json().selection).toMatchObject({ provider, model: first })
    expect((await choose(second)).json().selection).toMatchObject({ provider, model: second })

    const original = profile
    profile = randomUUID()
    expect((await request('GET', url)).json().selection).toEqual(initial.selection)
    profile = original


    await fs.unlink(path.join(directory, first))
    expect((await choose(first)).statusCode).toBe(409)
    expect((await request('GET', url)).json().providers[0].models).toMatchObject([{ model: second }])
    expect((await request('GET', url)).json().selection).toMatchObject({ provider, model: second })
  })

  it('saves supported local reasoning settings for the next turn', async () => {
    const modelDirectory = path.join(fixture.root, 'models')
    const ornith = 'Ornith-1.5-9B-Q6_K.gguf'
    const glimmer = 'Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf'
    const qwenDirectory = 'Qwen4-35B-A3B-UD-Q5_K_M'
    const qwenShards = ['00001', '00002'].map((number) => `${qwenDirectory}-${number}-of-00002.gguf`)
    const qwen = `${qwenDirectory}/${qwenShards[0]}`

    await fs.mkdir(path.join(modelDirectory, qwenDirectory), { recursive: true })
    await fs.writeFile(path.join(modelDirectory, ornith), 'weights')
    await fs.writeFile(path.join(modelDirectory, glimmer), 'weights')
    for (const shard of qwenShards) {
      await fs.writeFile(path.join(modelDirectory, qwenDirectory, shard), 'weights')
    }
    await fs.writeFile(path.join(modelDirectory, `${qwen}.manifest.json`), JSON.stringify({
      shards: qwenShards.map((fileName) => ({ fileName, sizeBytes: Buffer.byteLength('weights') }))
    }))

    const catalog = (await request('GET', '/api/v1/sessions/models')).json()
    const local = catalog.providers.find((provider: { id: string }) => provider.id === 'llamacpp')
    expect(local.models).toEqual(expect.arrayContaining([
      expect.objectContaining({
        model: ornith, reasoning: ['auto', 'on', 'none'], defaultReasoningEffort: 'on', speed: ['auto']
      }),
      expect.objectContaining({
        model: glimmer, reasoning: ['auto', 'low', 'medium', 'high', 'xhigh'], defaultReasoningEffort: 'high'
      }),
      expect.objectContaining({
        model: qwen, sizeBytes: qwenShards.length * Buffer.byteLength('weights'), reasoning: ['auto', 'low', 'high', 'xhigh', 'none'], defaultReasoningEffort: 'high', speed: ['auto']
      })
    ]))

    const id = await create()
    const endpoint = `/api/v1/sessions/${id}/model`
    const setModel = (model: string, reasoning: string, speed = 'auto'): ReturnType<typeof request> =>
      request('PATCH', endpoint, { provider: 'llamacpp', model, reasoning, speed })

    expect((await setModel(ornith, 'low')).statusCode).toBe(400)
    expect((await setModel(ornith, 'none')).json().selection.settings.reasoning).toBe('none')
    expect((await setModel(qwen, 'xhigh', 'fast')).statusCode).toBe(400)
    expect((await setModel(qwen, 'xhigh')).statusCode).toBe(200)
    await runWithProfileContext({ profileName: profile }, () =>
      CONVERSATION_SESSION_MANAGER.runWithSession(id, () => {
        const target = CONFIG_STATE.getModelState().getAgentTarget()
        expect(CONFIG_STATE.getModelSettingsState().getSettings(target)).toEqual({ reasoning: 'xhigh', speed: 'auto' })
      }))
    expect((await setModel(qwen, 'auto')).json().selection.settings.reasoning).toBe('auto')
    expect((await setModel(glimmer, 'none')).statusCode).toBe(400)
    expect((await setModel(glimmer, 'medium')).json().selection.settings.reasoning).toBe('medium')
  })

  it('streams viewed-session details and offscreen status without leaking other answers', async () => {
    const first = await create()
    const second = await create()
    const address = await app.listen({ port: 0, host: '127.0.0.1' })
    const controller = new AbortController()
    const response = await fetch(`${address}/api/v1/sessions/events?session_id=${first}&after=0`, {
      headers: { 'x-test-profile': profile }, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)])
    })
    expect(response.headers.get('content-type')).toBe('text/event-stream')
    const reader = response.body!.getReader()
    const received = (async (): Promise<string> => {
      let text = ''
      while (!text.includes('Done: First')) {
        const chunk = await reader.read()
        if (chunk.done) {
          break
        }
        text += new TextDecoder().decode(chunk.value)
      }

      return text
    })()
    try {
      await request('POST', `/api/v1/sessions/${first}/messages`, { id: randomUUID(), query: 'First' })
      await request('POST', `/api/v1/sessions/${second}/messages`, { id: randomUUID(), query: 'Second' })
      await vi.waitFor(() => expect(fixture.executions).toHaveLength(2))
      fixture.executions.find((execution) => execution.session === second)!.release()
      await vi.waitFor(async () => expect((await request('GET', `/api/v1/sessions/${second}`)).json().is_running).toBe(false))
      fixture.executions.find((execution) => execution.session === first)!.release()
      const text = await received
      expect(text).toContain('Public reasoning')
      expect(text).toContain(second)
      expect(text).not.toContain('Done: Second')
    } finally {
      controller.abort()
      await reader.cancel().catch(() => undefined)
    }
  })

  it('captures a model/settings snapshot before work is queued', async () => {
    await runWithProfileContext({ profileName: profile }, async () => {
      const id = CONVERSATION_SESSION_MANAGER.createSession().id
      const provider = 'openai'
      const model = 'gpt-6.1-sol'
      await CONVERSATION_SESSION_MANAGER.setSessionModelFromProvider(id, provider, model)
      CONVERSATION_SESSION_MANAGER.updateSession(id, {
        modelSettings: { [`${provider}/${model}`]: { reasoning: 'high', speed: 'fast' } }
      })
      let release!: () => void
      const gate = new Promise<void>((resolve) => { release = resolve })
      const operation = CONVERSATION_SESSION_MANAGER.runWithSession(id, async () => {
        await gate
        const target = CONFIG_STATE.getModelState().getAgentTarget()
        expect(target.model).toBe(model)
        expect(CONFIG_STATE.getModelSettingsState().getSettings(target)).toEqual({ reasoning: 'high', speed: 'fast' })
      })
      CONVERSATION_SESSION_MANAGER.updateSession(id, { modelTarget: 'openai/gpt-6', modelSettings: {} })
      release()
      await operation
    })
  })

  it('keeps optimistic and streamed feed identity stable across acknowledgements and retries', () => {
    const messages: ConversationRecord[] = [
      { who: 'owner', messageId: 'request', message: 'Hello', sentAt: 10, isAddedToHistory: true },
      { who: 'leon', messageId: 'request:leon', message: '', sentAt: 10, isAddedToHistory: false }
    ]
    const event: ConversationEvent = {
      sequence: 1, type: 'owner_message', session_id: 'session', turn_id: 'request', response_id: null,
      created_at: 20, data: { message: { ...messages[0], sentAt: 20 } }
    }
    const acknowledged = applyConversationEvent(messages, event).sort((left, right) => left.sentAt - right.sentAt)
    expect(acknowledged.map((record) => record.who)).toEqual(['owner', 'leon'])
    const ownerEntry = toFeedEntry(acknowledged[0]!, true)
    const streamed = applyConversationEvent(acknowledged, {
      ...event, sequence: 2, type: 'text_stream', response_id: 'request:leon', data: { kind: 'answer', token: 'Hello!', generationId: 'draft' }
    })
    expect(toFeedEntry(streamed[0]!, true)).toBe(ownerEntry)
    const final = applyConversationEvent(streamed, {
      ...event, sequence: 3, type: 'final_answer', response_id: 'request:leon', data: { content: 'Accepted answer', artifacts: [] }
    })
    const lateReset = applyConversationEvent(final, {
      ...event, sequence: 4, type: 'text_stream', response_id: 'request:leon', data: { kind: 'answer', token: '', reset: true, generationId: 'draft' }
    })
    expect(lateReset).toBe(final)
    expect(lateReset.at(-1)?.message).toBe('Accepted answer')
  })

  it('does not start queued background work after the owning session is deleted', async () => {
    await runWithProfileContext({ profileName: profile }, async () => {
      const session = CONVERSATION_SESSION_MANAGER.createSession()
      let release!: () => void
      const gate = new Promise<void>((resolve) => { release = resolve })
      const first = CONVERSATION_SESSION_MANAGER.runWithSession(session.id, () => gate)
      const queued = vi.fn()
      const second = CONVERSATION_SESSION_MANAGER.runWithSession(session.id, queued)
      const rejected = expect(second).rejects.toThrow('does not exist')
      CONVERSATION_SESSION_MANAGER.deleteSession(session.id)
      release()
      await first.catch(() => undefined)
      await rejected
      expect(queued).not.toHaveBeenCalled()
      expect(CONVERSATION_REPOSITORY.readSession(session.id)).toBeNull()
    })
  })

  it('adopts unfinished task checkpoints into their session and removes them with the conversation', async () => {
    await runWithProfileContext({ profileName: profile }, async () => {
      const session = CONVERSATION_SESSION_MANAGER.createSession()
      const state = createAgentLoopContinuationState({
        originalInput: 'Report the saved receipt.', clarificationQuestion: 'Model unavailable.',
        planWidgetId: 'receipt-plan', activeSkillId: null, loadedToolkitIds: [],
        trackedSteps: [{ label: 'Report receipt', status: 'in_progress' }],
        executionHistory: [{ function: 'receipt.save', status: 'success', observation: 'Receipt: release-42.' }],
        transcript: [{ role: 'user', content: 'Report the saved receipt.' }]
      })
      const legacy = new ContextStateStore<AgentLoopContinuationState | null>(
        `.agent-loop-continuation-state.json--${session.id}`, null
      )
      legacy.save(state)
      const checkpointPath = path.join(fixture.root, profile, 'sessions', session.id, '.agent-loop-continuation-state.json')

      await runWithConversationSession({ sessionId: session.id }, async () => {
        const first = new AgentSessionState().getContinuationStore()
        expect(first.load()).toEqual(state)
        expect(legacy.load()).toBeNull()
        expect(new AgentSessionState().getContinuationStore().load()).toEqual(state)
        expect(JSON.parse(await fs.readFile(checkpointPath, 'utf8'))).toEqual(state)
      })

      CONVERSATION_SESSION_MANAGER.deleteSession(session.id)
      await expect(fs.access(checkpointPath)).rejects.toMatchObject({ code: 'ENOENT' })
    })
  })

  it('preserves the last checkpoint when publishing a replacement fails', async () => {
    const store = new ContextStateStore('checkpoint.json', { receipt: '' }, fixture.root)
    store.save({ receipt: 'release-42' })
    const rename = vi.spyOn(syncFs, 'renameSync').mockImplementationOnce(() => {
      throw new Error('Storage unavailable')
    })

    try {
      store.save({ receipt: 'release-43' })
      expect(store.load()).toEqual({ receipt: 'release-42' })
      expect(await fs.readdir(fixture.root)).toEqual(['checkpoint.json'])
    } finally {
      rename.mockRestore()
    }

    store.save({ receipt: 'release-43' })
    expect(store.load()).toEqual({ receipt: 'release-43' })
  })
})
