import { MemoryActivityAction } from '@/core/llm-manager/memory-activity-contract'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CONVERSATION_LOGGER } from '@/core'
import NLU from '@/core/nlp/nlu/nlu'
import { ConversationRepository } from '@/core/session-manager/conversation-repository'

const mocks = vi.hoisted(() => ({
  archiveRoot: '',
  archives: new Map<string, ConversationRepository>(),
  connectionRegistry: {
    getConnectionTools: vi.fn(),
    getConnectionTool: vi.fn()
  },
  activeProfile: 'startup-profile',
  activeSessionId: 'active-session',
  nextSessionId: 0,
  sessions: new Map<string, Set<string>>(),
  agentDutyParams: [] as Array<Record<string, unknown>>,
  executeAgent: vi.fn(),
  controlledPrompt: vi.fn(),
  controlledDutyOutputs: [] as Array<Array<Record<string, unknown>>>,
  agentDutyResult: {
    output: 'Acknowledged.',
    data: {
      finalIntent: 'answer',
      executionHistory: []
    }
  } as Record<string, unknown>,
  skillActions: [] as Array<Record<string, unknown>>,
  maintenanceTasks: [] as Array<{ label: string, task: () => unknown }>,
  ownerProfileSyncCalls: [] as Array<{
    userMessage: string
    assistantMessage: string
    toolExecutions: Array<Record<string, unknown>>
  }>,
  skillAnswer: 'Done — I’ve applied that.',
  nluProcessResult: {
    context: {
      utterances: [],
      actionArguments: [],
      entities: []
    },
    new: {
      utterance: '',
      actionArguments: {}
    },
    skillName: '',
    actionName: ''
  } as Record<string, unknown>,
  persistedMessages: [] as Array<{
    profileId: string
    sessionId: string
    who: string
    message: string
    sentAt: number
    messageId?: string
    llmMetrics?: Record<string, unknown>
    widget?: Record<string, unknown>
    isAddedToHistory?: boolean
  }>
}))

vi.mock('@/core/session-manager/conversation-repository', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/core/session-manager/conversation-repository')>()

  return {
    ...actual,
    CONVERSATION_REPOSITORY: new Proxy({} as ConversationRepository, {
      get: (_target, property): unknown => {
        let repository = mocks.archives.get(mocks.activeProfile)
        if (!repository) {
          repository = new actual.ConversationRepository(path.join(mocks.archiveRoot, mocks.activeProfile))
          mocks.archives.set(mocks.activeProfile, repository)
        }
        const value = Reflect.get(repository, property)

        return typeof value === 'function' ? value.bind(repository) : value
      }
    })
  }
})

function getProfileSessions(): Set<string> {
  let sessions = mocks.sessions.get(mocks.activeProfile)

  if (!sessions) {
    sessions = new Set<string>()
    mocks.sessions.set(mocks.activeProfile, sessions)
  }

  return sessions
}

vi.mock('@/core', () => ({
  EXPERIENCE_MANAGER: { observeTurn: vi.fn(async () => undefined) },
  MEMORY_MANAGER: {
    observeTurn: vi.fn(async () => undefined),
    saveMemoryCandidatesFromTurns: vi.fn(async (turns: unknown[]) => turns.map(() => 0))
  },
  SELF_MODEL_MANAGER: { observeTurn: vi.fn(async () => undefined) },
  TOOLKIT_REGISTRY: mocks.connectionRegistry,
  BRAIN: {
    isMuted: false,
    talk: vi.fn(async () => undefined),
    runSkillAction: vi.fn(async (nluProcessResult: Record<string, unknown>) => {
      mocks.skillActions.push(structuredClone(nluProcessResult))
      return {
        lastOutputFromSkill: {
          answer: mocks.skillAnswer
        }
      }
    })
  },
  CONVERSATION_LOGGER: {
    loadAll: vi.fn(async (params?: { sessionId?: string }) =>
      CONVERSATION_LOGGER.load({ ...params, nbOfLogsToLoad: Number.MAX_SAFE_INTEGER })
    ),
    load: vi.fn(
      async (params?: { sessionId?: string, nbOfLogsToLoad?: number }) =>
        mocks.persistedMessages
          .filter(
            (message) =>
              message.profileId === mocks.activeProfile &&
              message.sessionId === (params?.sessionId || mocks.activeSessionId)
          )
          .slice(-(params?.nbOfLogsToLoad || mocks.persistedMessages.length))
          .map((message) => ({
            who: message.who,
            message: message.message,
            sentAt: message.sentAt,
            isAddedToHistory: message.isAddedToHistory ?? true,
            ...(message.widget ? { widget: message.widget } : {}),
            ...(message.messageId ? { messageId: message.messageId } : {}),
            ...(message.llmMetrics ? { llmMetrics: message.llmMetrics } : {})
          }))
    ),
    upsert: vi.fn(
      async (
        record: {
          who: string
          message: string
          messageId?: string
          llmMetrics?: Record<string, unknown>
          widget?: Record<string, unknown>
          isAddedToHistory?: boolean
        },
        params: { sessionId: string }
      ) => {
        mocks.persistedMessages.push({
          profileId: mocks.activeProfile,
          sessionId: params.sessionId,
          who: record.who,
          message: record.message,
          sentAt: mocks.persistedMessages.length + 1,
          ...(record.widget ? { widget: record.widget } : {}),
          ...(record.isAddedToHistory === false ? { isAddedToHistory: false } : {}),
          ...(record.messageId ? { messageId: record.messageId } : {}),
          ...(record.llmMetrics ? { llmMetrics: record.llmMetrics } : {})
        })
      }
    )
  },
  LLM_MANAGER: {
    isLLMEnabled: true,
    coreLLMDuties: { 'action-calling': { temperature: 0 } }
  },
  LLM_PROVIDER: {
    prompt: mocks.controlledPrompt,
    runForegroundTurn: <T>(execute: () => Promise<T>): Promise<T> => execute()
  },
  NLU: {
    get nluProcessResult(): Record<string, unknown> {
      return mocks.nluProcessResult
    },
    set nluProcessResult(value: Record<string, unknown>) {
      mocks.nluProcessResult = value
    }
  },
  POST_TURN_MAINTENANCE_QUEUE: {
    enqueueIfNeeded: vi.fn(),
    enqueueBatch: vi.fn((label: string, item: unknown, _maxItems: number, execute: (items: unknown[]) => unknown) => {
      const task = (): unknown => execute([item])
      mocks.maintenanceTasks.push({ label, task })
      void task()
    }),
    startConcurrent: vi.fn((label: string, task: () => unknown) => {
      mocks.maintenanceTasks.push({ label, task })
      void task()
    }),
    enqueue: vi.fn((label: string, task: () => unknown) => {
      mocks.maintenanceTasks.push({ label, task })
      void task()
    })
  }
}))

vi.mock('@/core/context-manager/owner-profile-sync', () => ({
  syncOwnerProfileFromTurn: vi.fn(async (
    userMessage: string,
    assistantMessage: string,
    toolExecutions: Array<Record<string, unknown>>
  ) => {
    mocks.ownerProfileSyncCalls.push({
      userMessage,
      assistantMessage,
      toolExecutions
    })

    return { profileChanged: true, contextChanged: true, outcome: 'completed' }
  })
}))

vi.mock('@/core/profile-runtime/profile-context', () => ({
  getActiveProfileName: (): string => mocks.activeProfile,
  runWithProfileContext: <T>(
    context: { profileName: string },
    callback: () => T
  ): T => {
    const previousProfile = mocks.activeProfile
    mocks.activeProfile = context.profileName

    try {
      const result = callback()
      if (result instanceof Promise) {
        return result.finally(() => {
          mocks.activeProfile = previousProfile
        }) as T
      }
      mocks.activeProfile = previousProfile

      return result
    } catch (error) {
      mocks.activeProfile = previousProfile
      throw error
    }
  }
}))

vi.mock('@/core/profile-runtime/initialize-profile-runtime', () => ({
  ensureActiveProfileRuntime: vi.fn(async () => undefined)
}))

vi.mock('@/core/session-manager', () => ({
  CONVERSATION_SESSION_MANAGER: {
    getSession: (sessionId: string): { id: string, isTitleGenerated: boolean, messageCount: number } | null =>
      getProfileSessions().has(sessionId) ? { id: sessionId, isTitleGenerated: false, messageCount: 0 } : null,
    createSession: (): { id: string } => {
      const id = `session-${++mocks.nextSessionId}`
      getProfileSessions().add(id)

      return { id }
    },
    getActiveSessionId: (): string =>
      [...getProfileSessions()][0] || 'active-session',
    getCurrentSessionId: (): string => mocks.activeSessionId,
    listSessions: (): Array<Record<string, unknown>> =>
      [...getProfileSessions()].map((id, index) => ({
        id,
        title: `Session ${index + 1}`,
        isTitleGenerated: true,
        isPinned: index === 0,
        createdAt: index + 1,
        updatedAt: index + 2,
        lastMessageAt: index + 2,
        messageCount: 2,
        modelTarget: null
      })),
    runWithSession: async <T>(
      sessionId: string,
      callback: () => Promise<T>
    ): Promise<T> => {
      const previousSessionId = mocks.activeSessionId
      mocks.activeSessionId = sessionId

      try {
        return await callback()
      } finally {
        mocks.activeSessionId = previousSessionId
      }
    },
    maybeSetFallbackTitle: vi.fn(),
    generateTitleFromFirstMessage: vi.fn(async () => undefined)
  }
}))

vi.mock('@/helpers/skill-domain-helper', () => ({
  SkillDomainHelper: {
    getNewSkillConfig: vi.fn(async () => ({
      actions: {
        start_timer: {
          type: 'logic',
          description: 'Start a timer.',
          parameters: {
            duration_minutes: { type: 'number', description: 'Duration.' }
          }
        },
        fallback_to_agent: {
          type: 'logic',
          description: 'Continue in agent mode.',
          parameters: {}
        }
      }
    }))
  }
}))

vi.mock('@/core/nlp/nlu/nlu-process-result-updater', () => ({
  DEFAULT_NLU_PROCESS_RESULT: {
    context: {
      utterances: [],
      actionArguments: [],
      entities: []
    },
    new: {
      utterance: '',
      actionArguments: {}
    },
    skillName: '',
    actionName: ''
  },
  NLUProcessResultUpdater: {
    update: vi.fn(async (update: Record<string, unknown>) => {
      mocks.nluProcessResult = {
        ...mocks.nluProcessResult,
        ...update,
        new: {
          ...(mocks.nluProcessResult['new'] as Record<string, unknown>),
          ...((update['new'] as Record<string, unknown> | undefined) || {})
        }
      }
    })
  }
}))

vi.mock('@/core/llm-manager/llm-duties/react-llm-duty', () => ({
  ReActLLMDuty: class {
    constructor(params: Record<string, unknown>) {
      mocks.agentDutyParams.push(params)
    }

    async init(): Promise<void> {}

    async execute(): Promise<Record<string, unknown>> {
      await mocks.executeAgent()
      return structuredClone(mocks.agentDutyResult)
    }
  }
}))

import {
  appendConversationMessage,
  getConversationHistory,
  listConversationSessions,
  publishConversationEvent,
  runAgent,
  runControlledSkill,
  subscribeAgentEvents
} from '@/core/http-server/http-plugins/leon-services'
import { getConnectionCatalog } from '@/core/connections/connection-catalog'
import { handleConnectionSetup } from '@/core/connections/connection-setup'
import { CONNECTION_STORE, OAUTH_APPLICATION_STORE, ConnectionStatus } from '@/core/connections/connection-store'
import * as connectionService from '@/core/connections/connection-service'
import { ToolSettings } from '@/core/tool-manager/tool-settings'
import { CONNECTION_PREVIEWS } from '../../fixtures/connections'
import { ConnectionSetupActionId as SetupAction, ConnectionSetupStep as SetupStep } from '../../../aurora/src/contracts/connection-setup'
import { publishAgentEvent } from '@/core/http-server/http-plugins/leon-services/agent-event-channel'
import { ToolCatalog } from '@/core/tool-manager/catalog/catalog'

function installConnectionFixture(): void {
  vi.spyOn(ToolCatalog.prototype, 'list').mockResolvedValue([{
    id: 'productivity_collaboration.ticktick', name: 'TickTick', description: 'Manage tasks.',
    iconName: 'checkbox-circle-line', kind: 'native', installed: true, enabled: true,
    connected: false, canConnect: true
  }])
}

it('overrides only declared setup display values without mutating tool defaults', async () => {
  const tool = {
    toolkit_id: 'test', tool_id: 'connection', name: 'Test',
    connection: { methods: { api_key: {
      settings: { access_token: null },
      setup: { instructions: ['Connect your account.'], values: { 'App name': 'Leon AI' } }
    } } }
  }
  mocks.connectionRegistry.getConnectionTools.mockReturnValue([tool])
  mocks.connectionRegistry.getConnectionTool.mockReturnValue(tool)

  const overridden = (await getConnectionCatalog({
    origin: 'http://localhost', apiVersion: 'v1',
    setup_values: { 'App name': 'Example Assistant', access_token: 'ignored' }
  }))[0]!.methods[0]!
  expect(overridden.setup?.values).toEqual({ 'App name': 'Example Assistant' })
  expect(overridden.settings).toEqual({ access_token: null })
  expect((await getConnectionCatalog())[0]!.methods[0]!.setup?.values).toEqual({ 'App name': 'Leon AI' })
})

describe('HTTP plugin Leon services', () => {
  it.each([
    { name: 'new OAuth application', oauth: true, configured: false, expected: 'oauth', action: SetupAction.Credentials },
    { name: 'configured OAuth application', oauth: true, configured: true, expected: 'oauth', action: SetupAction.Connect },
    { name: 'token-only tool', oauth: false, configured: false, expected: 'api_key', action: SetupAction.Credentials }
  ])('offers one recommended path for a $name', async ({ oauth, configured, expected, action }) => {
    installConnectionFixture()
    const preview = CONNECTION_PREVIEWS['connection-ticktick']!
    const tool = {
      toolkit_id: 'productivity_collaboration', tool_id: 'ticktick', name: preview.name,
      connection: { methods: oauth ? preview.methods : { api_key: preview.methods['api_key']! } }
    }
    mocks.connectionRegistry.getConnectionTools.mockReturnValue([tool])
    mocks.connectionRegistry.getConnectionTool.mockReturnValue(tool)
    mocks.sessions.set('setup-owner', new Set(['setup-session']))
    vi.spyOn(ToolSettings, 'loadToolSettings').mockReturnValue({})
    const application = vi.spyOn(OAUTH_APPLICATION_STORE, 'getCredentials').mockResolvedValue(
      configured ? { client_id: 'configured-app', client_secret: 'configured-secret' } : {}
    )
    vi.spyOn(CONNECTION_STORE, 'list').mockResolvedValue([])
    const authorize = vi.spyOn(connectionService, 'startConnectionOAuth').mockResolvedValue({
      authorization_url: 'https://example.com/authorize', redirect_uri: 'http://127.0.0.1/callback', scopes: []
    })
    const save = vi.spyOn(connectionService, 'saveConnection')
    const input = {
      provider: preview.provider, profile_id: 'setup-owner', session_id: 'setup-session',
      callback_origin: 'http://127.0.0.1:1337', api_version: 'v1', action: SetupAction.Refresh
    }
    const { view } = await handleConnectionSetup(input)
    expect(view.state).toEqual({ method: expected, step: SetupStep.Choice })
    expect(view.actions.filter((entry) => !entry.secondary)).toEqual([
      { id: action, label: 'Connect TickTick', secondary: false }
    ])
    expect(view.actions.some((entry) => entry.id === SetupAction.SelectMethod)).toBe(false)
    expect(view.fields).toEqual([])
    expect(authorize).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
    expect(JSON.stringify(view)).not.toContain('configured-secret')

    if (oauth && !configured) {
      expect(view.description).toContain('one-time application setup')
      const started = await handleConnectionSetup({ ...input, state: view.state, action })
      expect(started.view.state.step).toBe(SetupStep.Credentials)
      expect(started.view.fields.map((field) => field.name)).toEqual(['client_id', 'client_secret'])
      expect(started.event).toBeUndefined()
      const manual = await handleConnectionSetup({ ...input, state: view.state, action: SetupAction.Manual })
      expect(manual.view.state).toEqual({ method: 'oauth', step: SetupStep.Application })
      const assisted = await handleConnectionSetup({ ...input, state: view.state, action: SetupAction.StartSetup })
      expect(assisted.view.state.step).toBe(SetupStep.Assisted)
      expect(assisted.view.fields).toEqual(started.view.fields)
      expect(assisted.view.actions).toEqual([
        { id: SetupAction.Connect, label: 'Connect TickTick', secondary: false, submit: true },
        { id: SetupAction.SelectMethod, label: 'Back', secondary: true }
      ])
      expect(assisted.event?.methodParams.utterance).toContain('Keep credentials out of chat')
      application.mockResolvedValue({ client_id: 'configured-app', client_secret: 'configured-secret' })
      const refreshed = await handleConnectionSetup({ ...input, state: assisted.view.state })
      expect(refreshed.view.actions).toEqual([
        { id: SetupAction.Connect, label: 'Connect TickTick', secondary: false }
      ])
    }
    if (configured) {
      const connected = await handleConnectionSetup({ ...input, state: view.state, action })
      expect(connected.authorization_url).toBe('https://example.com/authorize')
      expect(authorize).toHaveBeenCalledOnce()
      expect(authorize.mock.calls[0]![0]).not.toHaveProperty('clientSecret')
      authorize.mockRejectedValueOnce(new Error('Network unavailable'))
      await expect(handleConnectionSetup({ ...input, state: view.state, action })).rejects.toThrow('Network unavailable')
      const cancelled = await handleConnectionSetup({ ...input, state: view.state, authorization_failed: true })
      expect(cancelled.view.state.method).toBe('oauth')
      expect(cancelled.view.notice).toBeTruthy()
      expect(cancelled.view.actions.some((entry) => entry.method === 'api_key')).toBe(false)
      expect(save).not.toHaveBeenCalled()
    }
  })

  it('reuses connected accounts and preserves explicit setup methods', async () => {
    installConnectionFixture()
    const preview = CONNECTION_PREVIEWS['connection-ticktick']!
    const tool = {
      toolkit_id: 'productivity_collaboration', tool_id: 'ticktick', name: preview.name,
      connection: { methods: preview.methods }
    }
    mocks.connectionRegistry.getConnectionTools.mockReturnValue([tool])
    mocks.connectionRegistry.getConnectionTool.mockReturnValue(tool)
    mocks.sessions.set('setup-owner', new Set(['setup-session']))
    vi.spyOn(ToolSettings, 'loadToolSettings').mockReturnValue({})
    vi.spyOn(OAUTH_APPLICATION_STORE, 'getCredentials').mockResolvedValue({})
    const list = vi.spyOn(CONNECTION_STORE, 'list').mockResolvedValue([{
      provider: preview.provider, auth_type: 'api_key', status: ConnectionStatus.Connected,
      connected_at: new Date().toISOString()
    }])
    const input = {
      provider: preview.provider, profile_id: 'setup-owner', session_id: 'setup-session',
      callback_origin: 'http://127.0.0.1:1337', api_version: 'v1', action: SetupAction.Refresh
    }
    const connected = await handleConnectionSetup(input)
    expect(connected.view.state).toEqual({ method: 'api_key', step: SetupStep.Connected })
    expect(connected.view.actions.map((entry) => entry.id)).toEqual([SetupAction.Continue])
    list.mockResolvedValue([])
    const resumed = await handleConnectionSetup({ ...input, state: { method: 'api_key', step: SetupStep.Credentials } })
    expect(resumed.view.state).toEqual({ method: 'api_key', step: SetupStep.Credentials })
    expect(resumed.view.fields.map((field) => field.name)).toEqual(['access_token'])
  })

  it('delivers profile-wide mood changes to a session-scoped subscriber', async () => {
    const events: unknown[] = []
    const unsubscribe = await subscribeAgentEvents(
      { profile_id: 'mood-owner', session_id: 'selected' },
      (event) => events.push(event)
    )
    try {
      publishAgentEvent('other-mood-owner', {
        type: 'mood_changed', session_id: '', turn_id: null, response_id: null, data: { mood: { type: 'angry' } }
      })
      publishAgentEvent('mood-owner', {
        type: 'text_stream', session_id: 'unselected', turn_id: null, response_id: null, data: { token: 'private' }
      })
      const mood = publishAgentEvent('mood-owner', {
        type: 'mood_changed', session_id: '', turn_id: null, response_id: null, data: { mood: { type: 'tired' } }
      })
      expect(events).toEqual([mood])
    } finally {
      unsubscribe()
    }
  })

  beforeEach(async () => {
    mocks.archiveRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'leon-event-replay-'))
    mocks.activeProfile = 'startup-profile'
    mocks.activeSessionId = 'active-session'
    mocks.nextSessionId = 0
    mocks.sessions.clear()
    mocks.agentDutyParams.length = 0
    mocks.controlledDutyOutputs.length = 0
    mocks.controlledPrompt.mockReset().mockImplementation(async () => ({
      output: JSON.stringify(mocks.controlledDutyOutputs.shift() || [{ status: 'not_found' }])
    }))
    mocks.agentDutyResult = {
      output: 'Acknowledged.',
      data: {
        finalIntent: 'answer',
        executionHistory: []
      }
    }
    mocks.skillActions.length = 0
    mocks.maintenanceTasks.length = 0
    mocks.ownerProfileSyncCalls.length = 0
    mocks.skillAnswer = 'Done — I’ve applied that.'
    mocks.nluProcessResult = {
      context: {
        utterances: [],
        actionArguments: [],
        entities: []
      },
      new: {
        utterance: '',
        actionArguments: {}
      },
      skillName: '',
      actionName: ''
    }
    mocks.persistedMessages.length = 0
  })

  afterEach(async () => {
    for (const repository of mocks.archives.values()) {
      repository.close()
    }
    mocks.archives.clear()
    await fs.rm(mocks.archiveRoot, { recursive: true, force: true })
  })

  it('executes and persists one matched controlled action', async () => {
    mocks.controlledDutyOutputs.push([
      {
        status: 'success',
        name: 'start_timer',
        arguments: { duration_minutes: 15 }
      }
    ])

    const result = await runControlledSkill({
      profile_id: 'owner-a',
      query: 'Start a timer for 15 minutes.',
      skill_name: 'timer_skill',
      fallback_action_name: 'fallback_to_agent',
      create_session: true,
      request_id: 'turn-1'
    })

    expect(result).toMatchObject({
      matched: true,
      status: 'success',
      answer: 'Done — I’ve applied that.',
      action: {
        name: 'start_timer',
        input: { duration_minutes: 15 }
      }
    })
    expect(mocks.skillActions).toHaveLength(1)
    expect(mocks.persistedMessages.map(({ who, message }) => ({
      who,
      message
    }))).toEqual([
      { who: 'owner', message: 'Start a timer for 15 minutes.' },
      { who: 'leon', message: 'Done — I’ve applied that.' }
    ])
  })

  it('selects recent model history without UI-only activity crowding it out', async () => {
    mocks.sessions.set('owner-a', new Set(['history-session']))
    const messages = Array.from({ length: 8 }, (_, index) => ({
      profileId: 'owner-a', sessionId: 'history-session', who: 'owner',
      message: `Request ${index}`, sentAt: index, isAddedToHistory: true
    }))
    mocks.persistedMessages.push(...messages, ...Array.from({ length: 12 }, (_, index) => ({
      ...messages[0]!, who: 'leon', message: `UI activity ${index}`, isAddedToHistory: false
    })))

    await runControlledSkill({
      profile_id: 'owner-a', session_id: 'history-session',
      query: 'Continue', skill_name: 'timer_skill'
    })

    expect(mocks.controlledPrompt.mock.calls.at(-1)?.[1].history.map(
      (message: { message: string }) => message.message
    )).toEqual(messages.slice(-6).map((message) => message.message))
  })

  it('cancels controlled inference before action execution, history and completion', async () => {
    const controller = new AbortController()
    const events: Array<{ type: string }> = []
    const unsubscribe = await subscribeAgentEvents(
      { profile_id: 'owner-cancellation' },
      (event) => {
        events.push(event)
      }
    )
    let finish!: (result: Record<string, unknown>) => void
    let entered!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    mocks.controlledPrompt.mockImplementationOnce(async (_prompt, params) => {
      expect(params.cancellationSignal).toBe(controller.signal)
      entered()
      return new Promise((resolve) => {
        finish = resolve
      })
    })
    const reason = new Error('Caller disconnected')
    let settled = false
    const pending = runControlledSkill({
      profile_id: 'owner-cancellation',
      query: 'Start a timer for 15 minutes.',
      skill_name: 'timer_skill',
      create_session: true,
      signal: controller.signal
    }).catch((error) => {
      settled = true
      return error
    })

    try {
      await started
      controller.abort(reason)
      await Promise.resolve()
      expect(settled).toBe(false)
      finish({
        output: JSON.stringify({
          status: 'success',
          name: 'start_timer',
          arguments: { duration_minutes: 15 }
        })
      })
      expect(await pending).toBe(reason)
      expect(mocks.skillActions).toHaveLength(0)
      expect(mocks.persistedMessages).toHaveLength(0)
      expect(events.map((event) => event.type)).not.toContain('final_answer')
      expect(events.map((event) => event.type)).not.toContain('tool_call')
    } finally {
      unsubscribe()
    }
  })

  it('leaves an explicit fallback action uncommitted for agent mode', async () => {
    mocks.controlledDutyOutputs.push([
      {
        status: 'success',
        name: 'fallback_to_agent',
        arguments: {}
      }
    ])

    const result = await runControlledSkill({
      profile_id: 'owner-a',
      query: 'Summarize the latest research on renewable energy.',
      skill_name: 'timer_skill',
      fallback_action_name: 'fallback_to_agent',
      create_session: true
    })

    expect(result).toMatchObject({
      matched: false,
      status: 'not_found',
      action: null
    })
    expect(mocks.skillActions).toHaveLength(0)
    expect(mocks.persistedMessages).toHaveLength(0)
  })

  it('forwards trusted additional instructions to the agent duty', async () => {
    await runAgent({
      profile_id: 'owner-a',
      query: 'Check the weather.',
      create_session: true,
      additionalInstructions: 'Acknowledge pending background work.'
    })

    expect(mocks.agentDutyParams).toEqual([
      {
        input: 'Check the weather.',
        additionalInstructions: 'Acknowledge pending background work.',
        allowDirectAnswerHandoff: false,
        responseId: expect.any(String),
        onTextStream: expect.any(Function),
        onProgressEvent: expect.any(Function)
      }
    ])
  })

  it('rejects canceled HTTP turns without persisting a final answer', async () => {
    const controller = new AbortController()
    const reason = new Error('Owner canceled the turn')
    mocks.executeAgent.mockImplementationOnce(async () => controller.abort(reason))
    await expect(runAgent({
      query: 'Check the weather.', profile_id: 'owner-a',
      create_session: true, signal: controller.signal
    })).rejects.toBe(reason)
    expect(mocks.agentDutyParams[0]?.['signal']).toBe(controller.signal)
    expect(mocks.persistedMessages).toHaveLength(1)
    expect(mocks.maintenanceTasks.map(({ label }) => label)).toEqual(['session title generation', 'owner profile sync'])

    await expect(runAgent({ query: 'Must not start', signal: controller.signal })).rejects.toBe(reason)
    expect(mocks.agentDutyParams).toHaveLength(1)
  })

  it('persists coherent turns inside the requested profile and session', async () => {
    const firstTurn = await runAgent({
      profile_id: 'owner-a',
      query: 'Remember the demo code 7742.',
      create_session: true,
      request_id: 'turn-1'
    })
    await runAgent({
      profile_id: 'owner-a',
      query: 'What is the demo code?',
      session_id: firstTurn.session_id || undefined,
      request_id: 'turn-2'
    })

    expect(mocks.persistedMessages).toEqual([
      {
        profileId: 'owner-a',
        sessionId: firstTurn.session_id,
        who: 'owner',
        message: 'Remember the demo code 7742.',
        sentAt: 1,
        messageId: 'turn-1'
      },
      {
        profileId: 'owner-a',
        sessionId: firstTurn.session_id,
        who: 'leon',
        message: 'Acknowledged.',
        sentAt: 2,
        messageId: 'turn-1:leon'
      },
      {
        profileId: 'owner-a',
        sessionId: firstTurn.session_id,
        who: 'owner',
        message: 'What is the demo code?',
        sentAt: 3,
        messageId: 'turn-2'
      },
      {
        profileId: 'owner-a',
        sessionId: firstTurn.session_id,
        who: 'leon',
        message: 'Acknowledged.',
        sentAt: 4,
        messageId: 'turn-2:leon'
      }
    ])
  })

  it('syncs the owner profile after an explicit HTTP agent memory write', async () => {
    const observation = JSON.stringify({
      data: {
        parsed_input: {
          content: 'The owner lives in Shenzhen.'
        }
      }
    })
    mocks.agentDutyResult = {
      output: 'I will remember that you live in Shenzhen.',
      data: {
        finalIntent: 'answer',
        hasExplicitMemoryWrite: true,
        executionHistory: [
          {
            function: 'structured_knowledge.memory.write',
            toolCallTitle: 'Remember your city',
            toolkitName: 'Structured Knowledge',
            toolName: 'Memory',
            status: 'success',
            observation
          }
        ]
      }
    }

    const turn = await runAgent({
      profile_id: 'owner-a',
      query: 'I live in Shenzhen. Remember that.',
      create_session: true
    })

    expect(turn.response_trace.tool_calls[0]?.tool_call_title).toBe('Remember your city')
    expect(turn.response_trace.tool_calls[0]).toMatchObject({
      toolkit_name: 'Structured Knowledge',
      tool_name: 'Memory'
    })

    expect(mocks.maintenanceTasks.map(({ label }) => label)).toEqual([
      'session title generation',
      'owner profile sync',
      'turn memory observation',
      'react self-model reflection',
      'owner profile sync'
    ])
    expect(mocks.ownerProfileSyncCalls).toEqual([
      { userMessage: 'I live in Shenzhen. Remember that.', assistantMessage: '', toolExecutions: undefined },
      {
        userMessage: 'I live in Shenzhen. Remember that.',
        assistantMessage: 'I will remember that you live in Shenzhen.',
        toolExecutions: [
          {
            functionName: 'structured_knowledge.memory.write',
            status: 'success',
            observation
          }
        ]
      }
    ])
  })

  it('schedules the same complete owner-turn maintenance for HTTP and legacy agent entry points', async () => {
    mocks.agentDutyResult['output'] = 'Coastal weather depends on local winds and ocean temperatures. Sea breezes form when land warms faster than the nearby water, drawing cooler air inland during the day.'
    ;(mocks.agentDutyResult['data'] as Record<string, unknown>)['agentResponseTrace'] = {
      id: 'accepted-reply', planSteps: [], toolCalls: []
    }
    const result = await runAgent({ query: 'Tell me about the coast.', create_session: true })
    const expected = ['session title generation', 'owner profile sync', 'FYI generation', 'turn memory observation', 'react self-model reflection', 'memory extraction']
    expect(mocks.maintenanceTasks.map(({ label }) => label)).toEqual(expected)
    mocks.maintenanceTasks.length = 0
    mocks.activeSessionId = result.session_id

    await new NLU()['runReAct']('Tell me about the coast.')

    expect(mocks.maintenanceTasks.map(({ label }) => label)).toEqual(expected)
  })

  it('keeps profile runtime sessions isolated', async () => {
    const firstOwner = await runAgent({
      profile_id: 'owner-a',
      query: 'Owner A turn.',
      create_session: true
    })
    const secondOwner = await runAgent({
      profile_id: 'owner-b',
      query: 'Owner B turn.',
      create_session: true
    })

    expect(firstOwner.profile_id).toBe('owner-a')
    expect(secondOwner.profile_id).toBe('owner-b')
    expect(firstOwner.session_id).not.toBe(secondOwner.session_id)
    expect(new Set(
      mocks.persistedMessages.map((message) => message.profileId)
    )).toEqual(new Set(['owner-a', 'owner-b']))
  })

  it('appends an external assistant message to an existing profile session', async () => {
    const turn = await runAgent({
      profile_id: 'owner-a',
      query: 'Check the weather in Shenzhen.',
      create_session: true
    })

    const result = await appendConversationMessage({
      profile_id: 'owner-a',
      session_id: turn.session_id || '',
      role: 'assistant',
      message: 'It is overcast and 26C in Shenzhen.',
      message_id: 'background-job-1'
    })

    expect(result).toEqual({
      profile_id: 'owner-a',
      session_id: turn.session_id,
      role: 'assistant',
      message_id: 'background-job-1'
    })
    expect(mocks.persistedMessages.at(-1)).toEqual({
      profileId: 'owner-a',
      sessionId: turn.session_id,
      who: 'leon',
      message: 'It is overcast and 26C in Shenzhen.',
      sentAt: 3,
      messageId: 'background-job-1'
    })
  })

  it('streams agent commentary and includes it in the final trace', async () => {
    const skill = { name: 'coding', instructions: 'Read the source before making changes.' }
    const memory = { action: MemoryActivityAction.TemporaryLoaded, entries: [{ id: 'location', content: 'I am staying in Lyon.' }], durationMs: 1 }
    const inferences = [{
      attemptId: 'attempt', startedAt: 1_000, provider: 'openai', duty: 'react',
      phase: 'agent', transport: 'http', outcome: 'completed', elapsedMs: 900,
      inferenceTimeoutMs: 120_000, streamIdleTimeoutMs: 30_000, lastEvent: 'finish'
    }]
    mocks.agentDutyResult = {
      output: 'Done.',
      data: {
        agentResponseTrace: {
          inferences, planSteps: [], toolCalls: [{
            id: 'tool-1', name: 'system_utilities.tool_executions.read',
            toolkitName: 'System Utilities', toolName: 'Tool Executions',
            preparationStartedAt: 1_600, startedAt: 2_000, status: 'success',
            commandOutput: 'First line\nSecond line\n', lastOutputAt: 2_500,
            progressMessage: 'Receiving command output...'
          }]
        }
      }
    }
    mocks.executeAgent.mockImplementationOnce(async () => {
      const onProgress = mocks.agentDutyParams.at(-1)?.['onProgressEvent'] as (
        event: Record<string, unknown>
      ) => void
      onProgress({
        type: 'progress_message',
        message: { id: 'progress-1', content: 'Loaded skill: coding', createdAt: 1_000, iconName: 'book-ai-line', skill }
      })
      onProgress({ type: 'progress_message', message: {
        id: 'temporary', content: 'Loaded temporary context', createdAt: 1_001, iconName: 'brain-2-line', memory
      } })
      onProgress({
        type: 'tool_call',
        toolCall: {
          id: 'tool-1', name: 'system_utilities.tool_executions.read',
          status: 'running', commandOutput: 'First line\nSecond line\n',
          preparationStartedAt: 1_600, startedAt: 2_000,
          lastOutputAt: 2_500, progressMessage: 'Receiving command output...'
        }
      })
      onProgress({
        type: 'tool_call',
        toolCall: {
          id: 'tool-1',
          name: 'system_utilities.tool_executions.read',
          toolkitName: 'System Utilities',
          toolName: 'Tool Executions',
          status: 'success'
        }
      })
    })
    const turn = await runAgent({
      profile_id: 'progress-owner', query: 'Investigate this issue.', create_session: true, request_id: 'turn-1'
    })
    const events: Array<Record<string, unknown>> = []
    const unsubscribe = await subscribeAgentEvents(
      { profile_id: 'progress-owner', session_id: turn.session_id || '' },
      (event) => events.push(event)
    )
    unsubscribe()
    const progress = { id: 'progress-1', content: 'Loaded skill: coding', created_at: 1_000, icon_name: 'book-ai-line', skill }
    expect(events.find((event) => event['type'] === 'progress_message')).toMatchObject({
      turn_id: 'turn-1', response_id: 'turn-1:leon', data: { message: progress }
    })
    expect(turn.response_trace.progress_messages).toEqual([progress, {
      id: 'temporary', content: 'Loaded temporary context', created_at: 1_001, icon_name: 'brain-2-line', memory
    }])
    expect(turn.response_trace.inferences).toEqual(inferences)
    expect(turn.response_trace.tool_calls[0]).toMatchObject({
      preparation_started_at: 1_600, started_at: 2_000,
      command_output: 'First line\nSecond line\n', last_output_at: 2_500,
      progress_message: 'Receiving command output...'
    })
    const toolCall = {
      toolkit_name: 'System Utilities',
      tool_name: 'Tool Executions'
    }
    expect(turn.response_trace.tool_calls[0]).toMatchObject(toolCall)
    expect(events.filter((event) => event['type'] === 'tool_call').at(-1)).toMatchObject({
      data: { tool_call: {
        ...toolCall, command_output: 'First line\nSecond line\n', last_output_at: 2_500,
        preparation_started_at: 1_600, started_at: 2_000,
        progress_message: 'Receiving command output...'
      } }
    })
    expect(events.filter((event) => event['type'] === 'final_answer')).toHaveLength(1)
  })

  it('publishes trusted progress with Leon-owned sequence correlation', async () => {
    const turn = await runAgent({
      profile_id: 'owner-a',
      query: 'Complete this in the background.',
      create_session: true,
      request_id: 'turn-1'
    })
    const events: Array<Record<string, unknown>> = []
    const unsubscribe = await subscribeAgentEvents(
      {
        profile_id: 'owner-a',
        session_id: turn.session_id || ''
      },
      (event) => events.push(event)
    )

    const published = await publishConversationEvent({
      profile_id: 'owner-a',
      session_id: turn.session_id || '',
      turn_id: 'turn-1',
      response_id: 'background:job-1',
      persist: true,
      response_trace: {
        plan_steps: [],
        tool_calls: [],
        reasoning_summary: 'Inspecting the active application'
      },
      type: 'reasoning_summary',
      data: { summary: 'Inspecting the active application' }
    })
    unsubscribe()

    expect(events.at(-1)).toEqual(published)
    expect(published).toMatchObject({
      profile_id: 'owner-a',
      session_id: turn.session_id,
      turn_id: 'turn-1',
      response_id: 'background:job-1',
      type: 'reasoning_summary',
      data: { summary: 'Inspecting the active application' }
    })
    expect(published.sequence).toBeGreaterThan(0)
    expect(CONVERSATION_LOGGER.upsert).toHaveBeenLastCalledWith(
      expect.objectContaining({
        messageId: 'background:job-1',
        isAddedToHistory: false,
        agentResponseTrace: expect.objectContaining({ reasoningSummary: 'Inspecting the active application' })
      }),
      { sessionId: turn.session_id, activity: true, refreshSentAt: true }
    )
  })

  it('rejects an external message for another profile session', async () => {
    const turn = await runAgent({
      profile_id: 'owner-a',
      query: 'Owner A turn.',
      create_session: true
    })

    await expect(appendConversationMessage({
      profile_id: 'owner-b',
      session_id: turn.session_id || '',
      role: 'assistant',
      message: 'This must not cross profiles.'
    })).rejects.toThrow('does not exist in profile "owner-b"')
  })

  it('lists sessions inside the requested profile', async () => {
    await runAgent({
      profile_id: 'owner-a',
      query: 'Owner A turn.',
      create_session: true
    })

    const result = await listConversationSessions({ profile_id: 'owner-a' })

    expect(result.profile_id).toBe('owner-a')
    expect(result.active_session_id).toBe('session-1')
    expect(result.sessions).toEqual([
      {
        id: 'session-1',
        title: 'Session 1',
        is_pinned: true,
        created_at: 1,
        updated_at: 2,
        last_message_at: 2,
        message_count: 2
      }
    ])
  })

  it('exposes saved widget envelopes to HTTP clients with readable fallback text', async () => {
    mocks.sessions.set('owner-a', new Set(['widget-session']))
    const widget = {
      id: 'connection-widget',
      widget: 'ConnectionWidget',
      historyMode: 'system_widget' as const,
      actionName: '',
      supportedEvents: [],
      onFetch: null,
      fallbackText: 'Connect Spotify',
      componentTree: {
        component: 'ConnectionSetup',
        props: { provider: 'music_audio.spotify' }
      }
    }

    await appendConversationMessage({
      profile_id: 'owner-a',
      session_id: 'widget-session',
      role: 'assistant',
      message: 'Connect Spotify',
      widget
    })
    expect(mocks.persistedMessages[0]?.isAddedToHistory).toBe(false)
    const result = await getConversationHistory({
      profile_id: 'owner-a',
      session_id: 'widget-session'
    })

    expect(result.messages).toHaveLength(1)
    expect(result.messages[0]).toMatchObject({
      content: 'Connect Spotify',
      widget,
      message_id: widget.id
    })
  })

  it('reads persisted history without crossing profile sessions', async () => {
    const turn = await runAgent({
      profile_id: 'owner-a',
      query: 'Remember this.',
      create_session: true,
      request_id: 'turn-1'
    })

    const result = await getConversationHistory({
      profile_id: 'owner-a',
      session_id: turn.session_id || ''
    })

    expect(result).toEqual({
      profile_id: 'owner-a',
      session_id: 'session-1',
      messages: [
        {
          role: 'owner',
          content: 'Remember this.',
          created_at: 1,
          message_id: 'turn-1',
          metrics: null,
          response_trace: null
        },
        {
          role: 'assistant',
          content: 'Acknowledged.',
          created_at: 2,
          message_id: 'turn-1:leon',
          metrics: null,
          response_trace: null
        }
      ]
    })

    await expect(getConversationHistory({
      profile_id: 'owner-b',
      session_id: turn.session_id || ''
    })).rejects.toThrow('does not exist in profile "owner-b"')
  })

})
