import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { runWithProfileContext } from '@/core/profile-runtime/profile-context'
import { LogHelper } from '@/helpers/log-helper'
import { LLMProviders, LLMDuties, type CompletionAttemptTiming } from '@/core/llm-manager/types'
import { getTurnTimings, recordTurnInference, runOutsideTurnTiming, runTurnPhase,
  runWithTurnTiming, setTurnPhaseGoal, setTurnTimingSession, TurnPhase, observeTurnActivities,
  updateTurnRequestActivity } from '@/core/turn-lifecycle/observability/timing'
import type { InferenceActivity } from '@/core/turn-lifecycle/observability/timing-contract'
import { createLlamaCPPPromptProgress } from '@/core/llm-manager/llm-providers/llamacpp/llamacpp-progress'

const fixture = vi.hoisted(() => ({ root: '' }))
vi.mock('@/core/profile-runtime/profile-paths', async (importOriginal) => {
  const paths = await import('node:path')
  const actual = await importOriginal<typeof import('@/core/profile-runtime/profile-paths')>()

  return {
    ...actual,
    getProfilePaths: (profile?: string): ReturnType<typeof actual.getProfilePaths> => {
      const resolved = actual.getProfilePaths(profile)

      return {
        ...resolved,
        logs: fixture.root ? paths.join(fixture.root, resolved.name, 'logs') : resolved.logs
      }
    }
  }
})

beforeEach(async () => {
  fixture.root = await fs.mkdtemp(path.join(os.tmpdir(), 'leon-turn-timing-'))
})
afterEach(async () => {
  vi.restoreAllMocks()
  await fs.rm(fixture.root, { recursive: true, force: true })
})

it('reports slow prompt processing once, measured against uncached tokens', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const updates: InferenceActivity[] = []
  const onAdvance = vi.fn()
  const sample = (processed: number, timeMs: number): Record<string, unknown> => ({
    prompt_progress: { total: 10_000, cache: 8_000, processed, time_ms: timeMs }
  })

  try {
    await runWithProfileContext({ profileName: 'owner' }, () => runWithTurnTiming('prompt', 'session', () =>
      observeTurnActivities((activity) => updates.push(activity), async () => {
        const fast = createLlamaCPPPromptProgress()!
        fast.observe(sample(8_000, 0))
        fast.observe(sample(10_000, 50))

        const slow = createLlamaCPPPromptProgress(onAdvance)!
        slow.observe(sample(8_000, 0))
        await vi.advanceTimersByTimeAsync(1_100)
        slow.observe(sample(9_000, 1_100))
        slow.observe(sample(9_000, 1_200))
        slow.observe(sample(8_500, 1_250))
        slow.observe(sample(10_000, 1_300))
        slow.finish('failed')

        expect(getTurnTimings().filter(({ goal }) => goal === TurnPhase.PromptProcessing))
          .toMatchObject([{ outcome: 'completed', percentage: 100 }])
      })
    ))
  } finally {
    vi.useRealTimers()
  }

  expect(updates.map(({ percentage, outcome }) => [percentage, outcome])).toEqual([
    [0, 'started'], [50, 'started'], [100, 'completed']
  ])
  expect(new Set(updates.map(({ id }) => id)).size).toBe(1)
  expect(onAdvance).toHaveBeenCalledTimes(2)
})

it('logs phases and each inference once with profile, session, turn and parent ownership', async () => {
  await Promise.all(['first', 'second'].map((profile) => runWithProfileContext({ profileName: profile }, () =>
    runWithTurnTiming(profile, null, async () => {
      setTurnTimingSession(`${profile}-session`)
      await runTurnPhase(TurnPhase.Request, async () => {
        const timing: CompletionAttemptTiming = {
          attemptId: `${profile}-attempt`, startedAt: Date.now(), elapsedMs: 0,
          provider: LLMProviders.OpenAI, model: 'fixture-model', duty: LLMDuties.ReAct,
          transport: 'http', outcome: 'started', inferenceTimeoutMs: 1_000, streamIdleTimeoutMs: 1_000,
          providerEventCount: 0, providerCompleted: false, lastEvent: 'dispatched'
        }
        recordTurnInference(timing)
        await Promise.resolve()
        recordTurnInference({
          ...timing, elapsedMs: 12, firstTokenMs: 5, outcome: 'completed',
          firstCompactionMs: 1, compactionCount: 1, compactionDurationMs: 4,
          promptProcessingMs: 3,
          promptCache: {
            key: 'fixture-key', systemHash: 'system', toolsHash: 'tools', inputItems: 4,
            phase: 'agent', previousPhase: 'review',
            previousInputItems: 2, matchingPrefixItems: 0, changedInputs: ['system'],
            samePhase: { previousInputItems: 3, matchingPrefixItems: 3, changedInputs: [] }
          }
        })
        const diagnostic = getTurnTimings().find(({ id }) => id === `${profile}-attempt`)
        expect(diagnostic).not.toHaveProperty('promptCache')
        expect(diagnostic).not.toHaveProperty('promptProcessingMs')
        setTurnPhaseGoal(TurnPhase.Tools)
        runOutsideTurnTiming(() => runTurnPhase(TurnPhase.Review, () => undefined))
      })
    })
  )))
  for (const profile of ['first', 'second']) {
    const directory = path.join(fixture.root, profile, 'logs', 'turns')
    const [filename] = await fs.readdir(directory)
    expect(filename).toBe(`${new Date().toISOString().slice(0, 10)}.jsonl`)
    const records = (await fs.readFile(path.join(directory, filename!), 'utf8')).trim().split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(records.every((record) => record['profile'] === profile && record['sessionId'] === `${profile}-session` && record['turnId'] === profile)).toBe(true)
    const inference = records.filter((record) => record['kind'] === 'inference')
    expect(inference).toHaveLength(1)
    expect(inference[0]).toMatchObject({
      id: `${profile}-attempt`, goal: TurnPhase.Tools, durationMs: 12, outcome: 'completed',
      firstCompactionMs: 1, compactionCount: 1, compactionDurationMs: 4,
      promptProcessingMs: 3,
      promptCache: {
        phase: 'agent', previousPhase: 'review',
        samePhase: { matchingPrefixItems: 3, changedInputs: [] }
      }
    })
    expect(records.some((record) => record['id'] === inference[0]!['parentId'])).toBe(true)
    expect(records.filter((record) => record['parentId'] === `${profile}-attempt`).map((record) => record['durationMs'])).toEqual([5, 7])
    expect(records.some((record) => record['goal'] === TurnPhase.Review)).toBe(false)
    expect(records.every((record) => Number(record['endedAt']) >= Number(record['startedAt']))).toBe(true)
  }
  expect(getTurnTimings()).toEqual([])
})

it('writes failed phases without retaining exception text or changing the failure', async () => {
  const failure = new Error('private exception body')
  await expect(runWithProfileContext({ profileName: 'owner' }, () =>
    runWithTurnTiming('failed-turn', 'session', async () => runTurnPhase(TurnPhase.Context, () => {
      throw failure
    }))
  )).rejects.toBe(failure)
  const directory = path.join(fixture.root, 'owner', 'logs', 'turns')
  const [filename] = await fs.readdir(directory)
  const contents = await fs.readFile(path.join(directory, filename!), 'utf8')
  expect(contents).toContain('"outcome":"failed"')
  expect(contents).not.toContain(failure.message)
})

it('rolls records across UTC days without losing their turn association', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-30T23:59:59Z'))
  await runWithProfileContext({ profileName: 'owner' }, () => runWithTurnTiming('midnight', 'session', async () => {
    runTurnPhase(TurnPhase.Context, () => undefined)
    now.mockReturnValue(Date.parse('2026-10-31T00:00:01Z'))
    runTurnPhase(TurnPhase.Provider, () => undefined)
  }))
  const directory = path.join(fixture.root, 'owner', 'logs', 'turns')
  expect((await fs.readdir(directory)).sort()).toEqual(['2026-10-30.jsonl', '2026-10-31.jsonl'])
  expect(await fs.readFile(path.join(directory, '2026-10-31.jsonl'), 'utf8')).toContain('"turnId":"midnight"')
})

it('returns the answer even if the diagnostic log cannot be written', async () => {
  vi.spyOn(fs, 'appendFile').mockRejectedValue(new Error('fixture write failure'))
  const warning = vi.spyOn(LogHelper, 'warning').mockImplementation(() => undefined)
  await expect(runWithProfileContext({ profileName: 'owner' }, () =>
    runWithTurnTiming('turn', 'session', async () => 'answer')
  )).resolves.toBe('answer')
  expect(warning).toHaveBeenCalledOnce()
  expect(getTurnTimings()).toEqual([])
})

it('observes content-free request transitions, isolates background scopes and detaches after execution', async () => {
  const updates: InferenceActivity[] = []
  await runWithProfileContext({ profileName: 'owner' }, () => runWithTurnTiming('live', 'session', async () => {
    const timing: CompletionAttemptTiming = {
      attemptId: 'request', startedAt: Date.now(), elapsedMs: 0,
      provider: LLMProviders.OpenAI, model: 'fixture', duty: LLMDuties.ReAct,
      transport: 'http', outcome: 'started', inferenceTimeoutMs: 1_000, streamIdleTimeoutMs: 1_000,
      providerEventCount: 0, providerCompleted: false, lastEvent: 'dispatched'
    }
    const gate = Promise.withResolvers<void>()
    let detached: Promise<void> | undefined
    await observeTurnActivities((activity) => updates.push(activity), async () => {
      await runTurnPhase(TurnPhase.Execution, () => runTurnPhase(TurnPhase.Request, async () => {
        recordTurnInference(timing)
        updateTurnRequestActivity(timing.attemptId, 'reasoning-start')
        expect(getTurnTimings().find(({ id }) => id === timing.attemptId)?.goal).toBe(TurnPhase.Request)
        updateTurnRequestActivity(timing.attemptId, 'reasoning-end')
        setTurnPhaseGoal(TurnPhase.Review)
        updateTurnRequestActivity(timing.attemptId, 'reasoning-start')
        recordTurnInference({ ...timing, elapsedMs: 12, outcome: 'completed' })
      }))
      await runWithTurnTiming('background', 'session', async () => {
        recordTurnInference({ ...timing, attemptId: 'private-background' })
      })
      await runTurnPhase(TurnPhase.MCPConnection, async () => Promise.resolve(), { subject: 'Workspace' })
      await runTurnPhase(TurnPhase.MCPDiscovery, async () => Promise.resolve(), { subject: 'Workspace' })
      detached = gate.promise.then(() => recordTurnInference({ ...timing, attemptId: 'late' }))
    })
    gate.resolve()
    await detached
    expect(updates.map(({ goal, outcome }) => ({ goal, outcome }))).toEqual([
      { goal: TurnPhase.Request, outcome: 'started' },
      { goal: TurnPhase.Reasoning, outcome: 'started' },
      { goal: TurnPhase.Request, outcome: 'started' },
      { goal: TurnPhase.Review, outcome: 'started' },
      { goal: TurnPhase.Review, outcome: 'completed' },
      { goal: TurnPhase.MCPConnection, outcome: 'started' },
      { goal: TurnPhase.MCPConnection, outcome: 'completed' },
      { goal: TurnPhase.MCPDiscovery, outcome: 'started' },
      { goal: TurnPhase.MCPDiscovery, outcome: 'completed' }
    ])
    expect(updates.slice(0, 5).every((activity) => activity.id === 'request' && activity.kind === 'inference')).toBe(true)
    expect(updates.slice(5).every((activity) => activity.kind === 'phase' && activity.subject === 'Workspace')).toBe(true)
    expect(Object.keys(updates[0]!).sort()).toEqual(['durationMs', 'goal', 'id', 'kind', 'outcome', 'startedAt'])
  }))
})

it('keeps progress-consumer failures from changing model execution', async () => {
  const warning = vi.spyOn(LogHelper, 'warning').mockImplementation(() => undefined)
  await runWithProfileContext({ profileName: 'owner' }, () => runWithTurnTiming('live', 'session', () =>
    observeTurnActivities(() => {
      throw new Error('Private consumer details')
    }, async () => {
      recordTurnInference({
        attemptId: 'request', startedAt: Date.now(), elapsedMs: 12,
        provider: LLMProviders.OpenAI, model: 'fixture', duty: LLMDuties.ReAct,
        transport: 'http', outcome: 'completed', inferenceTimeoutMs: 1_000, streamIdleTimeoutMs: 1_000,
        providerEventCount: 1, providerCompleted: true, lastEvent: 'finish'
      })
      return 'answer'
    })
  )).then((answer) => expect(answer).toBe('answer'))
  expect(warning).toHaveBeenCalledWith('Could not publish turn activity.')
  expect(JSON.stringify(warning.mock.calls)).not.toContain('Private consumer details')
})

it('keeps concurrent turns in one profile as intact independent JSONL records', async () => {
  await runWithProfileContext({ profileName: 'owner' }, () => Promise.all(
    Array.from({ length: 8 }, (_, index) => runWithTurnTiming(`turn-${index}`, `session-${index}`, async () => {
      await runTurnPhase(TurnPhase.Context, async () => Promise.resolve())
    }))
  ))
  const directory = path.join(fixture.root, 'owner', 'logs', 'turns')
  const [filename] = await fs.readdir(directory)
  const records = (await fs.readFile(path.join(directory, filename!), 'utf8')).trim().split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>)
  expect(records).toHaveLength(16)
  expect(new Set(records.map((record) => record['turnId'])).size).toBe(8)
  expect(records.every((record) => record['outcome'] === 'completed')).toBe(true)
})
