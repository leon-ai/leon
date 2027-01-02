import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import SQLite, { type Database } from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import MemoryManager from '@/core/memory-manager/memory-manager'
import MemoryRepository from '@/core/memory-manager/memory-repository'
import {
  buildLexicalSearchQuery,
  buildQueryTokenSet
} from '@/core/memory-manager/qmd/qmd-retrieval'
import { buildDailyMarkdownSummary } from '@/core/memory-manager/summarizer'
import type { MemoryRecord, MemoryWriteInput } from '@/core/memory-manager/types'
import { upgradeMemoryScope } from '@@/scripts/setup/migrations/2026102907370753-add-temporary-memory-scope.js'
import { DEFAULT_TEMPORARY_MEMORY_POLICY, getTemporaryContextSize } from '@@/bridges/runtime/nodejs/temporary-memory'

const state = vi.hoisted(() => ({
  root: '',
  rows: [] as Array<Record<string, unknown>>,
  settings: {} as Record<string, unknown>,
  prompt: vi.fn()
}))

vi.mock('@/constants', () => ({ CODEBASE_PATH: process.cwd(), MEMORY_EXTRACTION_MAX_BATCH_TURNS: 3 }))
vi.mock('@/config', () => ({
  CONFIG_MANAGER: { getConfig: (): { time_zone: string } => ({ time_zone: 'UTC' }) }
}))
vi.mock('@/helpers/log-helper', () => ({
  LogHelper: { title: vi.fn(), info: vi.fn(), success: vi.fn(), debug: vi.fn(), warning: vi.fn(), error: vi.fn() }
}))
vi.mock('@/core/profile-runtime/profile-paths', () => ({
  getProfilePaths: (): { name: string, memory: string, context: string } => ({
    name: 'memory-test', memory: state.root, context: `${state.root}/context`
  })
}))
vi.mock('@/core/config-states/config-state', () => ({
  CONFIG_STATE: {
    getModelState: (): { getWorkflowProvider: () => string } => ({
      getWorkflowProvider: (): string => 'openai'
    })
  }
}))
vi.mock('@/core', () => ({ LLM_PROVIDER: { prompt: state.prompt, isLLMProviderReady: false } }))
vi.mock('@/core/tool-manager/tool-settings', () => ({
  ToolSettings: { loadToolSettings: (): Record<string, unknown> => state.settings }
}))
vi.mock('@/core/memory-manager/qmd/qmd-store', () => ({
  QMDWriteLockTimeoutError: class extends Error {},
  getQMDStore: vi.fn(async () => ({})),
  updateQMDStore: vi.fn(async () => undefined),
  getQMDStoreStatus: vi.fn(async () => ({ needsEmbedding: 0 })),
  embedQMDStore: vi.fn(async () => undefined),
  runQMDStoreSearch: vi.fn(async ({ collectionNames }: { collectionNames: string[] }) =>
    state.rows.filter((row) => collectionNames.includes(String(row['collection'])))
  )
}))

it('keeps short identifiers distinct from common words in memory searches', () => {
  const query = 'Is B7 in bay C2?'

  expect(buildQueryTokenSet(query)).toEqual(new Set(['b7', 'bay', 'c2']))
  expect(buildLexicalSearchQuery(query)).toBe('b7 bay c2')
})

it('keeps repeated messages at their latest position on a quiet day', () => {
  const summary = buildDailyMarkdownSummary('2026-01-01', [
    { content: 'Owner: Book the train.\nLeon: Confirmed.', sentAt: 2, hasPersistentMemory: false },
    { content: 'Owner: Book the hotel.\nLeon: Confirmed.', sentAt: 1, hasPersistentMemory: false }
  ])

  expect(summary.split('\n').filter((line) => line.startsWith('- '))).toEqual([
    '- Owner: Book the hotel.',
    '- Owner: Book the train.',
    '- Leon: Confirmed.'
  ])
})

describe('memory lifecycle', () => {
  let manager: MemoryManager
  let repository: MemoryRepository

  beforeEach(async () => {
    state.root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'leon-memory-'))
    state.rows = []
    state.settings = {}
    state.prompt.mockReset()
    repository = new MemoryRepository()
    await repository.load(path.join(state.root, 'memory.sqlite'))
    manager = new MemoryManager()
    // Exercise memory operations without scheduling unrelated boot maintenance.
    Object.assign(manager, { repository, _isLoaded: true })
  })

  afterEach(async () => {
    const { db } = repository as unknown as { db: Database }
    db.close()
    await fs.promises.rm(state.root, { recursive: true, force: true })
  })

  async function remember(content: string, options: Partial<MemoryWriteInput> = {}): Promise<MemoryRecord> {
    return manager.remember({
      scope: 'persistent', kind: 'fact', content, sourceType: 'explicit_user',
      sourceRef: 'session:owner:turn:1', ...options
    })
  }

  it('grounds fresh requests in relevant current facts without indexing or exposing unrelated notes', async () => {
    const original = await remember('The workshop entrance is on Mill Road.')
    const current = await remember('The workshop entrance is on Lake Street.', {
      supersedesItemId: original.id
    })

    await remember('The library is on the way to the office.')
    await remember('The workshop entrance was closed last year.', { scope: 'discussion' })

    expect(await manager.getOpeningFacts('Where is the workshop entrance?')).toEqual([
      { id: current.id, content: current.content, source: 'explicit_user' }
    ])
    expect(await manager.getOpeningFacts('Is the shop on the way?')).toEqual([])
    repository.softDeleteById(current.id)
    expect(await manager.getOpeningFacts('Where is the workshop entrance?')).toEqual([])
    expect(state.prompt).not.toHaveBeenCalled()
  })

  it('keeps the facts without a correction ID when several notes match or the ID would crowd out evidence', async () => {
    const long = await remember('Workshop directions: '.padEnd(1_130, 'x'))
    const query = 'What are the workshop directions?'

    expect(await manager.getOpeningFacts(query)).toEqual([
      { content: long.content, source: 'explicit_user' }
    ])

    const first = await remember('My violin lessons are at the music school.')
    const second = await remember('I take extra violin lessons on Saturdays.')
    const lessons = await manager.getOpeningFacts('Where are my violin lessons?')

    expect(lessons).toHaveLength(2)
    expect(lessons).toEqual(expect.arrayContaining([
      { content: first.content, source: 'explicit_user' },
      { content: second.content, source: 'explicit_user' }
    ]))
  })

  it('uses a distinctive inflection only when it points to one current fact', async () => {
    const current = await remember('My rehearsals are at the Civic Center.')
    const query = 'Where is my rehearsal?'

    expect(await manager.getOpeningFacts(query)).toEqual([
      { id: current.id, content: current.content, source: 'explicit_user' }
    ])
    await remember('Summer rehearsals are at the park.')
    expect(await manager.getOpeningFacts(query)).toEqual([])
    const context = path.join(state.root, 'context')
    await fs.promises.mkdir(context, { recursive: true })
    await fs.promises.writeFile(path.join(context, 'OWNER.md'), '## Preferences\n- I prefer morning rehearsals.')

    expect(await manager.getOpeningFacts(query)).toEqual([
      { content: 'I prefer morning rehearsals.', source: 'OWNER.md' }
    ])
    expect(state.prompt).not.toHaveBeenCalled()
  })

  it('uses a short exact term with corroborating inflections only for a unique preference', async () => {
    const current = await remember('Show Luna dates in lists.')
    const query = 'List each Luna date.'

    expect(await manager.getOpeningFacts('Showing a Nova date as a list.')).toEqual([])
    expect(await manager.getOpeningFacts('Show a Nova date.')).toEqual([])
    expect(await manager.getOpeningFacts(query)).toEqual([
      { id: current.id, content: current.content, source: 'explicit_user' }
    ])

    await remember('For Luna, sort lists of dates by venue.')
    expect(await manager.getOpeningFacts(query)).toEqual([])
    expect(state.prompt).not.toHaveBeenCalled()
  })

  it('uses older notes only for an unambiguous match missing from recent context', async () => {
    const location = await remember('My ceramics workshop meets at Linden Hall.')
    await remember('The visiting ceramics workshop meets at River Hall.')
    const choir = await remember('The choir rehearsal is at Cedar Lodge.')

    for (let i = 0; i < 50; i++) {
      await remember(`Archive box ${i} contains my project receipts.`)
    }

    expect(await manager.getOpeningFacts('Where is choir rehearsal?')).toEqual([
      { id: choir.id, content: choir.content, source: 'explicit_user' }
    ])
    expect(await manager.getOpeningFacts('What is my rehearsal budget?')).toEqual([])
    expect(await manager.getOpeningFacts('Where does my ceramics workshop meet?')).toEqual([])

    const current = await remember('My ceramics class moved to Oak Street.', {
      supersedesItemId: location.id
    })

    expect(await manager.getOpeningFacts('Where does my ceramics workshop meet?')).toEqual([
      { id: current.id, content: current.content, source: 'explicit_user' }
    ])
  })

  function queueLocationBackfill(...records: MemoryRecord[]): void {
    const { db } = repository as unknown as { db: Database }
    const insert = db.prepare('INSERT INTO temporary_location_backfill (item_id, expected_updated_at) VALUES (?, ?)')
    for (const record of records) {
      insert.run(record.id, record.updatedAt)
    }
  }

  function normalizeQueuedLocations(): Promise<void> {
    return (manager as unknown as { normalizeQueuedTemporaryLocations(): Promise<void> }).normalizeQueuedTemporaryLocations()
  }

  it('normalizes queued owner evidence once without rewriting its validity or provenance', async () => {
    const record = await remember('I am staying in Lyon for a week.', {
      scope: 'temporary', metadata: { evidence: 'I am staying in Lyon for a week.' }
    })
    queueLocationBackfill(record)
    state.prompt.mockResolvedValueOnce({ output: {
      itemId: record.id, currentLocation: { city: 'Lyon', country: 'France' }, evidence: record.metadata['evidence']
    } })
    await normalizeQueuedLocations()
    const current = repository.getMemoryItem(record.id)!
    expect({ ...current, metadata: record.metadata }).toEqual(record)
    expect(current.metadata).toEqual({ ...record.metadata, currentLocation: { city: 'Lyon', country: 'France' } })
    expect(await manager.getTemporaryLocation()).toEqual({ city: 'Lyon', country: 'France' })
    await normalizeQueuedLocations()
    expect(state.prompt).toHaveBeenCalledTimes(1)
  })

  it('resolves a later return home without reviving older queued stays', async () => {
    const former = await remember('I am in Lyon.', { scope: 'temporary', metadata: { evidence: 'I am in Lyon.' } })
    const home = await remember('I am back home.', { scope: 'temporary', metadata: { evidence: 'I am back home.' } })
    queueLocationBackfill(former, home)
    state.prompt.mockResolvedValueOnce({ output: {
      itemId: home.id, currentLocation: null, evidence: 'I am back home.'
    } })
    await normalizeQueuedLocations()
    expect(await manager.getTemporaryLocation()).toBeNull()
    expect(repository.getMemoryItem(former.id)).toEqual(former)
    expect(repository.getMemoryItem(home.id)).toEqual(home)
    expect(repository.hasTemporaryLocationBackfill()).toBe(false)
  })

  it.each(['expired', 'edited'])('skips %s evidence instead of applying an in-flight normalization', async (change) => {
    const record = await remember('I am in Lyon.', { scope: 'temporary', metadata: { evidence: 'I am in Lyon.' } })
    queueLocationBackfill(record)
    state.prompt.mockImplementationOnce(async () => {
      const { db } = repository as unknown as { db: Database }
      if (change === 'expired') {
        db.prepare('UPDATE memory_items SET expires_at = ? WHERE id = ?').run(Date.now() - 1, record.id)
      } else {
        db.prepare('UPDATE memory_items SET content_md = ?, updated_at = ? WHERE id = ?')
          .run('The owner corrected this fact.', record.updatedAt + 1, record.id)
      }
      return { output: { itemId: record.id, currentLocation: { city: 'Lyon' }, evidence: 'I am in Lyon.' } }
    })
    await normalizeQueuedLocations()
    expect(repository.getMemoryItem(record.id)?.metadata).toEqual(record.metadata)
    expect(await manager.getTemporaryLocation()).toBeNull()
    expect(repository.hasTemporaryLocationBackfill()).toBe(false)
  })

  it('preserves newer current-location evidence that arrives while backfill is running', async () => {
    const record = await remember('I am in Lyon.', { scope: 'temporary', metadata: { evidence: 'I am in Lyon.' } })
    queueLocationBackfill(record)
    state.prompt.mockImplementationOnce(async () => {
      await remember('I am now in Nantes.', {
        scope: 'temporary', sourceRef: 'fixture:new-owner-message',
        metadata: { evidence: 'I am now in Nantes.', evidenceAt: record.updatedAt + 1_000, currentLocation: { city: 'Nantes' } }
      })
      return { output: { itemId: record.id, currentLocation: { city: 'Lyon' }, evidence: 'I am in Lyon.' } }
    })
    await normalizeQueuedLocations()
    expect(await manager.getTemporaryLocation()).toEqual({ city: 'Nantes' })
    expect(repository.getMemoryItem(record.id)?.metadata).toEqual(record.metadata)
  })

  it('leases durable work and retries failures without renewing the source record', async () => {
    const record = await remember('I am in Lyon.', { scope: 'temporary', metadata: { evidence: 'I am in Lyon.' } })
    queueLocationBackfill(record)
    state.prompt.mockRejectedValueOnce(new Error('Offline'))
    await expect(normalizeQueuedLocations()).rejects.toThrow('Offline')
    expect(repository.claimTemporaryLocationBackfill(6, 60_000)).toEqual([])
    expect(repository.getMemoryItem(record.id)).toEqual(record)
    const { db } = repository as unknown as { db: Database }
    db.prepare('UPDATE temporary_location_backfill SET retry_after = 0').run()
    state.prompt.mockResolvedValueOnce({ output: { itemId: null, currentLocation: null, evidence: null } })
    await normalizeQueuedLocations()
    expect(repository.hasTemporaryLocationBackfill()).toBe(false)
    expect(repository.getMemoryItem(record.id)).toEqual(record)
  })

  it('keeps normalization pending when its result invents owner evidence', async () => {
    const record = await remember('I am in Lyon.', { scope: 'temporary', metadata: { evidence: 'I am in Lyon.' } })
    queueLocationBackfill(record)
    state.prompt.mockResolvedValueOnce({ output: {
      itemId: record.id, currentLocation: { city: 'Madrid' }, evidence: 'I am in Madrid.'
    } })
    await expect(normalizeQueuedLocations()).rejects.toThrow('valid owner evidence')
    expect(repository.getMemoryItem(record.id)).toEqual(record)
    const { db } = repository as unknown as { db: Database }
    expect(db.prepare('SELECT completed_at FROM temporary_location_backfill WHERE item_id = ?').get(record.id))
      .toEqual({ completed_at: null })
  })

  function mirrorPath(record: MemoryRecord): string {
    if (record.scope !== 'persistent') {
      return path.join(state.root, record.scope, `${record.dayKey}.md`)
    }
    const datePath = new Date(record.createdAt).toISOString().slice(0, 10).split('-')
    return path.join(state.root, 'persistent', ...datePath, `${record.id}.md`)
  }

  function indexSnapshot(record: MemoryRecord, content = record.content): void {
    state.rows.push({
      docid: `indexed:${record.id}`, filepath: mirrorPath(record),
      collection: `memory-${record.scope}`, title: 'Indexed memory', content, score: 0.9
    })
  }

  async function recall(): Promise<Awaited<ReturnType<MemoryManager['recall']>>> {
    return manager.recall({
      query: 'owner location Lyon Paris',
      namespaces: ['memory_persistent', 'memory_daily', 'memory_discussion'],
      includeFacts: true, tokenBudget: 2_000, topK: 20
    })
  }

  it('excludes expired, forgotten and orphaned evidence even when QMD retains it', async () => {
    const current = await remember('Owner lives in Lyon.')
    const expired = await remember('Owner lives in Paris.', { expiresAt: Date.now() - 1_000, isPinned: true })
    const forgotten = await remember('Owner previously lived in Bordeaux.')
    for (const record of [current, expired, forgotten]) {
      repository.upsertFact(record.id, record.content, record.content, record.id)
      indexSnapshot(record)
    }

    await manager.forgetById(forgotten.id)
    let result = await recall()
    expect(result.hits.map((hit) => hit.itemId)).toEqual([current.id])
    expect(result.hits[0]).toMatchObject({
      sourceType: 'explicit_user', sourceRef: 'session:owner:turn:1', createdAt: current.createdAt
    })
    expect(result.facts.map((fact) => fact.text)).toEqual([current.content])
    expect(fs.existsSync(mirrorPath(forgotten))).toBe(false)

    repository.purgeSoftDeleted(Date.now() + 1_000)
    result = await recall()
    expect(result.hits.map((hit) => hit.itemId)).toEqual([current.id])
    expect(result.facts.map((fact) => fact.text)).toEqual([current.content])
  })

  it('keeps corrections authoritative after duplicate writes, forgetting and cleanup', async () => {
    const old = await remember('Owner lives in Paris.')
    repository.upsertFact('owner.city', 'Paris', old.content, old.id)
    const current = await remember('Owner lives in Lyon.', { supersedesItemId: old.id })
    const duplicate = await remember(current.content)
    expect(duplicate.id).toBe(current.id)
    expect(repository.getActiveMemoryItem(old.id)).toBeNull()
    expect(repository.getFactsTop(10)).toEqual([])
    expect(fs.existsSync(mirrorPath(old))).toBe(false)
    indexSnapshot(old)
    indexSnapshot(current)
    expect((await recall()).hits.map((hit) => hit.itemId)).toEqual([current.id])

    await manager.forgetById(current.id)
    repository.purgeSoftDeleted(Date.now() + 1_000)
    expect((await recall()).hits).toEqual([])
  })

  it('rejects missing and cross-scope correction targets without retiring valid memory', async () => {
    const old = await remember('Owner lives in Paris.')
    await expect(remember('Owner lives in Lyon.', { supersedesItemId: 'unknown' })).rejects.toThrow('active')
    await expect(remember('Owner lives in Lyon.', {
      scope: 'discussion', dayKey: '2026-10-29', supersedesItemId: old.id
    })).rejects.toThrow('same scope')
    expect(repository.getActiveMemoryItem(old.id)?.content).toBe(old.content)
  })

  it('covers earlier hours and the latest three turns even after a busy evening', async () => {
    const dayKey = '2025-06-01'
    const evening = Date.parse(`${dayKey}T20:00:00Z`)
    const times = [
      Date.parse(`${dayKey}T08:00:00Z`),
      Date.parse(`${dayKey}T14:00:00Z`),
      ...Array.from({ length: 203 }, (_, index) => evening + index)
    ]

    await fs.promises.mkdir(path.join(state.root, 'daily'))
    for (const [index, sentAt] of times.entries()) {
      await remember(`Owner: Question ${index}\nLeon: Answer ${index}`, {
        scope: 'daily',
        kind: 'event',
        sourceType: 'conversation',
        dayKey,
        metadata: { sentAt }
      })
    }

    await manager.summarizeDay(dayKey)

    const summary = repository.getDailySummaryItem(dayKey)!
    const bullets = summary.content.split('\n').filter((line) => line.startsWith('- '))

    expect(repository.getDailyConversationLogs(dayKey)).toHaveLength(200)
    expect(bullets).toHaveLength(18)
    expect(bullets.slice(0, 4)).toEqual([
      '- Owner: Question 0', '- Leon: Answer 0',
      '- Owner: Question 1', '- Leon: Answer 1'
    ])
    expect(bullets.slice(-6)).toEqual([
      '- Owner: Question 202', '- Leon: Answer 202',
      '- Owner: Question 203', '- Leon: Answer 203',
      '- Owner: Question 204', '- Leon: Answer 204'
    ])
    expect(await fs.promises.readFile(mirrorPath(summary), 'utf8')).toBe(summary.content)
  })

  it('favors turns supporting active facts within the same part of the day', async () => {
    const dayKey = '2025-06-01'
    const start = Date.parse(`${dayKey}T08:00:00Z`)
    const evidence = 'I moved to Lyon.'
    const hours = [0, 0.5, 2, 4, 6, 8, 10, 11, 12, 13]

    await fs.promises.mkdir(path.join(state.root, 'daily'))
    for (const [index, hour] of hours.entries()) {
      await manager.observeTurn({
        userMessage: index === 0 ? evidence : `Question ${index}`,
        assistantMessage: `Answer ${index}`,
        sentAt: start + hour * 3_600_000,
        route: 'react'
      })
    }

    expect(repository.getDailySummaryItem(dayKey)?.content).toContain('Question 1')

    state.prompt.mockResolvedValueOnce({
      output: {
        items: [{
          sourceSubject: 'owner',
          subject: 'owner',
          content: 'Owner lives in Lyon.',
          evidence
        }]
      }
    })
    await manager.saveMemoryCandidatesFromTurn(evidence, 'Answer 0', start)
    await manager.summarizeDay(dayKey)

    const summary = repository.getDailySummaryItem(dayKey)!.content

    expect(summary).toContain(`- Owner: ${evidence}\n- Leon: Answer 0`)
    expect(summary).not.toContain('Question 1')
    await manager.forgetById(repository.listPersistentMirrorRecords()[0]!.id)
    await manager.summarizeDay(dayKey)

    expect(repository.getDailySummaryItem(dayKey)?.content).toContain('Question 1')
    expect(state.prompt).toHaveBeenCalledOnce()
  })

  it('resolves day mirrors to current records without rehydrating retired file content', async () => {
    const dayKey = new Date().toISOString().slice(0, 10)
    const oldSummary = await remember('Owner lives in Paris.', { scope: 'daily', kind: 'summary', dayKey })
    const summary = await remember('Owner lives in Lyon.', {
      scope: 'daily', kind: 'summary', dayKey, supersedesItemId: oldSummary.id
    })
    const oldDiscussion = await remember('Owner lives in Paris.', { scope: 'discussion', dayKey })
    const discussion = await remember('Owner lives in Lyon.', { scope: 'discussion', dayKey })
    await remember(discussion.content, { scope: 'discussion', dayKey })
    const discussionFile = await fs.promises.readFile(mirrorPath(discussion), 'utf8')
    expect(discussionFile.split(discussion.content)).toHaveLength(2)
    await manager.forgetById(oldDiscussion.id)
    expect(await fs.promises.readFile(mirrorPath(discussion), 'utf8')).not.toContain('Paris')

    // A delayed mirror writer and an old index must not override database validity.
    await fs.promises.writeFile(mirrorPath(summary), 'Owner lives in Paris. '.repeat(50))
    await fs.promises.writeFile(mirrorPath(discussion), 'Owner lives in Paris. '.repeat(50))
    indexSnapshot(oldSummary)
    indexSnapshot(oldDiscussion)
    const result = await recall()
    expect(result.hits.length).toBeGreaterThan(0)
    expect(result.hits.every((hit) => [summary.id, discussion.id].includes(hit.itemId))).toBe(true)
    expect(result.promptText).not.toContain('Paris')

    const scoped = await manager.recall({
      query: 'owner location Lyon', namespaces: ['memory_daily', 'memory_discussion'],
      scopes: ['daily'], kinds: ['summary'], dayKeys: [dayKey], tokenBudget: 1_000
    })
    expect(scoped.hits.map((hit) => hit.itemId)).toEqual([summary.id])
  })

  it('preserves explicit provenance and zero-valued confidence when an inferred duplicate arrives', async () => {
    const explicit = await remember('Owner lives in Lyon.', { confidence: 0, importance: 0 })
    const inferred = await remember(explicit.content, {
      sourceType: 'inferred', sourceRef: 'automatic:turn:2', confidence: 0.7
    })
    expect(inferred).toMatchObject({
      id: explicit.id, sourceType: 'explicit_user', sourceRef: explicit.sourceRef,
      confidence: 0, importance: 0
    })
  })

  it('extracts new owner facts and replaces corrected facts with their evidence', async () => {
    const old = await remember('Owner prefers quiet work sessions with no interruptions in the morning.')
    state.prompt.mockResolvedValueOnce({ output: { items: [{ sourceSubject: 'owner', subject: 'owner',
      content: 'Owner prefers quiet work sessions with no interruptions in the evening.',
      evidence: 'My quiet work sessions are now in the evening.', supersedesItemId: old.id
    }] } })
    expect(await manager.saveMemoryCandidatesFromTurn('My quiet work sessions are now in the evening.', 'Noted.', Date.now())).toBe(1)
    expect(repository.getActiveMemoryItem(old.id)).toBeNull()
    const [prompt, options] = state.prompt.mock.calls[0]!
    expect(prompt).toContain(old.id)
    expect(prompt).not.toContain('forgetItemId')
    expect(options.data.properties.items.items.properties).not.toHaveProperty('forgetItemId')
    state.prompt.mockResolvedValueOnce({ output: { items: [{ sourceSubject: 'owner', subject: 'owner',
      content: 'Owner lives in Lyon.', evidence: 'I moved to Lyon.'
    }] } })
    expect(await manager.saveMemoryCandidatesFromTurn('I moved to Lyon.', 'Noted.', 1_000)).toBe(1)
    const inferred = repository.listPersistentMirrorRecords().find((record) => record.sourceRef === 'turn:1000')
    expect(inferred).toMatchObject({
      sourceType: 'inferred', confidence: 0.7, metadata: { evidence: 'I moved to Lyon.' }
    })
  })

  it('rejects delayed persistent corrections after their selected target changes', async () => {
    const old = await remember('Caldera contact is Mira.')
    state.prompt.mockImplementationOnce(async () => {
      await remember('Caldera contact is Nora.', { supersedesItemId: old.id })
      return { output: { items: [{ sourceSubject: 'owner', subject: 'owner',
        content: 'Caldera contact is Tomas.', evidence: 'Caldera contact is Tomas.',
        supersedesItemId: old.id
      }] } }
    })
    expect(await manager.saveMemoryCandidatesFromTurn('Caldera contact is Tomas.', 'Noted.', Date.now())).toBe(0)
    expect(repository.listPersistentMirrorRecords().map((record) => record.content)).toEqual(['Caldera contact is Nora.'])

    // A queued older turn can start extraction after the newer record already exists.
    const current = repository.listPersistentMirrorRecords()[0]!
    state.prompt.mockResolvedValueOnce({ output: { items: [{ sourceSubject: 'owner', subject: 'owner',
      content: 'Caldera contact is Tomas.', evidence: 'Caldera contact is Tomas.',
      supersedesItemId: current.id
    }] } })
    expect(await manager.saveMemoryCandidatesFromTurn('Caldera contact is Tomas.', 'Noted.', current.updatedAt - 1)).toBe(0)
    expect(repository.getActiveMemoryItem(current.id)?.content).toBe('Caldera contact is Nora.')
  })

  it('orders inferred corrections by the owner turns when both saves finish later', async () => {
    const first = Date.now() - 2_000
    const saveContact = async (
      name: string,
      sentAt: number,
      supersedesItemId?: string
    ): Promise<number> => {
      const message = `Caldera contact is ${name}.`
      state.prompt.mockResolvedValueOnce({ output: { items: [{
        sourceSubject: 'owner', subject: 'owner', content: message,
        evidence: message, supersedesItemId
      }] } })

      return manager.saveMemoryCandidatesFromTurn(message, 'Noted.', sentAt)
    }

    expect(await saveContact('Mira', first)).toBe(1)
    const original = repository.listPersistentMirrorRecords()[0]!
    expect(await saveContact('Nora', first + 1_000, original.id)).toBe(1)

    const current = repository.listPersistentMirrorRecords()[0]!
    expect(await saveContact('Tomas', first + 500, current.id)).toBe(0)
    expect(repository.listPersistentMirrorRecords().map((record) => record.content))
      .toEqual(['Caldera contact is Nora.'])
  })

  it('validates the correction version inside its write transaction', async () => {
    const old = await remember('Caldera contact is Mira.')
    await expect(remember('Caldera contact is Nora.', {
      supersedesItemId: old.id, expectedSupersededUpdatedAt: old.updatedAt - 1
    })).rejects.toThrow('changed')
    expect(repository.getActiveMemoryItem(old.id)?.content).toBe(old.content)
  })

  it('extracts a bounded backlog once with independent evidence and the latest correction', async () => {
    const old = await remember('Caldera contact is Mira.')
    const sentAt = Date.now()
    state.prompt.mockResolvedValueOnce({ output: { items: [
      { sourceSubject: 'owner', subject: 'owner', turnIndex: 0, content: 'Caldera contact is Nora.', evidence: 'Caldera contact is Nora.', supersedesItemId: old.id },
      { sourceSubject: 'owner', subject: 'owner', turnIndex: 1, content: 'Borealis reviews are Friday.', evidence: 'Borealis reviews are Friday.' },
      { sourceSubject: 'owner', subject: 'owner', turnIndex: 2, content: 'Caldera contact is Tomas.', evidence: 'Caldera contact is Tomas.', supersedesItemId: old.id },
      { sourceSubject: 'owner', subject: 'owner', turnIndex: 2, content: 'Unsupported fact.', evidence: 'Borealis reviews are Friday.' }
    ] } })
    expect(await manager.saveMemoryCandidatesFromTurns([
      { userMessage: 'Caldera contact is Nora.', assistantMessage: 'Noted.', sentAt, sourceRef: 'source:first' },
      { userMessage: 'Borealis reviews are Friday.', assistantMessage: 'Noted.', sentAt, sourceRef: 'source:second' },
      { userMessage: 'Caldera contact is Tomas.', assistantMessage: 'Noted.', sentAt, sourceRef: 'source:third' }
    ])).toEqual([0, 1, 1])
    expect(state.prompt).toHaveBeenCalledOnce()
    expect(repository.listPersistentMirrorRecords()).toEqual(expect.arrayContaining([
      expect.objectContaining({ content: 'Borealis reviews are Friday.', sourceRef: 'source:second' }),
      expect.objectContaining({ content: 'Caldera contact is Tomas.', sourceRef: 'source:third' })
    ]))
    expect(repository.listPersistentMirrorRecords()).toHaveLength(2)
  })

  it('preserves newer explicit memory when an older backlog begins extraction', async () => {
    const current = await remember('Caldera contact is Tomas.')
    state.prompt.mockResolvedValueOnce({ output: { items: [
      { sourceSubject: 'owner', subject: 'owner', turnIndex: 0, content: 'Caldera contact is Nora.', evidence: 'Caldera contact is Nora.', supersedesItemId: current.id }
    ] } })
    expect(await manager.saveMemoryCandidatesFromTurns([
      { userMessage: 'Caldera contact is Nora.', assistantMessage: 'Noted.', sentAt: current.updatedAt - 1 },
      { userMessage: 'Thanks.', assistantMessage: 'Welcome.', sentAt: current.updatedAt - 1 }
    ])).toEqual([0, 0])
    expect(repository.getActiveMemoryItem(current.id)?.content).toBe(current.content)
  })

  it('retains independent facts without requesting record IDs for a batch with no saved memories', async () => {
    const sentAt = Date.now() - 1_000
    state.prompt.mockResolvedValueOnce({ output: { items: [
      { sourceSubject: 'owner', subject: 'owner', turnIndex: 0, scope: 'temporary', content: 'Owner is visiting Lyon.', evidence: 'I am visiting Lyon.' },
      { sourceSubject: 'owner', subject: 'owner', turnIndex: 1, scope: 'temporary', content: 'Owner has a slow connection this week.', evidence: 'My connection is slow this week.' }
    ] } })
    expect(await manager.saveMemoryCandidatesFromTurns([
      { userMessage: 'I am visiting Lyon.', assistantMessage: 'Noted.', sentAt },
      { userMessage: 'My connection is slow this week.', assistantMessage: 'Noted.', sentAt }
    ])).toEqual([1, 1])
    const [prompt, options] = state.prompt.mock.calls[0]!
    const fields = options.data.properties.items.items.properties
    expect(fields).toHaveProperty('turnIndex')
    for (const field of ['supersedesItemId', 'forgetItemId']) {
      expect(fields).not.toHaveProperty(field)
      expect(prompt).not.toContain(field)
    }

    expect(repository.listTemporaryItems(DEFAULT_TEMPORARY_MEMORY_POLICY.maxItems)).toHaveLength(2)
  })

  it('preserves unrelated project facts when applying an inferred correction', async () => {
    const caldera = await remember('Caldera invoices are fortnightly.')
    const borealis = await remember('Borealis invoices are fortnightly.')
    state.prompt.mockResolvedValueOnce({ output: { items: [{ sourceSubject: 'owner', subject: 'owner',
      content: 'Caldera invoices are weekly.', evidence: 'Caldera invoices are weekly.',
      supersedesItemId: caldera.id
    }] } })
    expect(await manager.saveMemoryCandidatesFromTurn('Caldera invoices are weekly.', 'Noted.', Date.now())).toBe(1)
    expect(repository.getActiveMemoryItem(caldera.id)).toBeNull()
    expect(repository.getActiveMemoryItem(borealis.id)?.content).toBe(borealis.content)
  })

  it.each([
    { items: [{ sourceSubject: 'owner', subject: 'owner', content: 'Owner lives in Paris.', evidence: 'You live in Paris.' }] },
    { items: [{ content: 'Owner lives in Paris.' }] },
    '- Owner lives in Paris.',
    '{"items":[{"content":"Owner lives in Paris."',
    { items: [] }
  ])('ignores unsupported or malformed extraction output: %j', async (output) => {
    state.prompt.mockResolvedValue({ output })
    expect(await manager.saveMemoryCandidatesFromTurn('Thanks.', 'You live in Paris.', 1_000)).toBe(0)
    expect(repository.listPersistentMirrorRecords()).toEqual([])
  })

  it.each(['persistent', 'temporary'])('rejects a subject swap before any %s mutation', async (scope) => {
    const evidence = 'Leon, you are still learning Italian.'
    const existing = await remember('The owner speaks Italian.')
    state.prompt.mockResolvedValueOnce({ output: { items: [{
      scope, evidence, content: 'The owner is still learning Italian.',
      sourceSubject: 'assistant', subject: 'owner',
      ...(scope === 'persistent' ? { supersedesItemId: existing.id } : {})
    }] } })

    expect(await manager.saveMemoryCandidatesFromTurn(evidence, 'I am still learning.', Date.now())).toBe(0)
    expect(repository.getActiveMemoryItem(existing.id)?.content).toBe(existing.content)
    expect(repository.listPersistentMirrorRecords()).toHaveLength(1)
    expect(repository.listTemporaryItems(DEFAULT_TEMPORARY_MEMORY_POLICY.maxItems)).toEqual([])
    expect(state.prompt).toHaveBeenCalledOnce()
  })

  it.each([
    { sourceSubject: 'assistant', subject: 'assistant' },
    { sourceSubject: 'unclear', subject: 'owner' },
    { sourceSubject: 'owner', subject: 'other' },
    { sourceSubject: 'owner', subject: null },
    { subject: 'owner' }
  ])('rejects unsupported or incomplete subject attribution: %j', async (attribution) => {
    const evidence = 'I was quoting someone else.'
    state.prompt.mockResolvedValueOnce({ output: { items: [{
      content: 'The owner teaches Italian.', evidence, ...attribution
    }] } })

    expect(await manager.saveMemoryCandidatesFromTurn(evidence, 'Understood.', Date.now())).toBe(0)
    expect(repository.listPersistentMirrorRecords()).toEqual([])
  })

  it('preserves correctly attributed owner-related third-party facts in one extraction', async () => {
    const evidence = 'My partner teaches Italian.'
    state.prompt.mockResolvedValueOnce({ output: { items: [{
      content: 'The owner\'s partner teaches Italian.', evidence,
      sourceSubject: 'other', subject: 'other'
    }] } })

    expect(await manager.saveMemoryCandidatesFromTurn(evidence, 'Noted.', Date.now())).toBe(1)
    expect(repository.listPersistentMirrorRecords()[0]?.content).toBe('The owner\'s partner teaches Italian.')
    expect(state.prompt).toHaveBeenCalledOnce()
  })

  it('upgrades an existing database automatically without losing chunks or fact provenance', async () => {
    const dbPath = path.join(state.root, 'legacy.sqlite')
    const old = new SQLite(dbPath)
    const schema = await fs.promises.readFile('server/src/core/memory-manager/sql/schema.sql', 'utf8')
    old.exec(schema.replace('\'discussion\', \'temporary\'', '\'discussion\''))
    old.exec(`
      INSERT INTO memory_items (id,scope,kind,content_md,content_text,source_type,created_at,updated_at)
      VALUES ('source','persistent','fact','Evidence','Evidence','explicit_user',1,1);
      INSERT INTO memory_chunks (id,item_id,namespace,chunk_index,content,created_at,updated_at)
      VALUES ('chunk','source','memory_persistent',0,'Evidence',1,1);
      INSERT INTO memory_facts (id,fact_key,fact_value_json,canonical_text,source_item_id,created_at,updated_at,last_seen_at)
      VALUES ('fact','test','true','Evidence','source',1,1,1);
    `)
    expect(() => upgradeMemoryScope(old, `${schema}\nSELECT missing_column FROM memory_items;`)).toThrow()
    expect(old.prepare('SELECT source_item_id FROM active_memory_facts').get()?.['source_item_id']).toBe('source')
    old.close()

    const upgraded = new MemoryRepository()
    await upgraded.load(dbPath)
    const db = (upgraded as unknown as { db: Database }).db
    try {
      expect(upgraded.getActiveMemoryItem('source')?.content).toBe('Evidence')
      expect(db.prepare('SELECT item_id FROM memory_chunks').get()?.['item_id']).toBe('source')
      expect(upgraded.getFactsTop(10)).toHaveLength(1)
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      const saved = upgraded.upsertMemoryItem({
        scope: 'temporary', kind: 'note', content: 'Current context', sourceType: 'explicit_user', expiresAt: Date.now() + 1_000
      }, 'temporary', Date.now(), () => 'temporary')
      expect(saved.scope).toBe('temporary')
    } finally {
      db.close()
    }
    // Reopening must be safe after a completed or interrupted setup retry.
    const reopened = new MemoryRepository()
    await reopened.load(dbPath)
    expect(reopened.getActiveMemoryItem('source')).not.toBeNull()
    ;(reopened as unknown as { db: Database }).db.close()
  })

  it('shares temporary context through SQLite without QMD and honors corrections, expiration and forgetting', async () => {
    const first = await remember('Je séjourne à Lyon.', {
      scope: 'temporary', metadata: { evidence: 'Je séjourne à Lyon.' }
    })
    expect((first.expiresAt as number) - first.createdAt).toBe(7 * 24 * 60 * 60 * 1_000)
    const otherSession = new MemoryManager()
    const otherRepository = new MemoryRepository()
    await otherRepository.load(path.join(state.root, 'memory.sqlite'))
    Object.assign(otherSession, { repository: otherRepository })
    try {
      expect((await otherSession.getTemporaryContext()).map((entry) => entry.content)).toEqual([first.content])
      const beforeRead = repository.getActiveMemoryItem(first.id)
      await otherSession.getTemporaryContext()
      expect(repository.getActiveMemoryItem(first.id)).toEqual(beforeRead)

      const corrected = await remember('我现在住在巴黎。', {
        scope: 'temporary', sourceRef: 'session:another:turn:2',
        supersedesItemId: first.id, metadata: { evidence: '我现在住在巴黎。' }
      })
      expect((await otherSession.getTemporaryContext()).map((entry) => entry.id)).toEqual([corrected.id])
      const db = (repository as unknown as { db: Database }).db
      db.prepare('UPDATE memory_items SET expires_at = ? WHERE id = ?').run(Date.now() - 1, corrected.id)
      expect(await otherSession.getTemporaryContext()).toEqual([])
      expect(await otherSession.getTemporaryContextSnapshot()).toEqual({ entries: [], hasMore: false })

      const active = await remember('我暂时只接受邮件。', {
        scope: 'temporary', metadata: { evidence: '我暂时只接受邮件。' }
      })
      await manager.forgetById(active.id)
      expect(await otherSession.getTemporaryContext()).toEqual([])
      expect(fs.existsSync(path.join(state.root, 'temporary'))).toBe(false)
    } finally {
      ;(otherRepository as unknown as { db: Database }).db.close()
    }
  })

  it('bounds temporary lifetime and prompt size without renewing repeated evidence', async () => {
    const record = await remember('Current constraint.', {
      scope: 'temporary', expiresAt: Date.now() + 365 * 24 * 60 * 60 * 1_000,
      metadata: { evidence: 'Current constraint.' }
    })
    expect((record.expiresAt as number) - record.createdAt).toBeLessThanOrEqual(30 * 24 * 60 * 60 * 1_000)
    const retry = await remember(record.content, { scope: 'temporary', metadata: record.metadata })
    expect(retry.expiresAt).toBe(record.expiresAt)
    expect(retry.updatedAt).toBe(record.updatedAt)
    for (let index = 0; index < 15; index += 1) {
      await remember(`Contrainte temporaire ${index}.`, { scope: 'temporary', metadata: { evidence: `Contrainte ${index}.` } })
    }
    const snapshot = await manager.getTemporaryContext()
    expect(snapshot.length).toBeLessThanOrEqual(10)
    expect(getTemporaryContextSize(snapshot)).toBeLessThanOrEqual(DEFAULT_TEMPORARY_MEMORY_POLICY.tokenBudget)
    expect(await manager.getTemporaryContext()).toEqual(snapshot)
    expect(await manager.getTemporaryContextSnapshot()).toEqual({ entries: snapshot, hasMore: true })
    await expect(remember('Unverified', { scope: 'temporary' })).rejects.toThrow('evidence')
  })

  it('keeps explicit circumstances ahead of newer inferences under item and size limits', async () => {
    state.settings = { temporaryContext: { tokenBudget: 600 } }
    const location = await remember('I am staying in Lyon for a while.', {
      scope: 'temporary', metadata: { evidence: 'I am staying in Lyon for a while.' }
    })
    const db = (repository as unknown as { db: Database }).db
    db.prepare('UPDATE memory_items SET updated_at = ? WHERE id = ?').run(location.updatedAt - 1_000, location.id)

    for (let index = 0; index < 12; index += 1) {
      await remember(`The owner is considering a new post about topic ${index}.`, {
        scope: 'temporary', sourceType: 'inferred',
        metadata: { evidence: `Considering topic ${index}.` }
      })
    }

    expect(repository.listTemporaryItems(1).map((record) => record.id)).toEqual([location.id])
    const snapshot = await manager.getTemporaryContext()
    expect(snapshot[0]?.id).toBe(location.id)
    expect(getTemporaryContextSize(snapshot)).toBeLessThanOrEqual(600)
  })

  it('keeps the current stay visible among inferences without promoting it to an owner statement', async () => {
    state.settings = { temporaryContext: { maxItems: 2 } }
    const location = await remember('The owner is visiting Lyon.', {
      scope: 'temporary',
      sourceType: 'inferred',
      metadata: { evidence: 'I am in Lyon for a week.', currentLocation: { city: 'Lyon' } }
    })
    const direct = await remember('My phone is offline.', {
      scope: 'temporary',
      metadata: { evidence: 'My phone is offline.' }
    })

    for (const topic of ['books', 'music', 'films']) {
      await remember(`The owner is comparing ${topic}.`, {
        scope: 'temporary',
        sourceType: 'inferred',
        importance: 1,
        metadata: { evidence: `I am comparing ${topic}.` }
      })
    }

    const { entries, hasMore } = await manager.getTemporaryContextSnapshot()
    expect(entries.map((entry) => entry.id)).toEqual([direct.id, location.id])
    expect(entries[1]?.sourceType).toBe('inferred')
    expect(hasMore).toBe(true)
  })

  it('covers an extra page of active facts for a lookup only when the complete evidence fits', async () => {
    state.settings = { temporaryContext: { maxItems: 2 } }
    const content = 'I am visiting Lyon.'
    const stay = await remember(content, {
      scope: 'temporary',
      sourceType: 'inferred',
      metadata: { evidence: content, currentLocation: { city: 'Lyon' } }
    })

    for (const text of ['The report is due on Monday.', 'My office is closed.']) {
      await remember(text, { scope: 'temporary', metadata: { evidence: text } })
    }

    const regular = await manager.getTemporaryContextSnapshot()
    expect(regular.hasMore).toBe(true)
    expect(regular.entries.map(({ id }) => id)).not.toContain(stay.id)

    const lookup = await manager.getTemporaryContextSnapshot({ forLookup: true })
    expect(lookup.hasMore).toBe(false)
    expect(lookup.entries).toHaveLength(3)
    expect(lookup.lookupFacts).toHaveLength(3)
    expect(lookup.lookupFacts?.at(-1)).toEqual({
      content, currentLocation: { city: 'Lyon' }, sourceType: 'inferred',
      expiresAt: new Date(stay.expiresAt!).toISOString()
    })
    expect(lookup.entries.at(-1)?.id).toBe(stay.id)
    expect(await manager.getTemporaryContextSnapshot()).toEqual(regular)

    state.settings = {
      temporaryContext: {
        maxItems: 2,
        tokenBudget: getTemporaryContextSize(lookup.lookupFacts!) - 1
      }
    }
    expect(await manager.getTemporaryContextSnapshot({ forLookup: true }))
      .toEqual(await manager.getTemporaryContextSnapshot())

    state.settings = { temporaryContext: { maxItems: 1 } }
    expect(await manager.getTemporaryContextSnapshot({ forLookup: true }))
      .toEqual(await manager.getTemporaryContextSnapshot())
  })

  it('fits ten concise multilingual circumstances in the default context budget', async () => {
    const contents = [
      'I am staying in Lyon with my family until the end of the week.',
      ...Array.from({ length: 9 }, (_, index) => `这周我正在准备第 ${index + 1} 项活动，需要提前安排时间。`)
    ]
    const records = []

    for (const content of contents) {
      records.push(await remember(content, {
        scope: 'temporary', metadata: { evidence: content }
      }))
    }

    const snapshot = await manager.getTemporaryContext()
    expect(snapshot.map((entry) => entry.id).sort()).toEqual(records.map((record) => record.id).sort())
    expect(await manager.getTemporaryContextSnapshot()).toEqual({ entries: snapshot, hasMore: false })
    expect(Buffer.byteLength(JSON.stringify({
      temporary_context: snapshot, temporary_context_has_more: false
    }), 'utf8')).toBeLessThanOrEqual(DEFAULT_TEMPORARY_MEMORY_POLICY.tokenBudget)
    expect(getTemporaryContextSize(snapshot)).toBeLessThanOrEqual(DEFAULT_TEMPORARY_MEMORY_POLICY.tokenBudget)
  })

  it('extracts temporary circumstances with multilingual owner evidence in the existing background call', async () => {
    const evidence = '这周我住在株洲。'
    state.prompt.mockResolvedValueOnce({ output: { items: [{ sourceSubject: 'owner', subject: 'owner',
      scope: 'temporary', content: evidence, evidence, expiresAt: null,
      currentLocation: { city: '株洲', country: 'China' }
    }] } })
    expect(await manager.saveMemoryCandidatesFromTurn(evidence, 'Noted.', Date.now())).toBe(1)
    expect(state.prompt).toHaveBeenCalledTimes(1)
    expect((await manager.getTemporaryContext()).map((entry) => entry.content)).toEqual([evidence])
    expect(repository.listPersistentMirrorRecords()).toEqual([])
    expect(await manager.getTemporaryLocation()).toEqual({ city: '株洲', country: 'China' })
  })

  it('keeps the stated expiry instant and rejects invalid dates without extending a temporary fact', async () => {
    const expiresAt = new Date(Date.now() + 86_400_000).toISOString()
    const offset = new Date(Date.parse(expiresAt) + 2 * 3_600_000).toISOString().replace('Z', '+02:00')
    const evidence = 'The studio is closed until tomorrow.'
    const item = {
      sourceSubject: 'other', subject: 'other',
      scope: 'temporary', content: evidence, evidence
    }
    state.prompt
      .mockResolvedValueOnce({ output: { items: [{ ...item, expiresAt: 'unknown' }] } })
      .mockResolvedValueOnce({ output: { items: [{ ...item, expiresAt: expiresAt.slice(0, -1) }] } })
      .mockResolvedValueOnce({ output: { items: [{ ...item, expiresAt: offset }] } })

    expect(await manager.saveMemoryCandidatesFromTurn(evidence, 'Noted.', Date.now())).toBe(0)
    expect(await manager.saveMemoryCandidatesFromTurn(evidence, 'Noted.', Date.now())).toBe(0)
    expect(await manager.saveMemoryCandidatesFromTurn(evidence, 'Noted.', Date.now())).toBe(1)
    expect(await manager.getTemporaryContext()).toMatchObject([{ expiresAt }])
  })

  it('reads structured location independently of prompt limits without interpreting travel text', async () => {
    await remember('Next month I will visit Madrid.', {
      scope: 'temporary', metadata: { evidence: 'Next month I will visit Madrid.' }
    })
    expect(await manager.getTemporaryLocation()).toBeNull()
    const location = await remember('I am staying in Lyon for a week.', {
      scope: 'temporary', importance: 0.1,
      metadata: { evidence: 'I am staying in Lyon for a week.', currentLocation: { city: ' Lyon ', country: ' France ' } }
    })
    for (let index = 0; index < DEFAULT_TEMPORARY_MEMORY_POLICY.maxItems; index++) {
      await remember(`Project ${index} has a review this week.`, {
        scope: 'temporary', importance: 1, metadata: { evidence: `Project ${index} has a review this week.` }
      })
    }

    expect((await manager.getTemporaryContext()).some((entry) => entry.id === location.id)).toBe(false)
    expect(await manager.getTemporaryLocation()).toEqual({ city: 'Lyon', country: 'France' })
    expect(state.prompt).not.toHaveBeenCalled()
  })

  it('retires older stays so expiry cannot revive a previous location', async () => {
    const former = await remember('I am in Lyon.', {
      scope: 'temporary', expiresAt: Date.now() + 14 * 24 * 60 * 60 * 1_000,
      metadata: { evidence: 'I am in Lyon.', currentLocation: { city: 'Lyon' } }
    })
    const current = await remember('I am now in Nantes.', {
      scope: 'temporary', sourceRef: 'session:owner:turn:2',
      expiresAt: Date.now() + 60_000,
      metadata: { evidence: 'I am now in Nantes.', currentLocation: { city: 'Nantes' } }
    })
    expect(repository.getActiveMemoryItem(former.id)).toBeNull()
    expect(await manager.getTemporaryLocation()).toEqual({ city: 'Nantes' })
    const { db } = repository as unknown as { db: Database }
    db.prepare('UPDATE memory_items SET expires_at = ? WHERE id = ?').run(Date.now() - 1_000, current.id)
    expect(await manager.getTemporaryLocation()).toBeNull()
  })

  it('keeps location retries idempotent and rejects stale owner evidence', async () => {
    const now = Date.now()
    const options: Partial<MemoryWriteInput> = {
      scope: 'temporary', expiresAt: now + 60_000,
      metadata: { evidence: 'I am in Lyon.', evidenceAt: now, currentLocation: { city: 'Lyon' } }
    }
    const first = await remember('I am in Lyon.', options)
    const retried = await remember('I am in Lyon.', { ...options, expiresAt: now + 120_000 })
    expect(retried.expiresAt).toBe(first.expiresAt)
    await expect(remember('I am in Madrid.', {
      scope: 'temporary', sourceRef: 'session:earlier:turn:1',
      metadata: { evidence: 'I am in Madrid.', evidenceAt: now - 1_000, currentLocation: { city: 'Madrid' } }
    })).rejects.toThrow('Newer current-location evidence')
    expect(await manager.getTemporaryLocation()).toEqual({ city: 'Lyon' })
    await manager.forgetById(first.id)
    expect(await manager.getTemporaryLocation()).toBeNull()
  })

  it.each([{ city: ' ' }, { city: 'Lyon', country: 42 }, ['Lyon']])(
    'rejects malformed structured current locations: %j', async (currentLocation) => {
      await expect(remember('A temporary fact.', {
        scope: 'temporary', metadata: { evidence: 'A temporary fact.', currentLocation }
      })).rejects.toThrow('temporary current location')
    }
  )

  it('never saves a request to end a persistent record as a new fact', async () => {
    const record = await remember('Caldera invoices are weekly.')
    const evidence = 'Forget the Caldera billing schedule.'
    state.prompt.mockResolvedValueOnce({ output: { items: [{
      sourceSubject: 'owner', subject: 'owner', scope: 'persistent',
      content: evidence, evidence, forgetItemId: record.id
    }] } })

    expect(await manager.saveMemoryCandidatesFromTurn(evidence, 'Understood.', Date.now())).toBe(0)
    expect(repository.listPersistentMirrorRecords()).toEqual([expect.objectContaining({ id: record.id })])
  })

  it('uses fresh background evidence to correct or end an existing temporary situation', async () => {
    const first = await remember('Staying in Lyon.', {
      scope: 'temporary', metadata: { evidence: 'Staying in Lyon.' }
    })
    const correction = 'Je suis maintenant à Nantes.'
    state.prompt.mockResolvedValueOnce({ output: { items: [{ sourceSubject: 'owner', subject: 'owner',
      scope: 'temporary', content: correction, evidence: correction, supersedesItemId: first.id
    }] } })
    expect(await manager.saveMemoryCandidatesFromTurn(correction, 'Noted.', Date.now() + 1_000)).toBe(1)
    expect(repository.getActiveMemoryItem(first.id)).toBeNull()
    const current = repository.listTemporaryItems(10)[0] as MemoryRecord
    expect(current.content).toBe(correction)

    const end = 'My stay is over.'
    state.prompt.mockResolvedValueOnce({ output: { items: [{ sourceSubject: 'owner', subject: 'owner',
      scope: 'temporary', content: end, evidence: end, forgetItemId: current.id
    }] } })
    expect(await manager.saveMemoryCandidatesFromTurn(end, 'Noted.', Date.now() + 2_000)).toBe(1)
    const [prompt, options] = state.prompt.mock.calls[1]!
    expect(prompt).toContain(current.id)
    expect(options.data.properties.items.items.required).toContain('forgetItemId')
    expect(await manager.getTemporaryContext()).toEqual([])
    expect(repository.getActiveMemoryItem(first.id)).toBeNull()
  })
})
