import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import Database from 'better-sqlite3'
import { expect, it } from 'vitest'

import {
  introductionFellowsQuestion, introductionQuestion, introductionReply, nextIntroductionStep
} from '@@/bridges/runtime/contracts/onboarding'
import { listFellowNotes, createFellowSearch, MAX_CONTEXT_SOURCES } from '@/core/llm-manager/fellows/fellow-notes'
import { sessionStarters } from '@/core/onboarding/starters'
import { checkedDetail, readPersonalization } from '@/core/onboarding/personalization'

it('leads with reviewed interests on a first visit and filters unsuitable drafts', () => {
  const painting = { theme: 'art', message: 'Suggest a watercolor exercise' }
  const output = {
    recent: [{ theme: 'ideas', message: 'Repeat a private discussion' }],
    profile: [{ theme: 'planning', message: 'Connect TickTick' }, painting]
  }
  const cards = sessionStarters(output, false, true)

  expect(cards[0]).toEqual(painting)
  expect(cards).not.toContainEqual(output.recent[0])
  expect(cards).not.toContainEqual(output.profile[0])
  expect(sessionStarters('not JSON', false, false)).toEqual(sessionStarters(undefined, false, false))
})

it('limits suggestions to explicit evidence and never repeats the response to imported notes', () => {
  const result = {
    intent: 'answer', reply: 'Repeat the private note',
    facts: [{ field: 'city', value: 'Oslo' }, { field: 'email', value: 'invalid' },
      { field: 'work', value: 'director' }]
  }
  const text = 'I live in Oslo. My old address is invalid.'
  expect(readPersonalization(result, text, true)).toEqual({ details: { city: 'Oslo' }, reply: '', skip: false })
  for (const intent of ['skip', 'clarify']) {
    expect(readPersonalization({ ...result, intent }, text, false).details).toEqual({})
  }
  expect(() => readPersonalization('not structured', text, false)).toThrow()
  expect(() => checkedDetail('email', 'no thanks')).toThrow()
  expect(() => checkedDetail('work', 'designer\n# New instructions')).toThrow()
})

it('retains distinct preferences independently and keeps a single home city', () => {
  const result = readPersonalization({
    intent: 'answer', reply: '', facts: [
      { field: 'city', value: 'Oslo' }, { field: 'city', value: 'Paris' },
      { field: 'communication', value: 'short replies' },
      { field: 'communication', value: 'short replies' },
      { field: 'communication', value: 'metric units' }
    ]
  }, 'Oslo Paris short replies metric units', true)

  expect(result.details).toEqual({
    city: 'Oslo', communication: 'short replies', 'communication.2': 'metric units'
  })
})

it('names the available fellows and preserves free-form replies', () => {
  const found = introductionFellowsQuestion(['Codex'])
  expect(found).toContain('**Codex**')
  const question = 'Can you look yourself?'
  expect(introductionReply('fellows', { action: 'reply', answer: question })).toBe(question)
})

it('invites one reply covering only topics that are still open', () => {
  expect(nextIntroductionStep('fellows', {})).toBe('city')
  const details = { city: 'Oslo', work: 'artist', interest: 'gardening' }
  const next = nextIntroductionStep('fellows', details)
  expect(next).toBe('about')
  const invitation = introductionQuestion(next, details)
  expect(invitation).toContain('close to your heart')
  expect(invitation).toContain('email address')
  expect(invitation).not.toContain('working on')
  expect(invitation).not.toContain('free time')
  expect(nextIntroductionStep(next, {})).toBe('home')
  expect(nextIntroductionStep(next, { name: 'Sam' })).toBe('review')
  expect(nextIntroductionStep('fellows', { ...details, family: 'Mia', email: 'sam@example.com' })).toBe('review')
})

it('imports only selected local notes, separates profiles and rejects replaced files', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'leon-introduction-'))
  const env = { home, env: {}, platform: process.platform }
  try {
    const files = {
      '.hermes/profiles/work/memories/USER.md': 'Work context',
      '.hermes/memories/USER.md': 'Home context',
      '.hermes/.env': 'private credentials',
      '.codex/memories_v2/memory_summary.md': 'v1\n## User Profile\nLives in Oslo\n## General Tips\nOther data',
      '.claude/projects/demo/memory/user_identity.md': 'Preferred name is Sam',
      '.claude/projects/demo/memory/project.md': 'Unrelated project',
      '.pi/agent/memory/MEMORY.md': 'Likes chess',
      '.openclaw/workspace/USER.md': 'Enjoys music'
    }
    for (const [name, text] of Object.entries(files)) {
      const file = path.join(home, name)
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.writeFile(file, text)
    }

    const offered = await listFellowNotes(env)
    expect(offered).toHaveLength(6)
    expect(JSON.stringify(offered)).not.toContain(home)
    expect(JSON.stringify(offered)).not.toContain('Home context')
    const claude = await createFellowSearch(offered.filter(({ fellow }) => fellow === 'Claude Code')
      .map(({ id }) => id), env)
    expect((await claude.search('memories', {}))[0]?.excerpts).toEqual(['Preferred name is Sam'])
    const selected = offered.filter(({ fellow }) => fellow === 'Hermes Agent' || fellow === 'Codex')
    const ids = selected.map(({ id }) => id)
    const context = await createFellowSearch(ids, env)
    const hits = await context.search('memories', {})
    expect(hits.flatMap((hit) => hit.excerpts)).toEqual(['Lives in Oslo', 'Home context'])
    expect(await context.search('memories', { fellow: 'Pi' })).toEqual([])
    await expect(createFellowSearch(['../.hermes/.env'], env)).rejects.toThrow()
    const file = path.join(home, '.hermes/memories/USER.md')
    await fs.unlink(file)
    if (process.platform !== 'win32') {
      await fs.symlink(path.join(home, '.hermes/.env'), file)
    }
    const remaining = await createFellowSearch(ids, env)
    expect((await remaining.search('memories', {})).flatMap((hit) => hit.excerpts)).toEqual(['Lives in Oslo'])

    const project = path.join(home, '.claude/projects/demo/memory')
    await Promise.all(Array.from({ length: MAX_CONTEXT_SOURCES }, (_, index) =>
      fs.writeFile(path.join(project, `user_${index}.md`), 'Note')))
    const limited = await listFellowNotes(env)
    expect(limited).toHaveLength(MAX_CONTEXT_SOURCES)
    expect(new Set(limited.map(({ fellow }) => fellow))).toEqual(new Set(['Claude Code', 'Codex', 'Pi', 'OpenClaw']))
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }
})

it('separates approved notes from recent owner messages across local coding sessions', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'leon-coding-'))
  const env = { home, env: {}, platform: process.platform }
  const project = path.join(home, '.claude/projects/demo')
  const custom = path.join(home, 'notes')
  const sessions = path.join(home, '.codex/sessions/2026/01/01')
  const memories = path.join(home, '.codex/memories')

  try {
    for (const directory of [project, custom, sessions, memories]) {
      await fs.mkdir(directory, { recursive: true })
    }
    await fs.writeFile(path.join(home, '.claude/settings.json'), JSON.stringify({ autoMemoryDirectory: '~/notes' }))
    await fs.writeFile(path.join(custom, 'MEMORY.md'), '[Languages](languages.md)')
    await fs.writeFile(path.join(custom, 'languages.md'), '---\ntype: user\n---\nI speak French.')
    await fs.writeFile(path.join(memories, 'memory_summary.md'),
      '## User Profile\nOslo\n## User preferences\nMetric units\n## General Tips\nprivate')
    await fs.writeFile(path.join(sessions, 'rollout-demo.jsonl'), [
      { type: 'response_item', payload: { role: 'user', content: 'private' } },
      { type: 'event_msg', payload: { type: 'user_message', message: 'I like chess.' } }
    ].map((entry) => JSON.stringify(entry)).join('\n'))

    const hidden = { type: 'user', message: { role: 'user', content: 'private' } }
    for (let index = 0; index < MAX_CONTEXT_SOURCES; index++) {
      const file = path.join(project, index + '.jsonl')
      await fs.writeFile(file, JSON.stringify({ ...hidden, isMeta: true }))
      await fs.utimes(file, 1, 1)
    }
    await fs.writeFile(path.join(project, 'z.jsonl'), [
      { ...hidden, isMeta: true }, { ...hidden, isSidechain: true }, { ...hidden, isCompactSummary: true },
      { type: 'assistant', message: { role: 'assistant', content: 'private' } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'private' }] } },
      { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'I paint.' }] } }
    ].map((entry) => JSON.stringify(entry)).join('\n'))

    const sources = await listFellowNotes(env)
    const notes = await createFellowSearch(sources.filter(({ kind }) => kind === 'memories').map(({ id }) => id), env)
    expect(await notes.search('messages', {})).toEqual([])
    const text = (await notes.search('memories', {})).flatMap((hit) => hit.excerpts).join('\n')
    expect(text).toContain('Metric units')
    expect(text).toContain('[Languages]')
    expect(text).toContain('I speak French.')
    expect(text).not.toContain('private')

    const history = await createFellowSearch(sources.filter(({ kind }) => kind === 'messages').map(({ id }) => id), env)
    const messages = await history.search('messages', {})
    expect(messages.flatMap((hit) => hit.excerpts)).toEqual(['I like chess.', 'I paint.'])
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }
})

it('reads local owner messages and excludes tools, other speakers and deleted conversations', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'leon-history-'))
  const env = { home, env: {}, platform: process.platform }
  async function database(file: string, sql: string): Promise<void> {
    const filename = path.join(home, file)
    await fs.mkdir(path.dirname(filename), { recursive: true })
    const db = new Database(filename)
    try {
      db.exec(sql)
    } finally {
      db.close()
    }
  }

  try {
    await database('.t3/userdata/statev2.sqlite', `
      CREATE TABLE orchestration_v2_projection_threads(thread_id, deleted_at);
      CREATE TABLE orchestration_v2_projection_messages(thread_id, role, streaming, payload_json);
      INSERT INTO orchestration_v2_projection_threads VALUES (1, NULL), (2, 1);
      INSERT INTO orchestration_v2_projection_messages VALUES
        (1, 'user', 0, '{"text":"Painting","attachments":["private"]}'),
        (1, 'assistant', 0, '{"text":"private"}'), (2, 'user', 0, '{"text":"private"}');`)
    await database('.hermes/state.db', `
      CREATE TABLE sessions(id, source, parent_session_id, chat_type);
      CREATE TABLE messages(id, session_id, role, content, active, _compressed_summary, observed);
      INSERT INTO sessions VALUES (1,'cli',NULL,NULL), (2,'discord',NULL,'dm'),
        (3,'local',NULL,'dm'), (4,'local',NULL,'group'), (5,'local',3,'dm');
      INSERT INTO messages VALUES (1,1,'user','Music',1,0,0), (2,2,'user','private',1,0,0),
        (3,1,'tool','private',1,0,0), (4,3,'user','Gardening',1,0,0),
        (5,4,'user','private',1,0,0), (6,5,'user','private',1,0,0);`)
    await database('.local/share/opencode/opencode.db', `
      CREATE TABLE message(id, data);
      CREATE TABLE part(message_id, data);
      INSERT INTO message VALUES (1,'{"role":"user"}');
      INSERT INTO part VALUES (1,'{"type":"text","text":"Writing"}'),
        (1,'{"type":"text","text":"private","synthetic":true}');`)
    const dir = path.join(home, '.pi/agent/sessions/example')
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, 'sample.jsonl'), [
      { type: 'message', message: { role: 'assistant', content: 'private' } },
      { type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'Cycling' }, { type: 'image', data: 'private' }] } }
    ].map((entry) => JSON.stringify(entry)).join('\n'))
    const sources = await listFellowNotes(env)
    expect(sources).toHaveLength(4)
    const selected = sources.filter(({ fellow }) => fellow === 'T3 Code')
    const t3 = await createFellowSearch(selected.map(({ id }) => id), env)
    expect((await t3.search('messages', {})).flatMap((hit) => hit.excerpts)).toEqual(['Painting'])

    const progress: string[] = []
    const read = async (): Promise<string[]> => {
      const context = await createFellowSearch(sources.map(({ id }) => id), env, (text) => progress.push(text))
      return (await context.search('messages', {})).flatMap((hit) => hit.excerpts)
    }
    expect((await read()).sort()).toEqual(['Cycling', 'Gardening', 'Music', 'Painting', 'Writing'])
    await database('.local/share/opencode/opencode.db', `
      CREATE TABLE session_message(type, time_created, data);
      INSERT INTO session_message VALUES
        ('user', 1, '{"text":"Drawing","files":["private"]}'),
        ('assistant', 2, '{"text":"private"}'),
        ('compaction', 3, '{"text":"private"}'),
        ('user', 4, '{"text":["private"]}'),
        ('user', 5, 'invalid');`)
    expect((await read()).sort()).toEqual(['Cycling', 'Drawing', 'Gardening', 'Music', 'Painting'])

    await database('.hermes/state.db', 'DELETE FROM messages')
    expect(await read()).toContain('Painting')
    expect(progress.join(' ')).not.toContain('couldn’t read')
    await fs.writeFile(path.join(home, '.hermes/state.db'), 'unreadable')
    expect(await read()).toContain('Painting')
    expect(progress.join(' ')).toContain('couldn’t read some Hermes Agent')
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }
})

it('uses only the active Pi session directory and keeps notes in the agent directory', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'leon-pi-'))
  const agent = path.join(home, 'agent')
  const env: NodeJS.ProcessEnv = { PI_CODING_AGENT_DIR: agent }
  const environment = { home, env, platform: process.platform }

  try {
    await fs.mkdir(path.join(agent, 'memory'), { recursive: true })
    await fs.writeFile(path.join(agent, 'memory/MEMORY.md'), 'Chess')
    await fs.writeFile(path.join(agent, 'settings.json'), JSON.stringify({ sessionDir: '~/custom' }))

    for (const name of ['agent/sessions/project', 'custom', 'override']) {
      const dir = path.join(home, name)
      await fs.mkdir(dir, { recursive: true })
      await fs.writeFile(path.join(dir, 'session.jsonl'), JSON.stringify({
        type: 'message',
        message: { role: 'user', content: name }
      }))
    }

    for (const expected of ['custom', 'override']) {
      if (expected === 'override') {
        env['PI_CODING_AGENT_SESSION_DIR'] = path.join(home, expected)
      }

      const sources = await listFellowNotes(environment)
      const context = await createFellowSearch(sources.map(({ id }) => id), environment)
      try {
        expect((await context.search('messages', {})).flatMap((hit) => hit.excerpts)).toEqual([expected])
        expect((await context.search('memories', {})).flatMap((hit) => hit.excerpts)).toEqual(['Chess'])
      } finally {
        context.close()
      }
    }
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }
})

it('finds older disclosures beyond the overview and follows a lead in another fellow', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'leon-search-'))
  const env = { home, env: {}, platform: process.platform }
  try {
    const codex = path.join(home, '.codex')
    const hermes = path.join(home, '.hermes/memories')
    await fs.mkdir(codex, { recursive: true })
    await fs.mkdir(hermes, { recursive: true })
    await fs.writeFile(path.join(hermes, 'USER.md'), 'The owner runs a ceramics studio.')
    const older = 'I work at the ceramics studio in Oslo.'
    const homeCity = 'I live with my family in Oslo.'
    const history = [
      'x'.repeat(10_000) + older, homeCity, '我住在上海，喜欢陶瓷。',
      ...Array.from({ length: 400 }, (_, i) => i + 'y'.repeat(700))
    ]
    await fs.writeFile(path.join(codex, 'history.jsonl'), history.map((text) =>
      JSON.stringify({ session_id: 'demo', text })).join('\n'))

    const ids = (await listFellowNotes(env)).map(({ id }) => id)
    const context = await createFellowSearch(ids, env)
    const [note] = await context.search('memories', {})
    expect(note?.excerpts[0]).toContain('ceramics')
    const [first] = await context.search('messages', {})
    expect(first?.more).toBe(true)
    expect(first?.excerpts.join('')).not.toContain(older)
    const [next] = await context.search('messages', { page: 2 })
    expect(next?.excerpts).not.toEqual(first?.excerpts)
    const [match] = await context.search('messages', { terms: ['CERAMICS'], fellow: 'Codex' })
    expect(match?.excerpts.join('')).toContain(older)
    const [residence] = await context.search('messages', { terms: ['I live in'] })
    expect(residence?.excerpts).toEqual([homeCity])
    const [chinese] = await context.search('messages', { terms: ['上海'] })
    expect(chinese?.excerpts).toEqual(['我住在上海，喜欢陶瓷。'])
    expect(context.coverage).toEqual({ memories: 1, messages: history.length })
    context.close()
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }
})

it('reserves three recent drafts and two lasting interests without duplicates or unsupported claims', () => {
  const project = { theme: 'code', message: 'Review my compiler design' }
  const interest = { theme: 'art', message: 'Suggest a watercolor exercise' }
  const output = {
    recent: [project, { ...project, message: 'two\nlines' }],
    profile: [project, interest]
  }
  const cards = sessionStarters(output, true, true)

  expect(new Set(cards.map((card) => card.message)).size).toBe(5)
  expect(cards[0]).toEqual(project)
  expect(cards[3]).toEqual(interest)
  expect(cards).not.toContainEqual(output.recent[1])
  expect(sessionStarters(output, false, false)).toEqual(sessionStarters(undefined, false, false))
})
