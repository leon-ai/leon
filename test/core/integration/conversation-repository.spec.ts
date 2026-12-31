import { createMemoryActivity } from '@/core/memory-manager/memory-activity'
import { FyiKind } from '@/core/fyi/fyi-contract'
import { FYI_VISIONS } from '@/core/fyi/visions'
import { MemoryActivityAction } from '@/core/llm-manager/memory-activity-contract'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { CONVERSATION_REPOSITORY, ConversationRepository } from '@/core/session-manager/conversation-repository'
import { getInsightsUsage, getInsightsUsageBreakdown, UTC_DAY_MS } from '@/core/insights/usage'
import { InferenceAuthMode, InferenceCredentialSource } from '@/core/llm-manager/inference-metadata'
import { appendInferenceUsage } from '@/core/llm-manager/llm-usage/usage-ledger'
import { LLMDuties, LLMProviders } from '@/core/llm-manager/types'
import { runWithProfileContext } from '@/core/profile-runtime/profile-context'
import * as profilePaths from '@/core/profile-runtime/profile-paths'
import { recordOwnerTurn, runTurnPhase, runWithTurnTiming, TurnPhase, TurnStage } from '@/core/turn-lifecycle/observability/timing'
import type { ConversationSession } from '@/core/session-manager'
import type { MessageLog } from '@/types'
import { MAXIMUM_ARCHIVE_PAGE_CHARACTERS, type ArchiveMessagePage } from '@@/bridges/runtime/contracts/conversation-archive'
import { searchConversationSessions } from '@/core/session-manager/session-search'
import { TOOL_CONTENT_PREVIEW_CHARACTERS } from '@/core/session-manager/tool-content-contract'
import { MAXIMUM_SESSION_SEARCH_EXCERPT_CHARACTERS } from '@/core/session-manager/session-search-contract'
import { auroraParts } from '../../fixtures/aurora'
import { PreparationStatus } from '../../../aurora/src/v2/contracts/preparation'

function session(id: string, timestamp = 1): ConversationSession {
  return {
    id,
    title: id,
    isPinned: false,
    isTitleGenerated: false,
    createdAt: timestamp,
    updatedAt: timestamp,
    lastMessageAt: null,
    messageCount: 0,
    modelTarget: null
  }
}

describe('profile conversation archive', () => {
  let directory = ''
  const repositories = new Set<ConversationRepository>()

  function open(profile = 'owner'): ConversationRepository {
    const repository = new ConversationRepository(path.join(directory, profile, 'sessions'))
    repositories.add(repository)
    return repository
  }

  function close(repository: ConversationRepository): void {
    repository.close()
    repositories.delete(repository)
  }

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'leon-conversation-archive-'))
  })

  it('compares matching first turns and recovers saved context without inventing component data', async () => {
    const profileName = 'activity-owner'
    const paths = profilePaths.getProfilePaths(profileName)
    vi.spyOn(profilePaths, 'getProfilePaths').mockReturnValue({
      ...paths, logs: path.join(directory, 'logs'), sessions: path.join(directory, 'sessions')
    })
    vi.useFakeTimers({ toFake: ['Date'] })
    const historical = { contextUsedTokens: 600, contextWindowTokens: 1_500, contextUsageEstimated: false }
    const breakdown = { system: 250, transcript: 250, tools: 100, images: 0, compaction: 0 }
    const queries = [
      { sessionId: 'first', message: 'update codex cli' },
      { sessionId: 'hyphen', message: 'update codex-cli' },
      { sessionId: 'spacing', message: '\tupdate  codexcli ' },
      { sessionId: 'capitalization', message: 'Update Codex CLI' },
      { sessionId: 'punctuation', message: 'update codex cli?' },
      { sessionId: 'older', message: 'update codex cli' }
    ]
    const day = new Date('2030-01-02T06:00:00Z').getTime()

    try {
      await runWithProfileContext({ profileName }, async () => {
        const earlier = day - 90 * UTC_DAY_MS
        CONVERSATION_REPOSITORY.saveSession(session('older', earlier))
        CONVERSATION_REPOSITORY.upsertMessage('older', {
          who: 'owner', message: 'Hello', messageId: 'earlier-message', isAddedToHistory: true
        }, { sentAt: earlier })

        for (const [index, { sessionId, message }] of queries.entries()) {
          vi.setSystemTime(day + index * 1_000)
          if (sessionId !== 'older') {
            CONVERSATION_REPOSITORY.saveSession(session(sessionId))
          }
          const turnId = `owner-turn-${index}`
          CONVERSATION_REPOSITORY.upsertMessage(sessionId, {
            who: 'owner', message, messageId: turnId, isAddedToHistory: true
          })
          if (index === 0) {
            CONVERSATION_REPOSITORY.upsertMessage(sessionId, {
              who: 'leon', message: 'Codex CLI updated.', messageId: `${turnId}:leon`, isAddedToHistory: true,
              agentResponseTrace: { metrics: historical, planSteps: [], toolCalls: [] }
            })
          }
          await runWithTurnTiming(turnId, sessionId, async () => {
            runTurnPhase(TurnPhase.Execution, () => {
              if (index === 1) {
                recordOwnerTurn('answered', { ...historical, contextTokenBreakdown: breakdown })
              }
            })
          })
        }
        vi.setSystemTime(day + queries.length * 1_000)

        const usage = await getInsightsUsage({ contextPage: 0, repeated: true })
        expect(usage.current.contextCount).toBe(2)
        expect(usage.repeatedQueries).toHaveLength(1)
        expect(usage.repeatedQueries[0]).toMatchObject({ message: 'Update Codex CLI', occurrences: 4 })
        expect(usage.repeatedQueries[0]?.turns.map((turn) => turn.startedAt))
          .toEqual([day + 3_000, day + 2_000, day + 1_000, day])
        expect(usage.recentTurns[0]?.context).toMatchObject({ contextTokenBreakdown: breakdown, contextUsagePercent: 40 })
        expect(usage.recentTurns[1]?.context).toEqual({ ...historical, contextUsagePercent: 40 })
      })
    } finally {
      await runWithProfileContext({ profileName }, () => CONVERSATION_REPOSITORY.close())
      vi.useRealTimers()
    }
  })

  it('uses request input and the saved connection window for Insights samples and percentiles', async () => {
    const profileName = 'window-owner'
    const paths = profilePaths.getProfilePaths(profileName)
    vi.spyOn(profilePaths, 'getProfilePaths').mockReturnValue({
      ...paths, logs: path.join(directory, 'logs'), sessions: path.join(directory, 'sessions')
    })
    const target = { provider: LLMProviders.OpenAI, model: 'gpt-6.2-sol' }
    const usage = { contextTarget: target, contextUsedTokens: 25_000, contextUsageEstimated: false }
    const historical = { ...usage, contextWindowTokens: 1_050_000 }

    await runWithProfileContext({ profileName }, async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2030, 0, 2) })
      try {
        CONVERSATION_REPOSITORY.saveSession(session('chat'))
        for (const [id, window] of [
          ['legacy', historical],
          ['current', { ...usage, codexDefaultContextWindowTokens: 500_000, sessionContextTokens: 100_000 }],
          ['reported', { ...usage, contextWindowTokens: 250_000, codexDefaultContextWindowTokens: 500_000 }]
        ] as const) {
          CONVERSATION_REPOSITORY.upsertMessage('chat', {
            who: 'leon', messageId: `${id}:leon`, message: 'Answer', isAddedToHistory: true,
            inference: { ...target, authMode: InferenceAuthMode.ChatGPTOAuth,
              credentialSource: InferenceCredentialSource.AccountBinding, endpoint: null }
          })
          await runWithTurnTiming(id, 'chat', async () => {
            runTurnPhase(TurnPhase.Execution, () => {
              recordOwnerTurn('answered', window)
            })
          })
          // Insights excludes samples at the upper bound of the requested interval.
          vi.setSystemTime(Date.now() + 1_000)
        }

        const insights = await getInsightsUsage({ contextPage: 0, provider: target.provider })
        expect(insights.current).toMatchObject({
          contextCount: 3, defaultWindowCount: 2, medianContextPercent: 5, p95ContextPercent: 10
        })
        expect(insights.recentTurns.map((turn) => turn.context?.contextUsagePercent).sort((a, b) => a! - b!))
          .toEqual([5, 5, 10])
        expect(insights.series.find((row) => row.contextCount > 0)?.defaultWindowCount).toBe(2)
      } finally {
        vi.useRealTimers()
        CONVERSATION_REPOSITORY.close()
      }
    })
  })

  it('reconciles chart buckets with saved session, turn and attempt usage', async () => {
    const profileName = 'usage-owner'
    const paths = profilePaths.getProfilePaths(profileName)
    vi.spyOn(profilePaths, 'getProfilePaths').mockReturnValue({
      ...paths, logs: path.join(directory, 'logs'), sessions: path.join(directory, 'sessions')
    })
    vi.useFakeTimers({ toFake: ['Date'] })
    const bucket = Date.UTC(2030, 0, 2)
    const savedOutput = '天气 ☀️'
    const target = { provider: 'openai', model: 'example-model', purpose: 'agent' }
    const alternate = { provider: 'anthropic', model: 'secondary-model', purpose: 'agent' }

    try {
      await runWithProfileContext({ profileName }, async () => {
        CONVERSATION_REPOSITORY.saveSession(session('Calendar'))
        for (const [id, sessionId, startedAt, inputTokens] of [
          ['prior', 'Calendar', bucket - 7 * UTC_DAY_MS, 160],
          ['earlier', 'Calendar', bucket - 1_000, 600],
          ['recorded', 'Calendar', bucket + UTC_DAY_MS - 1_000, 300],
          ['unavailable', 'missing-session', bucket + UTC_DAY_MS - 500, 100]
        ] as const) {
          vi.setSystemTime(startedAt)
          await runWithTurnTiming(id, sessionId, async () => {
            await runTurnPhase(TurnPhase.Execution, async () => {
              if (id !== 'unavailable') {
                runTurnPhase(TurnPhase.Tool, () => undefined)
              }
              await appendInferenceUsage(profileName, {
                ...(id === 'prior' ? alternate : target), id: `attempt-${id}`, attemptId: `provider-${id}`,
                sessionId, turnId: id, stage: TurnStage.AgentLoop,
                startedAt: startedAt + 1_000, finishedAt: startedAt + 2_000, outcome: 'completed',
                usage: { inputTokens, cachedInputTokens: 50, outputTokens: 20 }
              })
              if (id === 'recorded') {
                await appendInferenceUsage(profileName, {
                  ...alternate, id: 'alternate-attempt', sessionId, turnId: id, stage: TurnStage.AgentLoop,
                  startedAt: startedAt + 2_000, finishedAt: startedAt + 5_000, outcome: 'completed',
                  usage: { inputTokens: 80, outputTokens: 10, cachedInputTokens: 24 }
                })
                vi.setSystemTime(startedAt + 2 * UTC_DAY_MS)
                await appendInferenceUsage(profileName, {
                  ...target, id: 'continuation', sessionId, turnId: id, stage: TurnStage.AgentLoop,
                  startedAt: Date.now() - 1_000, finishedAt: Date.now(), outcome: 'completed',
                  usage: { inputTokens: 50, outputTokens: 5 }
                })
              }
            })
            const context = id === 'recorded' || id === 'prior' ? {
              contextUsedTokens: id === 'recorded' ? 80 : inputTokens,
              contextWindowTokens: id === 'recorded' ? 320 : 800,
              contextUsageEstimated: false,
              contextTarget: { provider: alternate.provider, model: alternate.model }
            } : undefined
            recordOwnerTurn('answered', context)
          })
        }
        CONVERSATION_REPOSITORY.upsertMessage('Calendar', {
          who: 'owner', message: 'What is on my calendar?', messageId: 'recorded', isAddedToHistory: true
        })
        CONVERSATION_REPOSITORY.upsertMessage('Calendar', {
          who: 'leon', message: 'Calendar checked.', messageId: 'recorded:leon', isAddedToHistory: true,
          agentResponseTrace: {
            planSteps: [],
            toolCalls: [{ id: 'calendar-list', name: 'calendar.list', status: 'success', durationMs: 1_000, output: savedOutput }],
            inferences: [{
              attemptId: 'provider-recorded', phase: 'agent', startedAt: bucket + UTC_DAY_MS, elapsedMs: 1_000,
              provider: LLMProviders.OpenAI, model: target.model, duty: LLMDuties.Inference, transport: 'http',
              outcome: 'completed', inferenceTimeoutMs: 10_000, streamIdleTimeoutMs: 10_000,
              providerEventCount: 1, providerCompleted: true, lastEvent: 'finish',
              promptCache: {
                key: 'binding-fingerprint', systemHash: 'system-fingerprint', toolsHash: 'tools-fingerprint',
                inputItems: 2, previousInputItems: 1, matchingPrefixItems: 1, changedInputs: ['tools'],
                toolChanges: { added: 1, removed: 0, modified: 0, reordered: false }
              }
            }]
          }
        })
        vi.setSystemTime(bucket + 3 * UTC_DAY_MS + 4_000)

        const chart = await getInsightsUsage({ provider: target.provider })
        const scope = { through: chart.through, bucket, provider: target.provider }
        const sessions = await getInsightsUsageBreakdown(scope)
        const selected = await getInsightsUsageBreakdown({ ...scope, session: 'Calendar' })
        const turn = await getInsightsUsageBreakdown({ ...scope, session: 'Calendar', turn: 'recorded' })
        const unavailable = await getInsightsUsageBreakdown({ ...scope, session: 'missing-session', turn: 'unavailable' })

        expect(chart.series.find(({ day }) => day === bucket)?.inputTokens).toBe(450)
        expect(chart.current.contextCount).toBe(0)
        expect(sessions).toMatchObject({ level: 'sessions', totals: { inputTokens: 450 }, chartSessions: [
          { key: 'Calendar', inputTokens: 350, conversationAvailable: true },
          { key: 'missing-session', inputTokens: 100, conversationAvailable: false }
        ] })
        expect(selected).toMatchObject({ level: 'session', session: { inputTokens: 350, turns: 1 },
          turns: [{ id: 'recorded', prompt: 'What is on my calendar?', inputTokens: 350 }] })
        expect(turn).toMatchObject({ level: 'turn', savedToolCalls: 1, chartRequests: { total: 2, items: [
          { kind: 'model', inputTokens: 300, cachedInputTokens: 50, outputTokens: 20,
            requestChanges: { changedInputs: ['tools'], toolChanges: { added: 1 } } },
          { kind: 'model', inputTokens: 50, cachedInputTokens: null, outputTokens: 5, requestChanges: null }
        ] }, chartToolDuration: [{ name: 'calendar.list', durationMs: 1_000 }],
        chartToolOutput: [{ name: 'calendar.list', savedOutputBytes: Buffer.byteLength(savedOutput) }] })
        expect(unavailable).toMatchObject({ level: 'turn', turn: { prompt: null, inputTokens: 100 }, savedToolCalls: 0 })
        await expect(getInsightsUsageBreakdown({ ...scope, session: 'Calendar', turn: 'unavailable' }))
          .resolves.toMatchObject({ level: 'missing' })

        const filters = { days: 7, provider: alternate.provider, model: alternate.model }
        const context = await getInsightsUsage({ ...filters, interval: 'month', contextPage: 0 })
        expect(context.current).toMatchObject({
          turns: 1, modelCalls: 1, inputTokens: 80, outputTokens: 10, cachedInputTokens: 24,
          cacheComparableInputTokens: 80, cacheComparableCachedTokens: 24,
          modelDurationMs: 3_000, toolCalls: 1, contextCount: 1, medianContextPercent: 25, medianTurnTokens: 90
        })
        expect(context.previous).toMatchObject({
          turns: 1, inputTokens: 160, cachedInputTokens: 50, contextCount: 1, medianContextPercent: 20, medianTurnTokens: 180
        })
        expect(context.dailyActivity.find(({ day }) => day === bucket)).toEqual({ day: bucket, turns: 1, reportedTokens: 90 })
        expect(context.dailyActivity.find(({ day }) => day === bucket + UTC_DAY_MS))
          .toMatchObject({ turns: 0, reportedTokens: null })

        const dayScope = { ...filters, through: context.through, interval: 'day' as const, bucket }
        await expect(getInsightsUsageBreakdown(dayScope)).resolves.toMatchObject({
          level: 'sessions', totals: { inputTokens: 80, outputTokens: 10, cachedInputTokens: 24 },
          sessions: [{ key: 'Calendar', turns: 1, toolCalls: 1 }],
          models: expect.arrayContaining([{ provider: alternate.provider, model: alternate.model }])
        })
        await expect(getInsightsUsageBreakdown({ ...dayScope, session: 'Calendar', turn: 'recorded' }))
          .resolves.toMatchObject({
            level: 'turn', turn: { inputTokens: 80, modelCalls: 1, toolCalls: 1 }, savedToolCalls: 1,
            chartRequests: { total: 1, items: [{ id: 'alternate-attempt', inputTokens: 80, cachedInputTokens: 24 }] }
          })

        vi.setSystemTime(bucket + 8 * UTC_DAY_MS + 4_000)
        const priorOnly = await getInsightsUsage({ ...filters, contextPage: 0 })
        expect(priorOnly.current.turns).toBe(0)
        expect(priorOnly.previous).toMatchObject({ inputTokens: 80, medianContextPercent: 25 })
        expect(priorOnly.contextModels).toContainEqual({ provider: alternate.provider, model: alternate.model })

        const anniversary = Date.UTC(2031, 0, 2)
        vi.setSystemTime(anniversary + 4_000)
        const year = await getInsightsUsage({ days: 7, interval: 'month', calendar: true })
        expect(year.dailyActivity).toHaveLength(366)
        expect(year.dailyActivity[0]).toEqual({ day: bucket, turns: 2, reportedTokens: 585 })
        expect(year.dailyActivity.at(-1)).toEqual({ day: anniversary, turns: 0, reportedTokens: null })
        expect(year.calendarModels).toContainEqual({ provider: alternate.provider, model: alternate.model })
        expect(year.current.turns).toBe(0)
        expect(year.previous.turns).toBe(0)
        await expect(getInsightsUsageBreakdown({ ...dayScope, through: year.through, calendar: true })).resolves.toMatchObject({
          level: 'sessions', from: bucket, totals: { inputTokens: 80, outputTokens: 10 }, sessions: [{ turns: 1 }]
        })

        const leapDay = Date.UTC(2032, 1, 29)
        vi.setSystemTime(leapDay)
        const leapYear = await getInsightsUsage({ days: 7, calendar: true })
        expect(leapYear.dailyActivity[0]?.day).toBe(Date.UTC(2031, 1, 28))
        expect(leapYear.dailyActivity.at(-1)?.day).toBe(leapDay)
      })
    } finally {
      await runWithProfileContext({ profileName }, () => CONVERSATION_REPOSITORY.close())
      vi.useRealTimers()
    }
  })

  it('keeps chronological chart windows independent of the ranked turn details', async () => {
    const profileName = 'chart-owner'
    const paths = profilePaths.getProfilePaths(profileName)
    vi.spyOn(profilePaths, 'getProfilePaths').mockReturnValue({
      ...paths, logs: path.join(directory, 'logs'), sessions: path.join(directory, 'sessions')
    })
    vi.useFakeTimers({ toFake: ['Date'] })
    const day = Date.UTC(2030, 0, 2)
    const count = 31
    const sessionId = 'Calendar'

    try {
      await runWithProfileContext({ profileName }, async () => {
        CONVERSATION_REPOSITORY.saveSession(session(sessionId))
        for (let index = 1; index <= count; index++) {
          const startedAt = day + index * 1_000
          const turnId = `calendar-${index}`
          vi.setSystemTime(startedAt)
          await runWithTurnTiming(turnId, sessionId, async () => {
            recordOwnerTurn('answered')
            await appendInferenceUsage(profileName, {
              id: `request-${index}`, provider: 'openai', model: 'example-model', purpose: 'agent',
              sessionId, turnId, stage: TurnStage.AgentLoop, startedAt, finishedAt: startedAt + 1,
              outcome: 'completed', usage: { inputTokens: index * 10, outputTokens: 10 }
            })
          })
        }
        vi.setSystemTime(day + (count + 1) * 1_000)

        const first = await getInsightsUsageBreakdown({ session: sessionId })
        const details = await getInsightsUsageBreakdown({ session: sessionId, page: 1 })
        const later = await getInsightsUsageBreakdown({ session: sessionId, chartPage: 1 })

        expect(first).toMatchObject({ level: 'session', chartTurns: { page: 0, items: expect.arrayContaining([
          expect.objectContaining({ id: 'calendar-1' })
        ]) } })
        if (first.level === 'session') {
          expect(first.chartTurns.items[0]?.id).toBe('calendar-1')
          expect(details).toMatchObject({ level: 'session', page: 1, chartTurns: first.chartTurns,
            turns: [{ id: 'calendar-1' }] })
          expect(later).toMatchObject({ level: 'session', page: 0, turns: first.turns,
            chartTurns: { page: 1, total: count } })
        }
      })
    } finally {
      await runWithProfileContext({ profileName }, () => CONVERSATION_REPOSITORY.close())
      vi.useRealTimers()
    }
  })

  it('pages workspaces beside standalone sessions, scopes child search and detaches without losing history', async () => {
    let repository = open()
    const first = repository.workspaces.create({ name: 'Leon', brief: 'Build my assistant', resources: [] })
    const second = repository.workspaces.create({ name: 'Videos', brief: 'Warm films', resources: [] })
    expect(first.color).toBe('default')
    expect(second.color).toBe('default')
    for (let index = 0; index < 85; index++) {
      const entry = { ...session(`project-${index}`, index + 1), workspaceId: first.id }
      repository.saveSession(entry)
      repository.upsertMessage(entry.id, { who: 'owner', messageId: `message-${index}`, message: 'Cinematic assistant', isAddedToHistory: true })
    }
    repository.saveSession(session('standalone', 90))
    const root = repository.listRecents({ limit: 2 })
    const remaining = repository.listRecents({ limit: 2, cursor: root.nextCursor! })
    expect([...root.items, ...remaining.items].map((item) => item.value.id).sort()).toEqual([first.id, second.id, 'standalone'].sort())
    expect(repository.listSessions({ workspaceId: first.id, limit: 100 }).items).toHaveLength(85)
    const childPage = repository.listSessions({ workspaceId: first.id, limit: 40 })
    expect(repository.listSessions({ workspaceId: first.id, cursor: childPage.nextCursor! }).items).toHaveLength(40)
    expect(() => repository.listSessions({ workspaceId: second.id, cursor: childPage.nextCursor! })).toThrow('cursor')
    const searchPage = repository.listSessions({ workspaceId: first.id, query: 'Cinematic', limit: 40 })
    expect(repository.listSessions({ workspaceId: first.id, query: 'Cinematic', cursor: searchPage.nextCursor! }).items).toHaveLength(40)
    expect(repository.listSessions({ workspaceId: second.id, query: 'Cinematic' }).items).toEqual([])
    expect(repository.listSessions({ workspaceId: first.id, query: 'Cinematic', limit: 100 }).items).toHaveLength(85)
    const scoped = await searchConversationSessions({ sessionsPath: path.join(directory, 'owner', 'sessions'),
      query: 'Cinematic', workspaceId: second.id, includeCurrentSession: true })
    expect(scoped.searchedSessions).toBe(0)
    const related = await searchConversationSessions({ sessionsPath: path.join(directory, 'owner', 'sessions'),
      query: 'Cinematic', workspaceId: first.id, includeCurrentSession: true })
    expect(related.searchedSessions).toBe(85)
    close(repository)
    repository = open()
    expect(repository.workspaces.get(first.id)?.brief).toBe('Build my assistant')
    expect(open('other-owner').workspaces.list()).toEqual([])
    expect(repository.workspaces.remove(first.id)).toHaveLength(85)
    expect(repository.readSession('project-0')).not.toHaveProperty('workspaceId')
    expect(repository.readMessage('project-0', 'message-0')?.message).toBe('Cinematic assistant')
    expect(repository.listRecents({ limit: 100 }).items).toHaveLength(87)
  })

  it('orders explicit and inherited workspace pins consistently across pages and restarts', () => {
    let repository = open()
    const inherited = repository.workspaces.create({ name: 'Leon', brief: '', resources: [] })
    const explicit = repository.workspaces.create({ name: 'Videos', brief: '', resources: [] })
    repository.saveSession({ ...session('child', 1), workspaceId: inherited.id, isPinned: true })
    repository.saveSession(session('recent', Date.now() + 1_000))
    repository.workspaces.setPinned(explicit.id, true)
    const first = repository.listRecents({ limit: 1 })
    const second = repository.listRecents({ limit: 1, cursor: first.nextCursor! })
    expect([first.items[0]!.value.id, second.items[0]!.value.id].sort()).toEqual([explicit.id, inherited.id].sort())
    expect(repository.workspaces.list().find((item) => item.id === inherited.id)).toMatchObject({ isPinned: true, isExplicitlyPinned: false })
    repository.workspaces.setPinned(inherited.id, true)
    repository.saveSession({ ...session('child', 1), workspaceId: inherited.id, isPinned: false })
    close(repository)
    repository = open()
    expect(repository.workspaces.list().find((item) => item.id === inherited.id)).toMatchObject({ isPinned: true, isExplicitlyPinned: true })
    repository.workspaces.setPinned(inherited.id, false)
    expect(repository.workspaces.list().find((item) => item.id === inherited.id)?.isPinned).toBe(false)
    expect(repository.getPinnedSessionCount()).toBe(0)
    expect(open('other-owner').workspaces.list()).toEqual([])
  })

  it('compares consecutive replies across history pages and preserves gaps in context measurements', () => {
    const repository = open()
    repository.saveSession(session('chat'))
    repository.saveSession(session('other'))
    const reply = { who: 'leon' as const, message: 'Answer', isAddedToHistory: true }
    repository.upsertMessage('chat', {
      ...reply, messageId: 'first', agentResponseTrace: {
        planSteps: [], toolCalls: [], metrics: { contextUsedTokens: 600, finalAnswerOutputTokens: 50 }
      }
    })
    repository.upsertMessage('chat', { ...reply, messageId: 'artifacts:first' })
    repository.upsertMessage('chat', { ...reply, messageId: 'notification', origin: 'pulse' })
    repository.upsertMessage('chat', { ...reply, messageId: 'draft', isAddedToHistory: false })
    repository.upsertMessage('other', { ...reply, messageId: 'other-reply' })
    repository.upsertMessage('chat', { ...reply, messageId: 'second' })

    expect(repository.readSnapshot('chat', { limit: 1 }).messages.items.map((item) => item.messageId))
      .toEqual(['second'])
    expect(repository.readPreviousTurnContext('chat', 'first')).toBeNull()
    expect(repository.readPreviousTurnContext('chat', 'second')).toEqual({ atAnswer: 650 })
    expect(repository.readPreviousTurnContext('other', 'other-reply')).toBeNull()

    repository.upsertMessage('chat', { ...reply, messageId: 'third' })
    expect(repository.readPreviousTurnContext('chat', 'third')).toEqual({})
  })

  it('refreshes the retained session estimate while preserving the recorded request input', () => {
    const repository = open()
    repository.saveSession(session('chat'))
    const metrics = {
      inputTokens: 850, outputTokens: 50, totalTokens: 900, durationMs: 2_000, tokensPerSecond: 25,
      contextUsedTokens: 800, contextUsageEstimated: false, sessionContextTokens: 860
    }
    repository.upsertMessage('chat', {
      who: 'leon', messageId: 'answer', message: 'I checked the receipt.', isAddedToHistory: true,
      llmMetrics: metrics, agentResponseTrace: { id: 'trace', planSteps: [], toolCalls: [], metrics }
    })
    expect(repository.updateSessionContextTokens('chat', 'trace', 320)).toBe('answer')
    close(repository)

    const reopened = open()
    for (const summary of [true, false]) {
      const saved = reopened.readMessage('chat', 'answer', { summary })
      expect(saved?.llmMetrics).toEqual({ ...metrics, sessionContextTokens: 320 })
      expect(saved?.agentResponseTrace?.metrics).toEqual(saved?.llmMetrics)
    }
  })

  it('persists late preparation outcomes only on the originating accepted call without changing answer metadata', () => {
    const repository = open()
    repository.saveSession(session('chat'))
    const preparation = { status: PreparationStatus.Downloading, detail: 'Downloading.', executionId: 'download', completed: 40, total: 100 }
    const call = { id: 'tool', name: 'speech.asr.transcribe', status: 'running' as const, preparation }
    repository.upsertMessage('chat', { who: 'leon', messageId: 'answer', message: 'We can keep talking.', isAddedToHistory: true,
      agentResponseTrace: { id: 'answer', planSteps: [], toolCalls: [call], metrics: { durationMs: 7_000 } } })
    const original = repository.readMessage('chat', 'answer')!
    const metadata = repository.readSession('chat')
    repository.updateToolPreparation('chat', 'answer', { ...call, status: 'success', durationMs: 30_000,
      preparation: { ...preparation, status: PreparationStatus.Ready, detail: 'Files ready.' } })
    const saved = repository.readMessage('chat', 'answer')!
    expect(saved.message).toBe(original.message)
    expect(saved.sentAt).toBe(original.sentAt)
    expect(saved.agentResponseTrace!.metrics).toEqual(original.agentResponseTrace!.metrics)
    expect(saved.agentResponseTrace!.toolCalls[0]!.preparation!.status).toBe('ready')
    expect(repository.readSession('chat')).toEqual(metadata)
    repository.updateToolPreparation('chat', 'answer', { ...call, preparation: { ...preparation, executionId: 'other' } })
    expect(repository.readMessage('chat', 'answer')).toEqual(saved)
    expect(open().readMessages('chat', { summary: true }).items[0]!.agentResponseTrace!.toolCalls[0]!.preparation!.status).toBe('ready')
    repository.deleteSession('chat')
    repository.updateToolPreparation('chat', 'answer', call)
    expect(repository.readMessage('chat', 'answer')).toBeNull()
  })

  it('accepts a visual answer once with durable receipts, ordinary owner context and profile isolation', () => {
    let repository = open()
    repository.saveSession(session('chat'))
    repository.upsertMessage('chat', { who: 'owner', messageId: 'owner', message: 'Help me choose.', isAddedToHistory: true })
    repository.upsertMessage('chat', { who: 'leon', messageId: 'answer', message: 'How would you like to start?',
      answerParts: auroraParts('owner'), isAddedToHistory: true }, { sentAt: Date.now() })
    const input = { id: crypto.randomUUID(), surfaceId: 'surface-one', nodeId: 'choice', revision: 1, values: ['quiet'] }
    const first = repository.acceptAuroraSubmission('chat', 'answer', input, true)
    expect(first.created).toBe(true)
    expect(first.command.query).toBe('How would you like to start?\nA quiet morning')
    const other = open()
    expect(other.acceptAuroraSubmission('chat', 'answer', input, false).created).toBe(false)
    expect(other.readContextMessages('chat', 10).at(-1)?.message).toBe(first.command.query)
    expect(other.readContextMessages('chat', 10).every((record) => !record.answerParts)).toBe(true)
    expect(() => other.acceptAuroraSubmission('chat', 'answer', { ...input, id: crypto.randomUUID() }, true)).toThrow('already been answered')
    expect(() => other.acceptAuroraSubmission('chat', 'answer', { ...input, values: ['creative'] }, true)).toThrow('already been answered')
    close(repository)
    repository = open()
    const saved = repository.readMessages('chat', { summary: true }).items.find((record) => record.messageId === 'answer')!
    expect(saved.answerParts).toEqual(first.answerParts)
    expect(repository.acceptAuroraSubmission('chat', 'answer', input, true).created).toBe(false)
    const foreign = open('other-owner')
    expect(() => foreign.acceptAuroraSubmission('chat', 'answer', input, true)).toThrow('no longer available')
    expect(foreign.readSession('chat')).toBeNull()
  })

  it('rejects stale, unfinished, invalid or deleted visual controls without creating owner commands', () => {
    const repository = open()
    repository.saveSession(session('chat'))
    repository.upsertMessage('chat', { who: 'owner', messageId: 'owner', message: 'Choose.', isAddedToHistory: true })
    const parts = auroraParts('owner')
    repository.upsertMessage('chat', { who: 'leon', messageId: 'answer', message: 'Choose.', answerParts: parts, isAddedToHistory: true })
    const input = { id: crypto.randomUUID(), surfaceId: 'surface-one', nodeId: 'choice', revision: 1, values: ['quiet'] }
    const before = repository.readMessages('chat').items.length
    expect(() => repository.acceptAuroraSubmission('chat', 'answer', { ...input, revision: 2 }, true)).toThrow('no longer active')
    expect(() => repository.acceptAuroraSubmission('chat', 'answer', { ...input, values: ['unknown'] }, true)).toThrow('check your answers')
    expect(() => repository.acceptAuroraSubmission('chat', 'answer', input, false)).toThrow('no longer active')
    expect(repository.readMessages('chat').items).toHaveLength(before)
    repository.upsertMessage('chat', { who: 'owner', messageId: 'next', message: 'Something else.', isAddedToHistory: true })
    expect(() => repository.acceptAuroraSubmission('chat', 'answer', input, true)).toThrow('no longer active')
    repository.upsertMessage('chat', { who: 'leon', messageId: 'answer', message: 'Edited answer.', isAddedToHistory: true })
    expect(repository.readMessage('chat', 'answer')?.answerParts).toBeUndefined()
    expect(() => repository.acceptAuroraSubmission('chat', 'answer', input, true)).toThrow('no longer available')
  })

  afterEach(async () => {
    for (const repository of repositories) {
      repository.close()
    }
    repositories.clear()
    await fs.rm(directory, { recursive: true, force: true })
  })

  it('rotates mindset lines atomically across sessions and connections, surviving reopen without repeats', () => {
    let repository = open()
    repository.saveSession(session('one'))
    repository.saveSession(session('two'))
    const other = open()
    const texts: string[] = []
    for (let index = 0; index < FYI_VISIONS.length * 2; index++) {
      if (index === 7) {
        close(repository)
        repository = open()
      }
      const connection = index % 2 ? repository : other
      const sessionId = index % 2 ? 'one' : 'two'
      const messageId = `answer-${index}`
      connection.upsertMessage(sessionId, { who: 'leon', messageId, message: 'Done.', isAddedToHistory: true })
      const metadata = connection.readSession(sessionId)
      const footer = connection.saveFyi(sessionId, messageId, 'Done.', null)!
      expect(footer.kind).toBe(FyiKind.Vision)
      expect(connection.readSession(sessionId)).toEqual(metadata)
      expect(connection.readMessage(sessionId, messageId)?.fyi).toEqual(footer)
      expect(connection.readMessages(sessionId, { summary: true }).items.at(-1)?.fyi).toEqual(footer)
      expect(connection.saveFyi(sessionId, messageId, 'Done.', null)).toBeNull()
      texts.push(footer.text)
    }
    expect(new Set(texts.slice(0, FYI_VISIONS.length)).size).toBe(FYI_VISIONS.length)
    expect(new Set(texts.slice(FYI_VISIONS.length)).size).toBe(FYI_VISIONS.length)
    expect(texts[FYI_VISIONS.length]).not.toBe(texts[FYI_VISIONS.length - 1])
  })

  it('rejects stale or deleted FYI targets and keeps accepted footers out of model context', () => {
    const repository = open()
    repository.saveSession(session('chat'))
    repository.upsertMessage('chat', { who: 'leon', messageId: 'answer', message: 'Accepted.', isAddedToHistory: true })
    const footer = { kind: FyiKind.Fact, text: 'FYI, a grounded fact.' }
    expect(repository.saveFyi('chat', 'missing', 'Accepted.', footer)).toBeNull()
    expect(repository.saveFyi('chat', 'answer', 'Earlier draft.', footer)).toBeNull()
    expect(repository.saveFyi('chat', 'answer', 'Accepted.', footer)).toEqual(footer)
    expect(repository.readContextMessages('chat', 5)[0]).not.toHaveProperty('fyi')
    expect(open('another').saveFyi('chat', 'answer', 'Accepted.', footer)).toBeNull()
    repository.upsertMessage('chat', { who: 'leon', messageId: 'answer', message: 'Edited.', isAddedToHistory: true })
    expect(repository.readMessage('chat', 'answer')?.fyi).toBeUndefined()
    expect(repository.saveFyi('chat', 'answer', 'Accepted.', footer)).toBeNull()
    repository.deleteSession('chat')
    expect(repository.saveFyi('chat', 'answer', 'Edited.', footer)).toBeNull()
  })

  it('reads bounded invocation previews and complete bodies independently within their session and profile', () => {
    const repository = open()
    repository.saveSession(session('chat'))
    repository.saveSession(session('other'))
    const output = '你🙂'.repeat(TOOL_CONTENT_PREVIEW_CHARACTERS)
    const commandOutput = `start\n${'line\n'.repeat(8_000)}finished`
    repository.upsertMessage('chat', {
      who: 'leon', message: 'Done', messageId: 'answer', isAddedToHistory: true,
      agentResponseTrace: { id: 'trace', planSteps: [], toolCalls: [
        { id: 'one', name: 'test.read', status: 'success', input: { query: 'hello' }, output, commandOutput },
        { id: 'two', name: 'test.edit', status: 'success', input: JSON.stringify({ path: 'hello.ts', changes: [{ oldText: 'a', newText: 'b' }] }),
          output: { result: { success: true, data: { changed: true, diff: '-a\n+b', diffTruncated: false } } } },
        { id: 'three', name: 'test.read', status: 'success', output: {
          result: { success: true, data: { path: 'hello.ts', content: 'const answer = 42\n', contentHash: 'hash' } }
        } },
        { id: 'four', name: 'test.boolean', status: 'success', input: false, output: true }
      ] }
    })
    const preview = repository.readToolContents('chat', 'trace', 'one')!
    expect(Array.from(preview.output.text)).toHaveLength(TOOL_CONTENT_PREVIEW_CHARACTERS)
    expect(preview.output.truncated).toBe(true)
    expect(preview.commandOutput?.text.endsWith('finished')).toBe(true)
    expect(preview.commandOutput?.truncated).toBe(true)
    expect(JSON.parse(preview.input.text)).toEqual({ query: 'hello' })
    expect(preview.hasChanges).toBe(false)
    const complete = repository.readToolContents('chat', 'answer', 'one', true)!
    expect(complete.output.text).toBe(output)
    expect(complete.output.truncated).toBe(false)
    expect(complete.commandOutput?.text).toBe(commandOutput)
    expect(repository.readToolContents('chat', 'trace', 'two')?.hasChanges).toBe(true)
    expect(repository.readToolContents('chat', 'trace', 'two')?.input.language).toBe('json')
    expect(repository.readToolContents('chat', 'trace', 'three')?.displayOutput).toMatchObject({ text: 'const answer = 42\n', language: 'ts', truncated: false })
    expect(repository.readToolContents('chat', 'trace', 'four')).toMatchObject({ input: { text: 'false' }, output: { text: 'true' } })
    expect(repository.readToolContents('chat', 'trace', 'missing')).toBeNull()
    expect(repository.readToolContents('other', 'trace', 'one')).toBeNull()
    expect(open('another-profile').readToolContents('chat', 'trace', 'one')).toBeNull()
  })

  it('projects readable Markdown separately from raw results and preserves bounded live document heads', () => {
    const repository = open()
    repository.saveSession(session('documents'))
    const text = `# A useful guide\n\n${'An idea worth keeping.\n\n'.repeat(1_200)}End of document.`
    const sources = [{ url: 'https://example.com/guide', title: 'A guide' }]
    repository.upsertMessage('documents', {
      who: 'leon', message: 'Ready.', messageId: 'documents-answer', isAddedToHistory: true,
      agentResponseTrace: { id: 'documents-trace', planSteps: [], toolCalls: [
        { id: 'search', name: 'test.search', status: 'success',
          output: { result: { content: text, sources } }, commandOutput: 'Old progress and source listings.' },
        { id: 'page', name: 'test.page', status: 'success',
          output: { result: { data: { text, format: 'markdown', path: 'document.md' } } } },
        { id: 'live', name: 'test.document', status: 'running',
          output: { output: 'Latest chunk.', format: 'markdown' }, commandOutput: text }
      ] }
    })

    for (const id of ['search', 'page']) {
      const preview = repository.readToolContents('documents', 'documents-answer', id)!
      expect(preview.displayOutput).toMatchObject({ language: 'markdown', truncated: true })
      expect(preview.displayOutput?.text).toBe(text.slice(0, TOOL_CONTENT_PREVIEW_CHARACTERS))
      const full = repository.readToolContents('documents', 'documents-answer', id, true)!
      expect(full.displayOutput).toMatchObject({ text, language: 'markdown', truncated: false })
      expect(full.output.language).toBe('json')
      if (id === 'search') {
        expect(JSON.parse(full.output.text)).toEqual({ result: { content: text, sources } })
      }
    }

    const live = repository.readToolContents('documents', 'documents-answer', 'live')!
    expect(live.commandOutput).toMatchObject({ language: 'markdown', truncated: true,
      text: text.slice(0, TOOL_CONTENT_PREVIEW_CHARACTERS) })
    expect(live.displayOutput).toBeUndefined()
  })

  it('pages complete visible source text without gaps, disclosures or cross-session access', async () => {
    const repository = open()
    repository.saveSession(session('report'))
    repository.saveSession(session('other'))
    const text = `Caldera report opening.\n${'Operational notes 你🙂. '.repeat(1_100)}\nFinal decision: retain the offline export.`
    repository.upsertMessage('report', {
      who: 'owner', message: text, messageId: 'source', isAddedToHistory: true
    })
    repository.upsertMessage('report', {
      who: 'leon', message: 'Private reasoning', messageId: 'hidden', isAddedToHistory: false
    })

    const search = await searchConversationSessions({
      sessionsPath: path.join(directory, 'owner', 'sessions'),
      query: 'Final decision', includeCurrentSession: true
    })
    const match = search.hits[0]!.match
    expect(match).toMatchObject({ messageId: 'source', isTruncated: true })
    expect(repository.readMessageText('report', 'source', {
      offset: match.excerptStart, limit: 1_000
    })?.text).toBe(match.message)

    const pages = []
    let offset: number | null = 0
    while (offset !== null) {
      const page: ArchiveMessagePage = repository.readMessageText('report', 'source', { offset, limit: 777 })!
      expect(page).toMatchObject({ sessionId: 'report', messageId: 'source', who: 'owner', offset })
      expect(Array.from(page.text).length).toBeLessThanOrEqual(777)
      expect(page.totalCharacters).toBe(Array.from(text).length)
      pages.push(page.text)
      offset = page.nextOffset
    }
    expect(pages.join('')).toBe(text)
    expect(Array.from(repository.readMessageText('report', 'source', { limit: 1_000_000 })!.text))
      .toHaveLength(MAXIMUM_ARCHIVE_PAGE_CHARACTERS)
    expect(repository.readMessageText('other', 'source')).toBeNull()
    expect(open('another-profile').readMessageText('report', 'source')).toBeNull()
    expect(repository.readMessageText('report', 'hidden')).toBeNull()
    expect(repository.readMessageText('report', 'missing')).toBeNull()
    expect(() => repository.readMessageText('report', 'source', { offset: -1 })).toThrow('offset')
    expect(() => repository.readMessageText('report', 'source', { limit: 0 })).toThrow('limits')
    expect(() => repository.readMessageText('report', 'source', { offset: text.length + 1 })).toThrow('beyond')
  })

  it('reads ordered source fragments across messages with bounded text and stable continuation', () => {
    const repository = open()
    repository.saveSession(session('book'))
    const sources = ['Opening 你🙂.', 'Middle chapter.', 'Closing decision.']
    for (const [index, message] of sources.entries()) {
      repository.upsertMessage('book', {
        who: 'owner', message, messageId: `part-${index}`, isAddedToHistory: true
      })
      repository.upsertMessage('book', {
        who: 'leon', message: 'Acknowledged.', messageId: `reply-${index}`, isAddedToHistory: true
      })
    }
    repository.upsertMessage('book', {
      who: 'leon', message: 'Private reasoning', messageId: 'hidden', isAddedToHistory: false
    })
    const first = repository.readSessionText('book', { limit: 5 })!
    expect(first.messages).toHaveLength(1)
    expect(first.messages[0]?.text).toBe('Openi')
    expect(first.nextCursor).toBeTypeOf('string')
    repository.upsertMessage('book', {
      who: 'owner', message: 'A later revision.', messageId: 'later', isAddedToHistory: true
    })
    const fragments = [...first.messages]
    let cursor = first.nextCursor
    while (cursor !== null) {
      const page = repository.readSessionText('book', { cursor, limit: 5 })!
      expect(page.messages.reduce((sum, message) => sum + Array.from(message.text).length, 0))
        .toBeLessThanOrEqual(5)
      fragments.push(...page.messages)
      cursor = page.nextCursor
    }
    expect(fragments.every((message) => message.who === 'owner')).toBe(true)
    expect(fragments.map((message) => message.text).join('')).toBe(sources.join(''))
    for (const [index, text] of sources.entries()) {
      expect(fragments.filter((message) => message.messageId === `part-${index}`)
        .map((message) => message.text).join('')).toBe(text)
    }
    expect(repository.readSessionText('missing')).toBeNull()
    expect(open('another-profile').readSessionText('book')).toBeNull()
    repository.saveSession(session('other'))
    expect(() => repository.readSessionText('other', { cursor: first.nextCursor! })).toThrow('cursor')
    expect(() => repository.readSessionText('book', { cursor: first.nextCursor!, role: 'both' })).toThrow('cursor')
    expect(() => repository.readSessionText('book', { cursor: 'invalid' })).toThrow('cursor')
    expect(() => repository.readSessionText('book', { limit: 0 })).toThrow('limit')
  })

  it('imports legacy sessions once, preserves their files, and survives reopening', async () => {
    const root = path.join(directory, 'owner', 'sessions')
    await fs.mkdir(path.join(root, 'legacy'), { recursive: true })
    const index = JSON.stringify({ activeSessionId: 'legacy', sessions: [session('legacy')] })
    const history = JSON.stringify([{
      who: 'owner', message: 'Remember the camera', sentAt: 10, isAddedToHistory: true
    }])
    await fs.writeFile(path.join(root, 'index.json'), index)
    await fs.writeFile(path.join(root, 'legacy', 'conversation_log.json'), history)
    const first = open()

    expect(first.readIndex()?.activeSessionId).toBe('legacy')
    expect(first.readAllMessages('legacy')).toHaveLength(1)
    close(first)
    const reopened = open()
    expect(reopened.readAllMessages('legacy')).toHaveLength(1)
    expect(await fs.readFile(path.join(root, 'index.json'), 'utf8')).toBe(index)
    expect(await fs.readFile(path.join(root, 'legacy', 'conversation_log.json'), 'utf8'))
      .toBe(history)
    expect(reopened.listSessions({ query: 'camera' }).items[0]?.id).toBe('legacy')
  })

  it('rolls back incomplete migration and retries without duplicating earlier sessions', async () => {
    const root = path.join(directory, 'owner', 'sessions')
    await fs.mkdir(path.join(root, 'broken'), { recursive: true })
    await fs.writeFile(path.join(root, 'index.json'), JSON.stringify({
      sessions: [session('good'), session('broken')], activeSessionId: 'good'
    }))
    await fs.writeFile(path.join(root, 'broken', 'conversation_log.json'), 'invalid')

    expect(() => open()).toThrow()
    await fs.writeFile(path.join(root, 'broken', 'conversation_log.json'), '[]')
    expect(open().readIndex()?.sessions.map((entry) => entry.id).sort())
      .toEqual(['broken', 'good'])
  })

  it('isolates profiles, retains history beyond model limits, and pages without duplicates', () => {
    const first = open('first')
    const second = open('second')
    first.saveSession(session('same-id'))
    second.saveSession(session('same-id'))

    for (let index = 0; index < 1_050; index += 1) {
      first.upsertMessage('same-id', {
        who: 'owner', message: `Message ${index}`, isAddedToHistory: true
      }, { sentAt: index + 1 })
    }

    expect(first.readAllMessages('same-id')).toHaveLength(1_050)
    expect(first.readRecentMessages('same-id', 256)).toHaveLength(256)
    expect(first.readSession('same-id')?.messageCount).toBe(1_050)
    expect(second.readAllMessages('same-id')).toEqual([])
    const latest = first.readMessages('same-id', { limit: 30 })
    const previous = first.readMessages('same-id', { limit: 30, before: latest.nextCursor! })
    expect(latest.items[0]?.message).toBe('Message 1020')
    expect(previous.items.at(-1)?.message).toBe('Message 1019')
    expect(new Set([...latest.items, ...previous.items].map((record) => record.messageId)).size)
      .toBe(60)
    const newer = first.readMessages('same-id', { limit: 30, after: previous.previousCursor! })
    expect(newer.items.map((record) => record.messageId)).toEqual(latest.items.map((record) => record.messageId))
    expect(newer.previousCursor).toBeNull()
  })

  it('uses indexed session cursors with pinned sessions first and rejects invalid cursors', () => {
    const repository = open()
    repository.saveSession(session('old', 1))
    repository.saveSession(session('new', 2))
    repository.saveSession({ ...session('pinned', 0), isPinned: true })
    const first = repository.listSessions({ limit: 1 })
    const next = repository.listSessions({ limit: 1, cursor: first.nextCursor! })

    expect(first.items[0]?.id).toBe('pinned')
    expect(next.items[0]?.id).toBe('new')
    expect(() => repository.listSessions({ cursor: 'invalid' })).toThrow()
    expect(() => repository.readMessages('new', { before: 'NaN' })).toThrow()
  })

  it('pages matching turns and normalized titles by phrase and recency', () => {
    const repository = open()
    const entries = [
      { ...session('exact', 1), title: 'Sharing - context' },
      { ...session('prefix', 2), title: 'Sharing / context notes' },
      { ...session('substring', 3), title: 'Notes on sharing context' },
      { ...session('terms', 4), title: 'Context while sharing notes' },
      { ...session('recent-content', 90), title: 'Our workbench', isPinned: true },
      { ...session('older-content', 80), title: 'Our earlier work' },
      { ...session('partial', 100), title: 'Sharing alone' }
    ]
    for (const entry of entries) {
      repository.saveSession(entry)
    }
    for (const id of ['recent-content', 'older-content']) {
      repository.upsertMessage(id, {
        who: 'owner', messageId: `${id}:source`, isAddedToHistory: true,
        message: `${'An unrelated paragraph. '.repeat(1_000)}Latest notes about sharing - context with care. ${'More notes. '.repeat(100)}`
      }, { sentAt: id === 'recent-content' ? 90 : 80 })
    }
    repository.upsertMessage('exact', {
      who: 'owner', messageId: 'loose', message: 'Sharing notes about context.', isAddedToHistory: true
    }, { sentAt: 200 })
    repository.upsertMessage('partial', {
      who: 'leon', messageId: 'hidden', message: 'Hidden sharing context', isAddedToHistory: false
    })
    const ids: string[] = []
    let cursor: string | null = null
    do {
      const page = repository.listSessions({ query: 'sharing context', limit: 2, ...(cursor ? { cursor } : {}) })
      ids.push(...page.items.map((item) => item.id))
      for (const item of page.items) {
        const excerpt = page.searchMatches?.[item.id]?.excerpt
        if (item.id.endsWith('content')) {
          expect(excerpt).toContain('sharing - context')
          expect(Array.from(excerpt!).length).toBeLessThanOrEqual(MAXIMUM_SESSION_SEARCH_EXCERPT_CHARACTERS)
          expect(excerpt).not.toContain('Hidden')
        } else {
          expect(excerpt).toBeUndefined()
        }
      }
      cursor = page.nextCursor
    } while (cursor)
    expect(ids).toEqual(['recent-content', 'older-content', 'substring', 'prefix', 'exact', 'terms'])
    expect(new Set(ids).size).toBe(ids.length)
    expect(repository.listSessions().items[0]?.id).toBe('recent-content')
    expect(repository.listSessions().searchMatches).toBeUndefined()
    expect(open('another').listSessions({ query: 'sharing context' }).items).toEqual([])
    const first = repository.listSessions({ query: 'sharing context', limit: 1 })
    expect(() => repository.listSessions({ query: 'context sharing', cursor: first.nextCursor! })).toThrow('cursor')
    expect(() => repository.listSessions({ cursor: first.nextCursor! })).toThrow('cursor')
    expect(() => repository.listSessions({ query: 'sharing context', cursor: repository.listSessions({ limit: 1 }).nextCursor! })).toThrow('cursor')
    const compact = repository.listSessions({ query: 'sharingcontext', limit: 1 })
    expect(() => repository.listSessions({ query: 'sharing-context', cursor: compact.nextCursor! })).toThrow('cursor')
  })

  it('prefers recent phrases over stronger passages and newer scattered terms', () => {
    const repository = open()
    repository.saveSession({ ...session('title', 1), title: 'Sharing - context' })
    const entries = [
      { id: 'older-phrase', time: 10, message: 'Sharing - context.' },
      { id: 'newer-phrase', time: 20, message: 'Sharing - context.' },
      { id: 'best-source', time: 30, message: 'Best passage: sharing - context, with care.' },
      { id: 'verbose-phrase', time: 80, message: `Sharing context. ${'Other notes. '.repeat(100)}` },
      { id: 'loose-strong', time: 100, message: 'Sharing notes about context.' },
      { id: 'loose-weak', time: 1_000, message: `Sharing ${'Other notes. '.repeat(1_000)}context.` }
    ]
    for (const entry of entries) {
      repository.saveSession(session(entry.id, entry.time))
      repository.upsertMessage(entry.id, {
        who: 'owner', messageId: entry.id, message: entry.message, isAddedToHistory: true
      }, { sentAt: entry.time })
    }
    repository.upsertMessage('best-source', {
      who: 'leon', messageId: 'newer-noise', isAddedToHistory: true,
      message: `Newer loose mention: sharing ${'Other notes. '.repeat(200)}context.`
    }, { sentAt: 2_000 })
    const ids: string[] = []
    let cursor: string | null = null
    do {
      const page = repository.listSessions({ query: 'sharing context', limit: 2, ...(cursor ? { cursor } : {}) })
      ids.push(...page.items.map((item) => item.id))
      if (page.searchMatches?.['best-source']) {
        expect(page.searchMatches['best-source'].excerpt).toContain('Best passage: sharing - context')
        expect(page.searchMatches['best-source'].excerpt).not.toContain('Newer loose mention')
      }
      cursor = page.nextCursor
    } while (cursor)
    expect(ids).toEqual([
      'verbose-phrase', 'best-source', 'newer-phrase', 'older-phrase',
      'title', 'loose-weak', 'loose-strong'
    ])
    expect(repository.listSessions({ query: 'shar con' }).items.map((item) => item.id)).toEqual([
      'verbose-phrase', 'best-source', 'newer-phrase', 'older-phrase',
      'loose-weak', 'loose-strong', 'title'
    ])
    const first = repository.listSessions({ query: 'sharing context', limit: 1 })
    const malformed = JSON.parse(Buffer.from(first.nextCursor!, 'base64url').toString('utf8'))
    malformed.score = 'not-a-score'
    expect(() => repository.listSessions({
      query: 'sharing context', cursor: Buffer.from(JSON.stringify(malformed)).toString('base64url')
    })).toThrow('cursor')
  })

  it('uses the latest matching message for both ranking and excerpts even when the title matches', () => {
    const repository = open()
    repository.saveSession({ ...session('old', 1), title: 'Camera' })
    repository.saveSession(session('recent', 2))
    for (const [id, sentAt, message] of [
      ['old', 3, 'Camera.'],
      ['recent', 5, 'Latest camera research with detailed notes.'],
      ['recent', 4, 'Camera.'],
      ['old', 6, 'Unrelated follow-up.']
    ] as const) {
      repository.upsertMessage(id, {
        who: 'owner', messageId: String(sentAt), message, isAddedToHistory: true
      }, { sentAt })
    }

    const first = repository.listSessions({ query: 'camera', limit: 1 })
    expect(first.items.map((item) => item.id)).toEqual(['recent'])
    expect(first.searchMatches?.['recent']?.excerpt).toContain('Latest camera research')
    const rest = repository.listSessions({ query: 'camera', cursor: first.nextCursor! })
    expect(rest.items.map((item) => item.id)).toEqual(['old'])
    expect(rest.searchMatches?.['old']?.excerpt).toBe('Camera.')
  })

  it('continues content ranking when unrelated sessions change the full-text statistics', () => {
    const repository = open()
    for (const [id, message] of [
      ['brief', 'Sharing context.'],
      ['medium', 'Sharing context with care.'],
      ['long', 'Sharing context with a few more useful details.']
    ] as const) {
      repository.saveSession(session(id))
      repository.upsertMessage(id, {
        who: 'owner', messageId: id, message, isAddedToHistory: true
      }, { sentAt: 1 })
    }
    const first = repository.listSessions({ query: 'sharing context', limit: 1 })
    expect(first.items.map((item) => item.id)).toEqual(['brief'])
    repository.saveSession(session('unrelated'))
    for (let index = 0; index < 10; index += 1) {
      repository.upsertMessage('unrelated', {
        who: 'owner', messageId: `unrelated-${index}`,
        message: 'A separate topic with other words.', isAddedToHistory: true
      })
    }
    const rest = repository.listSessions({ query: 'sharing context', cursor: first.nextCursor! })
    expect(rest.items.map((item) => item.id)).toEqual(['medium', 'long'])
  })

  it('preserves repeated query words when prioritizing phrases', () => {
    const repository = open()
    repository.saveSession(session('phrase', 1))
    repository.saveSession(session('single', 100))
    repository.upsertMessage('phrase', {
      who: 'owner', messageId: 'phrase', isAddedToHistory: true,
      message: `Red red. ${'Other notes. '.repeat(100)}`
    }, { sentAt: 1 })
    repository.upsertMessage('single', {
      who: 'owner', messageId: 'single', message: 'Red now.', isAddedToHistory: true
    }, { sentAt: 100 })
    expect(repository.listSessions({ query: 'red red' }).items.map((item) => item.id)).toEqual(['phrase', 'single'])
  })

  it('centers bounded excerpts on indexed matches even beside very long tokens', () => {
    const repository = open()
    repository.saveSession(session('notes'))
    repository.upsertMessage('notes', {
      who: 'leon', messageId: 'source', isAddedToHistory: true,
      message: `${'x'.repeat(5_000)} sharing - context with care.`
    })
    const excerpt = repository.listSessions({ query: 'sharing context' }).searchMatches?.['notes']?.excerpt
    expect(excerpt).toContain('sharing - context')
    expect(excerpt).toMatch(/^…/)
    expect(Array.from(excerpt!).length).toBeLessThanOrEqual(MAXIMUM_SESSION_SEARCH_EXCERPT_CHARACTERS)
  })

  it('folds title accents, Unicode forms and separators without interpreting full-text operators', () => {
    const repository = open()
    repository.saveSession({ ...session('unicode'), title: 'Café / ＧＰＴ-６.１ notes' })
    for (const query of ['cafe gpt61', 'GPT 6.1 CAFÉ', 'cafe - gpt 61']) {
      expect(repository.listSessions({ query }).items.map((item) => item.id)).toEqual(['unicode'])
    }
    expect(repository.listSessions({ query: 'gpt62' }).items).toEqual([])
    expect(repository.listSessions({ query: '" OR NOT *' }).items).toEqual([])
  })

  it('recalls complete visible owner queries in durable sequence order with bounded text pages', () => {
    const repository = open()
    repository.saveSession(session('chat'))
    repository.saveSession(session('other'))
    const write = (id: string, message: string, who: MessageLog['who'] = 'owner', visible = true): void => {
      repository.upsertMessage('chat', {
        messageId: id, message, who, isAddedToHistory: visible
      }, { sentAt: 1 })
    }

    write('first', 'First query\nwith newlines')
    write('answer', 'Answer text', 'leon')
    write('hidden', 'Hidden query', 'owner', false)
    write('empty', '')
    write('second', 'Second query')
    write('third', 'Third query')
    repository.upsertMessage('other', { who: 'owner', message: 'Another session', isAddedToHistory: true })
    const latest = repository.readQueryHistory('chat', { limit: 1 })
    expect(latest.items).toEqual([{ messageId: 'third', message: 'Third query' }])
    const previous = repository.readQueryHistory('chat', { before: latest.nextCursor!, limit: 1 })
    expect(previous.items).toEqual([{ messageId: 'second', message: 'Second query' }])
    const oldest = repository.readQueryHistory('chat', { before: previous.nextCursor! })
    expect(oldest).toEqual({ items: [{ messageId: 'first', message: 'First query\nwith newlines' }], nextCursor: null })
    const bounded = repository.readQueryHistory('chat', { characters: 'Third query'.length })
    expect(bounded.items).toEqual(latest.items)
    expect(repository.readQueryHistory('chat', { before: bounded.nextCursor!, characters: 1 }))
      .toEqual({ items: [], nextCursor: null })
    expect(() => repository.readQueryHistory('chat', { before: 'NaN' })).toThrow()
    expect(() => repository.readQueryHistory('chat', { limit: 101 })).toThrow()
    expect(() => repository.readQueryHistory('chat', { characters: Number.MAX_SAFE_INTEGER + 1 })).toThrow()
    expect(repository.readQueryHistory('chat', { characters: Number.MAX_SAFE_INTEGER }).items).toHaveLength(3)
    close(repository)
    expect(open().readQueryHistory('chat', { limit: 1 }).items).toEqual(latest.items)
    expect(open('isolated').readQueryHistory('chat').items).toEqual([])
  })

  it('keeps completed answers authoritative over delayed trace snapshots and loads details on demand', () => {
    const repository = open()
    repository.saveSession(session('chat'))
    const record: Omit<MessageLog, 'sentAt'> = {
      who: 'leon', message: 'Done', isAddedToHistory: true,
      agentResponseTrace: {
        id: 'trace',
        planSteps: [],
        reasoning: [{ id: 'thought', text: 'Visible reasoning', phase: 'agent', startedAt: 1 }],
        toolCalls: [{ id: 'tool', name: 'test.lookup', status: 'success', output: { large: 'body' } }]
      }
    }
    repository.upsertMessage('chat', record, { sentAt: 20 })
    repository.upsertMessage('chat', {
      ...record, message: '', isAddedToHistory: false
    }, { activity: true, refreshSentAt: true })
    repository.upsertMessage('chat', {
      who: 'leon', message: 'Internal-only log', isAddedToHistory: false
    })

    const summary = repository.readMessages('chat', { summary: true }).items[0]!
    expect(repository.readMessages('chat').items).toHaveLength(1)
    expect(repository.readMessages('chat').previousCursor).toBeNull()
    expect(summary.message).toBe('Done')
    expect(summary.agentResponseTrace?.toolCalls[0]?.output).toBeUndefined()
    expect(summary.agentResponseTrace?.reasoning?.[0]?.text).toBe('')
    expect(repository.readMessage('chat', 'trace')?.agentResponseTrace?.toolCalls[0]?.output)
      .toEqual({ large: 'body' })
    expect(repository.readSession('chat')?.messageCount).toBe(1)
    repository.deleteSession('chat')
    expect(repository.readAllMessages('chat')).toEqual([])
    expect(() => repository.upsertMessage('chat', record)).toThrow()
  })

  it('replays stable session-filtered event cursors after the database is reopened', () => {
    const repository = open()
    const first = repository.appendEvent({ session_id: 'first', type: 'progress' })
    const other = repository.appendEvent({ session_id: 'other', type: 'progress' })
    close(repository)
    const reopened = open()
    const next = reopened.appendEvent({ session_id: 'first', type: 'completed' })

    expect(next.sequence).toBeGreaterThan(other.sequence)
    expect(reopened.readEvents(first.sequence, 'first').items)
      .toEqual([{ session_id: 'first', type: 'completed', sequence: next.sequence }])
  })

  it('includes profile-wide state in session replay without leaking another profile or session', () => {
    const owner = open()
    const other = open('other')
    other.appendEvent({ session_id: '', type: 'mood_changed', mood: 'angry' })
    owner.appendEvent({ session_id: 'unselected', type: 'progress' })
    const mood = owner.appendEvent({ session_id: '', type: 'mood_changed', mood: 'tired' })
    const selected = owner.appendEvent({ session_id: 'selected', type: 'progress' })
    expect(owner.readEvents(0, 'selected').items).toEqual([mood, selected])
  })

  it('recovers accepted commands as interrupted without repeating their owner messages', () => {
    const repository = open()
    repository.saveSession(session('chat'))
    expect(repository.acceptCommand('chat', 'command', 'Inspect the project').created).toBe(true)
    expect(repository.acceptCommand('chat', 'command', 'Inspect the project').created).toBe(false)
    expect(() => repository.acceptCommand('chat', 'command', 'Different request')).toThrow()
    close(repository)
    const recovered = open()
    recovered.recoverInterruptedCommands()
    expect(recovered.getLatestCommand('chat')?.status).toBe('interrupted')
    expect(recovered.acceptCommand('chat', 'command', 'Inspect the project').created).toBe(false)
    expect(recovered.readAllMessages('chat')).toHaveLength(1)
  })

  it('bounds durable replay by payload bytes while preserving its monotonic frontier', () => {
    const repository = open()
    const event = repository.appendEvent({ session_id: 'chat', body: 'x'.repeat(17 * 1_024 * 1_024) })
    expect(repository.readEvents().items).toEqual([])
    expect(repository.getReplayBounds().latest).toBe(event.sequence)
    const next = repository.appendEvent({ session_id: 'chat', body: 'Done' })
    expect(next.sequence).toBeGreaterThan(event.sequence)
  })
  it('upserts late memory details without changing the answer, metrics or session ordering', () => {
    const repository = open()
    repository.saveSession(session('source'))
    repository.upsertMessage('source', {
      messageId: 'answer', who: 'leon', message: 'Verified answer.', isAddedToHistory: true,
      agentResponseTrace: { id: 'trace', planSteps: [], toolCalls: [], metrics: { durationMs: 125 } }
    }, { sentAt: 1_000 })
    const before = repository.readSession('source')
    const activity = createMemoryActivity('outcome', MemoryActivityAction.Saved, [{
      id: 'fact', content: 'Caldera contact is Nora.'
    }], 2_000, 12)
    expect(repository.upsertMemoryActivity('source', 'trace', activity)).toBe(true)
    expect(repository.upsertMemoryActivity('source', 'trace', activity)).toBe(true)
    expect(repository.readMessage('source', 'answer')).toMatchObject({
      message: 'Verified answer.', sentAt: 1_000, isAddedToHistory: true,
      agentResponseTrace: { metrics: { durationMs: 125 }, progressMessages: [activity] }
    })
    expect(repository.readSession('source')).toEqual(before)
    expect(repository.upsertMemoryActivity('source', 'deleted-answer', activity)).toBe(false)
    expect(open('other').upsertMemoryActivity('source', 'answer', activity)).toBe(false)
  })

})
