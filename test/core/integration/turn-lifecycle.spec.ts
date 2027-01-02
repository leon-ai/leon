import type { AgentProgressMessage } from '@/core/llm-manager/agent-progress-contract'
import { FyiKind, type Fyi } from '@/core/fyi/fyi-contract'
import { Moods } from '@/types'
import fs from 'node:fs/promises'
import { extract } from 'tar'
import { createSessionLogArchive, listSessionLogTurns } from '@/core/session-manager/session-logs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Database } from 'better-sqlite3'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import MemoryManager from '@/core/memory-manager/memory-manager'
import MemoryRepository from '@/core/memory-manager/memory-repository'
import SelfModelManager from '@/core/self-model-manager/self-model-manager'
import PostTurnMaintenanceQueue from '@/core/turn-lifecycle/post-turn-maintenance-queue'
import { ConversationLogger } from '@/conversation-logger'
import { CONVERSATION_SESSION_MANAGER } from '@/core/session-manager'
import { CONVERSATION_REPOSITORY } from '@/core/session-manager/conversation-repository'
import { getActiveProfileName, runWithProfileContext } from '@/core/profile-runtime/profile-context'
import { getProfilePaths } from '@/core/profile-runtime/profile-paths'
import { buildOwnerDocument, normalizeOwnerProfile, writeOwnerProfile } from '@/core/context-manager/owner-profile'
import { updateOwnerProfileFromMessage } from '@/core/context-manager/owner-profile-update'
import { runTurnLifecycle, runWithOwnerTurnTiming } from '@/core/turn-lifecycle'
import { onCompletedOwnerTurn, runTurnPhase, TurnPhase, TurnStage, readTurnHistory, recordTurnInference, getTurnTimings } from '@/core/turn-lifecycle/observability/timing'
import { trackInferenceUsage } from '@/core/llm-manager/llm-usage'
import { readInferenceUsage } from '@/core/llm-manager/llm-usage/usage-ledger'
import { recordInferenceAttempt, recordInferenceUsage, recordInferenceUsageOutcome } from '@/core/llm-manager/llm-usage/usage-context'
import { InferencePurpose, LLMDuties, LLMProviders, type CompletionParams, type CompletionAttemptTiming } from '@/core/llm-manager/types'
import type { LLMDutyResult } from '@/core/llm-manager/llm-duty'
import { LogHelper } from '@/helpers/log-helper'
import { getActiveTurnInference, recordTurnInference as recordSessionInference } from '@/core/session-manager/session-context'
import { InferenceAuthMode, InferenceCredentialSource } from '@/core/llm-manager/inference-metadata'

interface Services {
  queue: PostTurnMaintenanceQueue
  memory: MemoryManager
  self: SelfModelManager
  repository: MemoryRepository
  logger: ConversationLogger
}

const ACCEPTED_ANSWER = 'I will keep your home city in mind when helping with local suggestions. I will distinguish it from places you are only visiting, and use the latest information you share with me.'

const fixture = vi.hoisted(() => ({
  root: '',
  services: new Map<string, Services>(),
  requests: [] as { profile: string, purpose: string }[],
  releaseTitle: undefined as (() => void) | undefined,
  titleGate: undefined as Promise<void> | undefined,
  failExtraction: false,
  proposedHome: undefined as string | undefined,
  rejectProfile: false,
  invalidVerification: false,
  fyiGate: undefined as Promise<void> | undefined,
  releaseFyi: undefined as (() => void) | undefined,
  failFyi: false,
  fyiText: undefined as string | undefined
}))

vi.mock('@/constants', () => ({ CODEBASE_PATH: process.cwd(), MEMORY_EXTRACTION_MAX_BATCH_TURNS: 3 }))
vi.mock('@/helpers/log-helper', () => ({
  LogHelper: { title: vi.fn(), info: vi.fn(), success: vi.fn(), debug: vi.fn(), warning: vi.fn(), error: vi.fn() }
}))
// This lifecycle fixture does not discover procedural skills or execute learning.
vi.mock('@/helpers/skill-domain-helper', () => ({ SkillDomainHelper: {} }))

vi.mock('@/config', () => ({
  CONFIG_MANAGER: { getConfig: (): { time_zone: string, runtime: { private_diary_enabled: boolean } } => ({ time_zone: 'UTC', runtime: { private_diary_enabled: true } }) }
}))
vi.mock('@/core/config-states/config-state', () => ({
  CONFIG_STATE: {
    getMoodState: (): { getCurrentMood: () => Moods } => ({ getCurrentMood: (): Moods => Moods.Default }),
    getModelState: (): {
      getWorkflowProvider: () => string
      getWorkflowTarget: () => { provider: string }
      getAgentTargetValue: () => string
      getAgentTarget: () => { label: string, provider: string }
    } => ({
      getWorkflowProvider: (): string => 'openai',
      getWorkflowTarget: (): { provider: string } => ({ provider: 'openai' }),
      getAgentTargetValue: (): string => 'openai/fixture',
      getAgentTarget: (): { label: string, provider: string } => ({ label: 'openai/fixture', provider: 'openai' })
    }),
    getModelSettingsState: (): { getSettings: () => { reasoning: string, speed: string } } => ({
      getSettings: (): { reasoning: string, speed: string } => ({ reasoning: 'auto', speed: 'auto' })
    })
  }
}))
vi.mock('@/core/profile-runtime/profile-paths', async (load) => {
  const actual = await load<typeof import('@/core/profile-runtime/profile-paths')>()
  return { ...actual, getProfilePaths: (profile = getActiveProfileName()): ReturnType<typeof actual.getProfilePaths> => {
    const root = path.join(fixture.root, profile)
    return {
      ...actual.getProfilePaths(profile), root,
      sessions: path.join(root, 'sessions'), memory: path.join(root, 'memory'),
      context: path.join(root, 'context'), logs: path.join(root, 'logs')
    }
  } }
})
vi.mock('@/core/tool-manager/tool-settings', () => ({
  ToolSettings: { loadToolSettings: (): Record<string, unknown> => ({}) }
}))
vi.mock('@/core', () => ({
  EXPERIENCE_MANAGER: { observeTurn: vi.fn(async () => undefined) },
  PULSE_MANAGER: { prepareChatResolution: (): null => null },
  MEMORY_MANAGER: new Proxy({}, { get: (_target, key): unknown => {
    const service = fixture.services.get(getActiveProfileName())!.memory
    const value = Reflect.get(service, key)
    return typeof value === 'function' ? value.bind(service) : value
  } }),
  SELF_MODEL_MANAGER: new Proxy({}, { get: (_target, key): unknown => {
    const service = fixture.services.get(getActiveProfileName())!.self
    const value = Reflect.get(service, key)
    return typeof value === 'function' ? value.bind(service) : value
  } }),
  POST_TURN_MAINTENANCE_QUEUE: new Proxy({}, { get: (_target, key): unknown => {
    const service = fixture.services.get(getActiveProfileName())!.queue
    const value = Reflect.get(service, key)
    return typeof value === 'function' ? value.bind(service) : value
  } }),
  LLM_PROVIDER: {
    runForegroundTurn: <T>(execute: () => Promise<T>): Promise<T> => execute(),
    prompt: (_input: unknown, params: CompletionParams): ReturnType<typeof providerResponse> => providerResponse(params)
  },
  CONTEXT_MANAGER: { refreshOwnerContext: (): void => undefined },
  PERSONA: { refreshContextInfo: (): void => undefined }
}))

// Only the external model is simulated. Lifecycle, queue, managers and disk writes run normally.
async function providerResponse(params: CompletionParams): Promise<{ output: unknown, usedInputTokens: number, usedOutputTokens: number }> {
  const purpose = params.usagePurpose ?? InferencePurpose.Memory
  const profile = getActiveProfileName()
  fixture.requests.push({ profile, purpose })
  recordSessionInference({
    provider: 'openai', model: purpose, endpoint: null,
    authMode: InferenceAuthMode.None, credentialSource: InferenceCredentialSource.None
  })
  return trackInferenceUsage({ provider: 'openai', model: 'fixture', purpose }, async () => {
    const attemptId = randomUUID()
    const startedAt = Date.now()
    recordInferenceAttempt(attemptId)
    const timing: CompletionAttemptTiming = {
      attemptId, startedAt, elapsedMs: 0,
      provider: LLMProviders.OpenAI, model: 'fixture', duty: LLMDuties.Inference,
      usagePurpose: purpose, transport: 'http', outcome: 'started',
      inferenceTimeoutMs: 1_000, streamIdleTimeoutMs: 1_000,
      providerEventCount: 1, providerCompleted: false, lastEvent: 'dispatched'
    }
    recordTurnInference(timing)
    if (purpose === InferencePurpose.SessionTitle && fixture.titleGate) {
      await fixture.titleGate
    }
    if (purpose === InferencePurpose.Fyi && fixture.fyiGate) {
      await fixture.fyiGate
    }
    if (purpose === InferencePurpose.Fyi && fixture.failFyi) {
      throw new Error('FYI provider unavailable')
    }
    if (purpose === InferencePurpose.Memory && fixture.failExtraction) {
      recordInferenceUsageOutcome('failed')
      recordTurnInference({ ...timing, elapsedMs: Date.now() - startedAt, outcome: 'failed' })
      throw new Error('Fixture provider unavailable')
    }
    let output: unknown
    if (purpose === InferencePurpose.Fyi) {
      output = { text: fixture.fyiText ?? 'I am taking things gently today.' }
    } else if (purpose === InferencePurpose.SessionTitle) {
      output = 'Home notes'
    } else if (purpose === InferencePurpose.Memory) {
      const fields = params.data?.['properties'] as { items: { items: { required: string[] } } }
      const batched = fields.items.items.required.includes('turnIndex')

      output = { items: [{
        sourceSubject: 'owner', subject: 'owner',
        content: `The owner lives in ${profile}.`, evidence: `I live in ${profile}.`, scope: 'persistent',
        ...(batched ? { turnIndex: 0 } : {})
      }, ...(fixture.proposedHome ? [{
        sourceSubject: 'owner', subject: 'owner',
        content: 'The owner lives on the coast.', evidence: fixture.proposedHome, scope: 'persistent'
      }] : [])] }
    } else if (purpose === InferencePurpose.SelfModel) {
      output = JSON.stringify({ retrospection: 'Keep remembered owner facts grounded in their words.' })
    } else if (params.systemPrompt?.startsWith('Verify owner')) {
      output = fixture.invalidVerification ? { invalid: true }
        : fixture.rejectProfile ? { safe: false, missingFacts: ['Private fact must never enter diagnostics.'] }
          : { safe: true, missingFacts: [] }
    } else if (Object.hasOwn(params.data?.['properties'] ?? {}, 'changes')) {
      output = { changes: [{ section: 'Home & Important Places', facts: [`Lives in ${profile}.`] }] }
    } else if (params.systemPrompt?.startsWith('Extract a tiny')) {
      output = normalizeOwnerProfile({ owner_current_city: profile })
    } else {
      output = buildOwnerDocument(normalizeOwnerProfile({ homeAndImportantPlaces: [`Lives in ${profile}.`] }))
    }
    recordInferenceUsage({ input_tokens: 20, output_tokens: 5 })
    recordInferenceUsageOutcome('completed')
    recordTurnInference({
      ...timing, elapsedMs: Date.now() - startedAt, outcome: 'completed', providerCompleted: true, lastEvent: 'finish'
    })

    return { output, usedInputTokens: 20, usedOutputTokens: 5 }
  })
}

beforeEach(async () => {
  vi.spyOn(Math, 'random').mockReturnValue(0.1)
  fixture.root = await fs.mkdtemp(path.join(os.tmpdir(), 'leon-turn-lifecycle-'))
  fixture.requests = []
  fixture.failExtraction = false
  fixture.proposedHome = undefined
  fixture.titleGate = undefined
  fixture.releaseTitle = undefined
  fixture.rejectProfile = false
  fixture.invalidVerification = false
  fixture.fyiGate = undefined
  fixture.releaseFyi = undefined
  fixture.failFyi = false
  fixture.fyiText = undefined
})

afterEach(async () => {
  fixture.releaseTitle?.()
  fixture.releaseFyi?.()
  for (const [profile, services] of fixture.services) {
    await runWithProfileContext({ profileName: profile }, async () => {
      await services.queue.whenIdle()
      CONVERSATION_REPOSITORY.close()
      ;(services.repository as unknown as { db: Database }).db.close()
    })
  }
  fixture.services.clear()
  await fs.rm(fixture.root, { recursive: true, force: true })
})

async function createProfile(profile: string): Promise<void> {
  await runWithProfileContext({ profileName: profile }, async () => {
    const repository = new MemoryRepository()
    await Promise.all(['daily', 'discussion', 'persistent'].map((directory) =>
      fs.mkdir(path.join(getProfilePaths().memory, directory), { recursive: true })
    ))
    await repository.load(path.join(getProfilePaths().memory, 'memory.sqlite'))
    const memory = new MemoryManager()
    Object.assign(memory, { repository, _isLoaded: true })
    fixture.services.set(profile, {
      repository, memory, self: new SelfModelManager(), queue: new PostTurnMaintenanceQueue(),
      logger: new ConversationLogger({ loggerName: 'Lifecycle test', fileName: 'conversation_log.json', nbOfLogsToKeep: 100, nbOfLogsToLoad: 20 })
    })
  })
}

async function completeTurn(profile: string, explicitMemory = false, duringTurn?: (sessionId: string, turnId: string) => Promise<void>, existingSessionId?: string, onActivity?: (message: AgentProgressMessage) => void, onFyi?: (fyi: Fyi, messageId: string) => void): Promise<{ sessionId: string, turnId: string }> {
  return runWithProfileContext({ profileName: profile }, async () => {
    const sessionId = existingSessionId ?? CONVERSATION_SESSION_MANAGER.createSession().id
    const turnId = randomUUID()
    const query = `I live in ${profile}. Please keep that in mind when helping me with local suggestions and other future questions.`
    const logger = fixture.services.get(profile)!.logger
    await runTurnLifecycle({ sessionId, turnId, query, ...(onActivity ? { onActivity } : {}), ...(onFyi ? { onFyi } : {}) }, async () => {
      await logger.upsert({ who: 'owner', message: query, messageId: turnId, isAddedToHistory: true })
      await duringTurn?.(sessionId, turnId)
      const result = await runTurnPhase(TurnPhase.Execution, async () => ({
        output: ACCEPTED_ANSWER, data: {
          finalIntent: 'answer', hasExplicitMemoryWrite: explicitMemory, executionHistory: []
        }
      } as unknown as LLMDutyResult))
      await logger.upsert({ who: 'leon', message: String(result.output), messageId: `${turnId}:leon`, isAddedToHistory: true })
      return result
    })
    return { sessionId, turnId }
  })
}

it('shares one pending extraction across owner turns while retaining every archived message', async () => {
  const profile = randomUUID()
  await createProfile(profile)
  await runWithProfileContext({ profileName: profile }, async () => {
    const sessionId = CONVERSATION_SESSION_MANAGER.createSession().id
    const services = fixture.services.get(profile)!
    const gate = Promise.withResolvers<void>()
    services.queue.enqueue('occupied maintenance', () => gate.promise)
    try {
      for (let index = 0; index < 3; index += 1) {
        await completeTurn(profile, false, undefined, sessionId)
      }
      expect(fixture.requests.filter((request) => request.purpose === InferencePurpose.Memory)).toHaveLength(0)
      expect(CONVERSATION_REPOSITORY.readAllMessages(sessionId)).toHaveLength(6)
    } finally {
      gate.resolve()
      await services.queue.whenIdle()
    }
    expect(fixture.requests.filter((request) => request.purpose === InferencePurpose.Memory)).toHaveLength(1)
    expect(services.repository.listPersistentMirrorRecords()).toEqual([
      expect.objectContaining({
        content: `The owner lives in ${profile}.`,
        sourceRef: expect.stringContaining(`session:${sessionId}:turn:`)
      })
    ])
  })
})

it('shares an explicit stay across chats while extracting only the separate permanent home', async () => {
  const profile = randomUUID()
  await createProfile(profile)

  await runWithProfileContext({ profileName: profile }, async () => {
    const { queue, memory, repository } = fixture.services.get(profile)!
    const stay = 'I am visiting the coast.'
    const query = `${stay} I live in ${profile}.`
    const sessionId = CONVERSATION_SESSION_MANAGER.createSession().id
    const gate = Promise.withResolvers<void>()
    const expectedStay = [expect.objectContaining({ content: stay })]

    // The extractor also proposes the stay as a home. Its evidence is
    // already covered by the temporary save, so it must never become durable.
    fixture.proposedHome = stay
    queue.enqueue('occupied maintenance', () => gate.promise)

    try {
      await runTurnLifecycle({ sessionId, query }, async () => {
        await memory.remember({
          scope: 'temporary',
          kind: 'note',
          sourceType: 'explicit_user',
          sourceRef: `session:${sessionId}`,
          content: stay,
          metadata: { evidence: stay }
        })

        return {
          output: ACCEPTED_ANSWER,
          data: {
            finalIntent: 'answer',
            hasExplicitMemoryWrite: true,
            executionHistory: [{
              function: 'structured_knowledge.memory.write',
              status: 'success',
              requestedToolInput: JSON.stringify({
                content: stay, options: { scope: 'temporary', evidence: stay }
              })
            }]
          }
        } as unknown as LLMDutyResult
      })

      await completeTurn(profile, true, async (nextSession) => {
        expect(nextSession).not.toBe(sessionId)
        expect((await memory.getTemporaryContextSnapshot()).entries).toEqual(expectedStay)
        expect(repository.listPersistentMirrorRecords()).toEqual([])
      })
    } finally {
      gate.resolve()
      await queue.whenIdle()
    }

    expect((await memory.getTemporaryContextSnapshot()).entries).toEqual(expectedStay)
    expect(repository.listPersistentMirrorRecords()).toEqual([
      expect.objectContaining({ content: `The owner lives in ${profile}.` })
    ])
  })
})

it('returns verified profile sections during the turn while independent maintenance continues', async () => {
  const profile = randomUUID()
  await createProfile(profile)
  const gate = Promise.withResolvers<void>()
  fixture.titleGate = gate.promise
  fixture.releaseTitle = (): void => gate.resolve()
  const { sessionId, turnId } = await completeTurn(profile, false, async (session, turn) => {
    await vi.waitFor(() => expect(fixture.requests.some((request) => request.purpose === InferencePurpose.SessionTitle)).toBe(true))
    expect(getActiveTurnInference()).toBeNull()
    expect(await updateOwnerProfileFromMessage(session, 'Another person lives elsewhere.', turn))
      .toMatchObject({ success: false })
    expect(fixture.requests.some(({ purpose }) => purpose === InferencePurpose.OwnerProfile)).toBe(false)
    expect(await updateOwnerProfileFromMessage(session, `I live in ${profile}.`, turn))
      .toMatchObject({ success: true, changed: true, sections: { 'Home & Important Places': [`Lives in ${profile}.`] } })
    await vi.waitFor(async () => {
      const document = await fs.readFile(path.join(getProfilePaths().context, 'OWNER.md'), 'utf8')
      expect(document).toContain(`Lives in ${profile}.`)
    })
    expect(getTurnTimings().some((timing) => timing.purpose === InferencePurpose.SessionTitle)).toBe(false)
  })
  await runWithProfileContext({ profileName: profile }, async () => {
    expect(CONVERSATION_REPOSITORY.readAllMessages(sessionId)).toHaveLength(2)
    expect(await updateOwnerProfileFromMessage(sessionId, `I live in ${profile}.`, turnId))
      .toMatchObject({ success: false })
    expect(CONVERSATION_SESSION_MANAGER.getSession(sessionId)?.isTitleGenerated).toBe(false)
    gate.resolve()
    await fixture.services.get(profile)!.queue.whenIdle()
    expect(CONVERSATION_SESSION_MANAGER.getSession(sessionId)?.title).toBe('Home notes')
    expect(fixture.services.get(profile)!.repository.listRecentPersistentContents()).toContain(`The owner lives in ${profile}.`)
    const context = getProfilePaths().context
    expect(await fs.readFile(path.join(context, 'OWNER.md'), 'utf8')).toContain(`Lives in ${profile}.`)
    expect(JSON.parse(await fs.readFile(path.join(context, '.owner-profile.json'), 'utf8')).owner_current_city).toBe(profile)
    expect(await fs.readFile(fixture.services.get(profile)!.self.getDiaryPath(), 'utf8')).toContain('grounded in their words')
    const requests = fixture.requests.map((request) => request.purpose)
    expect(requests.indexOf(InferencePurpose.Memory)).toBeLessThan(requests.indexOf(InferencePurpose.SelfModel))
    const history = []
    for await (const row of readTurnHistory({ turnId })) {
      history.push(row)
    }
    expect(history.filter((row) => row['kind'] === 'maintenance' && row['outcome'] === 'failed'),
      JSON.stringify(vi.mocked(LogHelper.warning).mock.calls)).toEqual([])
    expect(history.filter((row) => row['kind'] === 'maintenance' && row['outcome'] === 'completed')).toHaveLength(6)
    const usage = []
    for await (const row of readInferenceUsage({ turnId })) {
      usage.push(row)
    }
    expect(usage.map((row) => row.purpose).sort()).toEqual([
      InferencePurpose.SessionTitle, InferencePurpose.SelfModel, InferencePurpose.Memory, InferencePurpose.Fyi,
      InferencePurpose.OwnerProfile, InferencePurpose.OwnerProfile, InferencePurpose.OwnerProfile
    ].sort())
    expect(usage.find((row) => row.purpose === InferencePurpose.SessionTitle)?.stage).toBe(TurnStage.PreTurn)
    expect(usage.every((row) => row.stage === (
      row.purpose === InferencePurpose.OwnerProfile ? TurnStage.AgentLoop
        : row.purpose === InferencePurpose.SessionTitle ? TurnStage.PreTurn : TurnStage.PostTurn
    ))).toBe(true)
    expect(usage.every((row) => row.sessionId === sessionId && row.taskId && row.usage.inputTokens === 20)).toBe(true)
    expect(history.some((row) => row['goal'] === TurnPhase.OwnerVerification)).toBe(true)
    expect(history.filter((row) => row['kind'] === 'inference').every((row) => row['usageId'])).toBe(true)
    expect(history.some((row) => 'prompt' in row || 'reasoning' in row)).toBe(false)
  })
})

it('keeps concurrent profiles isolated and avoids extraction after explicit memory mutations', async () => {
  const profiles = [randomUUID(), randomUUID()]
  await Promise.all(profiles.map(createProfile))
  await Promise.all(profiles.map((profile) => completeTurn(profile, true)))
  await Promise.all(profiles.map(async (profile) => {
    await fixture.services.get(profile)!.queue.whenIdle()
    const purposes = fixture.requests.filter((request) => request.profile === profile).map((request) => request.purpose)
    expect(purposes).not.toContain(InferencePurpose.Memory)
    expect(purposes).not.toContain(InferencePurpose.OwnerProfile)
  }))
})

it('delivers answers and runs maintenance while FYIs wait independently for concurrent sessions', async () => {
  const profile = randomUUID()
  await createProfile(profile)
  const gate = Promise.withResolvers<void>()
  fixture.fyiGate = gate.promise
  fixture.releaseFyi = (): void => gate.resolve()
  const publish = vi.fn<(fyi: Fyi, messageId: string) => void>()
  const turns = await Promise.all([
    completeTurn(profile, true, undefined, undefined, undefined, publish),
    completeTurn(profile, true, undefined, undefined, undefined, publish)
  ])

  await runWithProfileContext({ profileName: profile }, async () => {
    const before = turns.map(({ sessionId, turnId }) => CONVERSATION_REPOSITORY.readMessage(sessionId, `${turnId}:leon`)!)
    await vi.waitFor(() => expect(fixture.requests.filter(({ purpose }) => purpose === InferencePurpose.Fyi)).toHaveLength(2))
    expect(publish).not.toHaveBeenCalled()
    expect(before.every((record) => record.isAddedToHistory && record.message && !record.fyi)).toBe(true)

    gate.resolve()
    await fixture.services.get(profile)!.queue.whenIdle()
    expect(publish).toHaveBeenCalledTimes(2)
    for (const [index, { sessionId, turnId }] of turns.entries()) {
      const after = CONVERSATION_REPOSITORY.readMessage(sessionId, `${turnId}:leon`)!
      expect(after.message).toBe(before[index]!.message)
      expect(after.sentAt).toBe(before[index]!.sentAt)
      expect(after.isAddedToHistory).toBe(true)
      expect(after.fyi?.text).toBeTruthy()
      expect(publish).toHaveBeenCalledWith(after.fyi, after.messageId)
      const usage = []
      for await (const row of readInferenceUsage({ turnId })) {
        usage.push(row)
      }
      expect(usage.find((row) => row.purpose === InferencePurpose.Fyi)).toMatchObject({
        sessionId, stage: TurnStage.PostTurn, taskId: expect.any(String), outcome: 'completed'
      })
    }
  })
})

it.each(['fails', 'echoes the answer'])('publishes a queued mindset when FYI inference %s without changing the accepted answer', async (outcome) => {
  const profile = randomUUID()
  await createProfile(profile)
  fixture.failFyi = outcome === 'fails'
  fixture.fyiText = outcome === 'echoes the answer' ? ACCEPTED_ANSWER : undefined
  const publish = vi.fn<(fyi: Fyi, messageId: string) => void>()
  const { sessionId, turnId } = await completeTurn(profile, true, undefined, undefined, undefined, publish)
  await fixture.services.get(profile)!.queue.whenIdle()
  await runWithProfileContext({ profileName: profile }, async () => {
    const answer = CONVERSATION_REPOSITORY.readMessage(sessionId, `${turnId}:leon`)!
    expect(answer.message).toBe(ACCEPTED_ANSWER)
    expect(answer.fyi?.kind).toBe(FyiKind.Vision)
    expect(publish).toHaveBeenCalledExactlyOnceWith(answer.fyi, answer.messageId)
    expect(fixture.requests.filter(({ purpose }) => purpose === InferencePurpose.Fyi)).toHaveLength(1)
  })
})

it('leaves brief replies footer-free without scheduling FYI inference or publishing a fallback', async () => {
  const profile = randomUUID()
  await createProfile(profile)
  const publish = vi.fn<(fyi: Fyi, messageId: string) => void>()
  await runWithProfileContext({ profileName: profile }, async () => {
    const sessionId = CONVERSATION_SESSION_MANAGER.createSession().id
    const turnId = randomUUID()
    const messageId = `${turnId}:leon`
    const answer = 'You are welcome.'
    await runTurnLifecycle({ sessionId, turnId, responseId: messageId, query: 'Thanks!', onFyi: publish }, async () => {
      await fixture.services.get(profile)!.logger.upsert({
        who: 'leon', messageId, message: answer, isAddedToHistory: true
      })
      return { output: answer, data: { finalIntent: 'answer' } } as unknown as LLMDutyResult
    })
    await fixture.services.get(profile)!.queue.whenIdle()
    expect(CONVERSATION_REPOSITORY.readMessage(sessionId, messageId)?.fyi).toBeUndefined()
    expect(fixture.requests.some(({ purpose }) => purpose === InferencePurpose.Fyi)).toBe(false)
    expect(publish).not.toHaveBeenCalled()
    const history = []
    for await (const record of readTurnHistory({ turnId })) {
      history.push(record)
    }
    expect(history.some((record) => record['task'] === 'FYI generation')).toBe(false)
  })
})

it('discards a delayed FYI when its session has been deleted', async () => {
  const profile = randomUUID()
  await createProfile(profile)
  const gate = Promise.withResolvers<void>()
  fixture.fyiGate = gate.promise
  fixture.releaseFyi = (): void => gate.resolve()
  const publish = vi.fn<(fyi: Fyi, messageId: string) => void>()
  const { sessionId } = await completeTurn(profile, true, undefined, undefined, undefined, publish)
  await vi.waitFor(() => expect(fixture.requests.some(({ purpose }) => purpose === InferencePurpose.Fyi)).toBe(true))
  await runWithProfileContext({ profileName: profile }, async () => {
    CONVERSATION_SESSION_MANAGER.deleteSession(sessionId)
    gate.resolve()
    await fixture.services.get(profile)!.queue.whenIdle()
    expect(CONVERSATION_REPOSITORY.readAllMessages(sessionId)).toEqual([])
    expect(publish).not.toHaveBeenCalled()
  })
})

it.each(['renamed', 'deleted', 'recreated'] as const)('coalesces in-flight titles and preserves a session that is %s during inference', async (change) => {
  const profile = randomUUID()
  await createProfile(profile)
  const gate = Promise.withResolvers<void>()
  fixture.titleGate = gate.promise
  fixture.releaseTitle = (): void => gate.resolve()
  await runWithProfileContext({ profileName: profile }, async () => {
    const sessionId = CONVERSATION_SESSION_MANAGER.createSession().id
    await runTurnLifecycle({ sessionId, query: 'A first query' }, async () => {
      await vi.waitFor(() => expect(fixture.requests.some((request) => request.purpose === InferencePurpose.SessionTitle)).toBe(true))
      return null
    })
    const pending = CONVERSATION_SESSION_MANAGER.generateTitleFromFirstMessage(sessionId, 'A duplicate request')
    expect(pending).toBe(CONVERSATION_SESSION_MANAGER.generateTitleFromFirstMessage(sessionId, 'Another duplicate'))
    if (change === 'renamed') {
      CONVERSATION_SESSION_MANAGER.updateSession(sessionId, { title: 'My own title' })
    } else {
      CONVERSATION_SESSION_MANAGER.deleteSession(sessionId)
      if (change === 'recreated') {
        CONVERSATION_SESSION_MANAGER.createSession(sessionId)
      }
    }
    gate.resolve()
    await pending
    await fixture.services.get(profile)!.queue.whenIdle()
    expect(fixture.requests.filter((request) => request.purpose === InferencePurpose.SessionTitle)).toHaveLength(1)
    expect(CONVERSATION_SESSION_MANAGER.getSession(sessionId)?.title)
      .toBe(change === 'renamed' ? 'My own title' : change === 'recreated' ? 'New session' : undefined)
  })
})

it.each([
  { invalid: false, outcome: 'rejected', reason: 'verification-rejected' },
  { invalid: true, outcome: 'failed', reason: 'verification-failed' }
])('records $outcome profile verification separately from extraction without changing owner artifacts', async ({ invalid, outcome, reason }) => {
  const profile = randomUUID()
  await createProfile(profile)
  fixture.rejectProfile = !invalid
  fixture.invalidVerification = invalid
  await runWithProfileContext({ profileName: profile }, async () => {
    const context = getProfilePaths().context
    await fs.mkdir(context, { recursive: true })
    const original = normalizeOwnerProfile({ homeAndImportantPlaces: ['Lives in Original City.'] })
    await writeOwnerProfile(original)
    await fs.writeFile(path.join(context, 'OWNER.md'), buildOwnerDocument(original))
    const filenames = ['OWNER.md', '.owner-profile.json']
    const before = await Promise.all(filenames.map((filename) => fs.readFile(path.join(context, filename), 'utf8')))
    const { sessionId, turnId } = await completeTurn(profile, false, async (session, turn) => {
      expect(await updateOwnerProfileFromMessage(session, `I live in ${profile}.`, turn))
        .toMatchObject({ success: false, reason })
    })
    await fixture.services.get(profile)!.queue.whenIdle()
    expect(await Promise.all(filenames.map((filename) => fs.readFile(path.join(context, filename), 'utf8')))).toEqual(before)
    expect(CONVERSATION_REPOSITORY.readAllMessages(sessionId)).toHaveLength(2)
    const history = []
    for await (const record of readTurnHistory({ turnId })) {
      history.push(record)
    }
    expect(history).toContainEqual(expect.objectContaining({
      kind: 'maintenance', task: 'memory extraction', outcome: 'completed'
    }))
    expect(history).toContainEqual(expect.objectContaining({
      kind: 'maintenance', task: 'owner profile sync', outcome, reason,
      ...(invalid ? {} : { issueCount: 1 })
    }))
    expect(history.some((record) => record['task'] === 'owner profile sync' && record['outcome'] === 'completed' &&
      record['kind'] === 'maintenance')).toBe(false)
    expect(JSON.stringify(history)).not.toContain('Private fact must never enter diagnostics.')
    expect(JSON.stringify(vi.mocked(LogHelper.error).mock.calls)).not.toContain('Private fact must never enter diagnostics.')
  })
})

it('retains originating sessions and turns when one profile queues maintenance for multiple sessions', async () => {
  const profile = randomUUID()
  await createProfile(profile)
  const turns = await Promise.all([completeTurn(profile, true), completeTurn(profile, true)])
  await fixture.services.get(profile)!.queue.whenIdle()
  await runWithProfileContext({ profileName: profile }, async () => {
    for (const turn of turns) {
      const usage = []
      for await (const row of readInferenceUsage({ turnId: turn.turnId })) {
        usage.push(row)
      }
      expect(usage.length).toBeGreaterThan(0)
      expect(usage.every((row) => row.sessionId === turn.sessionId &&
        row.stage === (row.purpose === InferencePurpose.SessionTitle ? TurnStage.PreTurn : TurnStage.PostTurn))).toBe(true)
      expect(CONVERSATION_SESSION_MANAGER.getSession(turn.sessionId)?.title).toBe('Home notes')
    }
  })
})

it('records failed maintenance and continues the queue without changing the delivered answer', async () => {
  const profile = randomUUID()
  await createProfile(profile)
  const { turnId } = await completeTurn(profile)
  const queue = fixture.services.get(profile)!.queue
  await runWithProfileContext({ profileName: profile }, () => {
    queue.enqueue('failing task', () => {
      throw new Error('Fixture failure')
    })
    queue.enqueueIfNeeded('unneeded task', () => null)
  })
  await queue.whenIdle()
  await runWithProfileContext({ profileName: profile }, async () => {
    const records = []
    for await (const row of readTurnHistory({})) {
      records.push(row)
    }
    expect(records.some((row) => row['task'] === 'failing task' && row['outcome'] === 'failed')).toBe(true)
    expect(records.some((row) => row['task'] === 'unneeded task' && row['outcome'] === 'skipped')).toBe(true)
    expect(records.some((row) => row['turnId'] === turnId && row['stage'] === TurnStage.PostTurn)).toBe(true)
    expect(records.some((row) => JSON.stringify(row).includes('Fixture failure'))).toBe(false)
  })
})

it('retains failed background provider attempts without inventing tokens or losing the answer', async () => {
  const profile = randomUUID()
  await createProfile(profile)
  fixture.failExtraction = true
  const { sessionId, turnId } = await completeTurn(profile)
  await fixture.services.get(profile)!.queue.whenIdle()
  await runWithProfileContext({ profileName: profile }, async () => {
    expect(CONVERSATION_REPOSITORY.readAllMessages(sessionId)).toHaveLength(2)
    const usage = []
    for await (const record of readInferenceUsage({ turnId })) {
      usage.push(record)
    }
    expect(usage.find((record) => record.purpose === InferencePurpose.Memory)).toMatchObject({
      stage: TurnStage.PostTurn, outcome: 'failed', usage: {}
    })
    const history = []
    for await (const record of readTurnHistory({ turnId, stage: TurnStage.PostTurn })) {
      history.push(record)
    }
    expect(history.some((record) => record['kind'] === 'inference' && record['outcome'] === 'failed')).toBe(true)
  })
})

it('does not schedule successful-turn maintenance when foreground execution aborts', async () => {
  const profile = randomUUID()
  await createProfile(profile)
  await runWithProfileContext({ profileName: profile }, async () => {
    const sessionId = CONVERSATION_SESSION_MANAGER.createSession().id
    const turnId = randomUUID()
    const failure = new Error('Stopped before execution')
    await expect(runTurnLifecycle({ sessionId, turnId, query: 'Hello' }, async () => {
      throw failure
    })).rejects.toBe(failure)
    await fixture.services.get(profile)!.queue.whenIdle()
    const history = []
    for await (const record of readTurnHistory({ turnId })) {
      history.push(record)
    }
    expect(history.some((record) => record['kind'] === 'maintenance' && record['stage'] === TurnStage.PostTurn)).toBe(false)
    expect(history.some((record) => record['outcome'] === 'failed')).toBe(true)
  })
})

it('separates final replies from blockers and attributes preparation exceptions to their originating phase', async () => {
  const profile = randomUUID()
  await createProfile(profile)
  const outcomes: unknown[] = []
  const unsubscribe = onCompletedOwnerTurn(({ measurement: { outcome, terminal } }) => {
    outcomes.push({ outcome, terminal })
  })

  try {
    await runWithProfileContext({ profileName: profile }, async () => {
      const sessionId = CONVERSATION_SESSION_MANAGER.createSession().id
      for (const intent of ['answer', 'blocked', 'error', 'cancelled'] as const) {
        await runTurnLifecycle({ sessionId, query: 'Hello' }, async () => ({
          output: 'A user-facing reply', data: { finalIntent: intent }
        }) as LLMDutyResult)
      }

      const failure = Object.assign(new Error('Private error text'), { status: 403 })
      await expect(runWithOwnerTurnTiming(randomUUID(), sessionId, async () =>
        runTurnPhase(TurnPhase.Runtime, () => runTurnPhase(TurnPhase.Attachments, () => {
          throw failure
        }))
      )).rejects.toBe(failure)
    })

    expect(outcomes).toEqual([
      { outcome: 'answered', terminal: undefined },
      { outcome: 'blocked', terminal: { phase: TurnPhase.Execution, code: 'blocked' } },
      {
        outcome: 'failed',
        terminal: { phase: TurnPhase.Execution, code: 'error_response', diagnosticId: expect.any(String) }
      },
      { outcome: 'canceled', terminal: undefined },
      {
        outcome: 'failed',
        terminal: { phase: TurnPhase.Attachments, code: 'authorization', diagnosticId: expect.any(String) }
      }
    ])
  } finally {
    unsubscribe()
  }
})


it('attaches completed memory outcomes to their original answer without changing delivery time', async () => {
  const profile = randomUUID()
  await createProfile(profile)
  const activities: AgentProgressMessage[] = []
  const gate = Promise.withResolvers<void>()
  await runWithProfileContext({ profileName: profile }, async () => {
    const services = fixture.services.get(profile)!
    services.queue.enqueue('occupied maintenance', () => gate.promise)
    const first = await completeTurn(profile, false, undefined, undefined, (message) => activities.push(message))
    const before = CONVERSATION_REPOSITORY.readMessage(first.sessionId, `${first.turnId}:leon`)!
    try {
      await completeTurn(profile)
      expect(activities).toEqual([])
    } finally {
      gate.resolve()
      await services.queue.whenIdle()
    }
    const after = CONVERSATION_REPOSITORY.readMessage(first.sessionId, `${first.turnId}:leon`)!
    expect(activities).toHaveLength(1)
    expect(after.message).toBe(before.message)
    expect(after.sentAt).toBe(before.sentAt)
    expect(after.isAddedToHistory).toBe(true)
    expect(after.agentResponseTrace?.progressMessages).toEqual(activities)
    expect(activities[0]?.memory?.entries[0]?.sourceRef).toContain(first.turnId)
    expect(activities[0]?.iconName).toBe('brain-2-line')
  })
})

it('exports only selected turns from the requested session across shared journals', async () => {
  const profile = randomUUID()
  await createProfile(profile)
  const first = await completeTurn(profile)
  const second = await completeTurn(profile, false, undefined, first.sessionId)
  const other = await completeTurn(profile)
  await runWithProfileContext({ profileName: profile }, async () => {
    await fixture.services.get(profile)!.queue.whenIdle()
    const session = CONVERSATION_REPOSITORY.readSession(first.sessionId)!
    const turns = await listSessionLogTurns(session)
    expect(turns.map(({ id }) => id)).toEqual([first.turnId, second.turnId])
    expect(turns[1]?.message).toContain(profile)
    expect(await createSessionLogArchive(session, [first.turnId, other.turnId])).toBeNull()

    const stream = await createSessionLogArchive(session, [second.turnId])
    const cwd = await fs.mkdtemp(path.join(fixture.root, 'export-'))
    const file = path.join(fixture.root, 'logs.tar.gz')
    await fs.writeFile(file, stream!)
    await extract({ cwd, file })
    expect(await fs.readdir(cwd)).toEqual(['turn-2'])
    const directory = path.join(cwd, 'turn-2')
    const conversation = JSON.parse(await fs.readFile(path.join(directory, 'conversation.json'), 'utf8'))
    expect(conversation.owner.messageId).toBe(second.turnId)
    expect(conversation.answer.message).toBe(ACCEPTED_ANSWER)
    for (const file of ['timing.jsonl', 'usage.jsonl']) {
      const lines = await fs.readFile(path.join(directory, file), 'utf8')
      for (const line of lines.trim().split('\n')) {
        expect(JSON.parse(line)).toMatchObject({ turnId: second.turnId, sessionId: first.sessionId })
      }
    }

    // Saved exchanges remain exportable after journal retention.
    await fs.rename(getProfilePaths().logs, path.join(fixture.root, 'retired-logs'))
    expect(await listSessionLogTurns(session)).toMatchObject([{ id: first.turnId }, { id: second.turnId }])
    const all = await createSessionLogArchive(session, [first.turnId, second.turnId])
    const saved = await fs.mkdtemp(path.join(fixture.root, 'saved-'))
    await fs.writeFile(file, all!)
    await extract({ cwd: saved, file })
    expect((await fs.readdir(saved)).sort()).toEqual(['turn-1', 'turn-2'])
    expect(await fs.readdir(path.join(saved, 'turn-1'))).toEqual(['conversation.json'])
  })
})
