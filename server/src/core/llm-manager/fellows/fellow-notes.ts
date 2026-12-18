import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'

import { INTRODUCTION_DETAIL_LIMIT, type IntroductionSource } from '@@/bridges/runtime/contracts/onboarding'
import { StringHelper } from '@/helpers/string-helper'
import { readFellowHistory } from './fellow-history'
import { FELLOWS, getFellowDirectory, getFellowEnvironment } from './fellow-catalog'

export const MAX_CONTEXT_SOURCES = 64
const PAGE_LENGTH = 4_000
const EXCERPT_LENGTH = 800
const MAX_SESSION_FILES = 16
const MAX_NOTE_BYTES = 128 * 1_024
const CODEX_PROFILE = /^## User Profile\s*\n([\s\S]*?)(?=^## |(?![\s\S]))/imu

export type FellowSourceKind = 'memories' | 'messages'

interface Note extends IntroductionSource {
  kind: FellowSourceKind
  file: string
  app: string
}

interface SearchOptions {
  fellow?: string
  terms?: string[]
  page?: number
}

interface SearchResult {
  fellow: string
  excerpts: string[]
  more: boolean
}

export interface FellowSearch {
  sources: Record<FellowSourceKind, string[]>
  search: (kind: FellowSourceKind, options: SearchOptions) => Promise<SearchResult[]>
}

// Only match catalog paths, never a path supplied by the client or by a memory file.
async function findNotes(root: string, parts: string[], maximum = MAX_NOTE_BYTES): Promise<string[]> {
  const stat = await fs.lstat(root).catch(() => null)
  if (!stat || stat.isSymbolicLink()) {
    return []
  }
  const [part, ...rest] = parts
  if (!part) {
    return stat.isFile() && stat.size > 0 && stat.size <= maximum ? [root] : []
  }
  if (!stat.isDirectory()) {
    return []
  }
  const names = part.includes('*')
    ? (await fs.readdir(root)).filter((name) => path.matchesGlob(name, part)).slice(0, MAX_CONTEXT_SOURCES)
    : [part]

  return (await Promise.all(names.map((name) => findNotes(path.join(root, name), rest, maximum)))).flat()
}

async function readNote(file: string, profileOnly: boolean): Promise<string> {
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size > MAX_NOTE_BYTES) {
      throw new Error('This note is unavailable.')
    }
    const text = await handle.readFile('utf8')
    return (profileOnly ? CODEX_PROFILE.exec(text)?.[1] ?? '' : text).trim()
  } finally {
    await handle.close()
  }
}

async function availableNotes(environment: ReturnType<typeof getFellowEnvironment>,
  checking?: (name: string) => void, only?: string): Promise<Note[]> {
  const result: Note[] = []
  for (const fellow of FELLOWS) {
    if (only && fellow.label !== only) {
      continue
    }
    const root = getFellowDirectory(fellow, environment)
    if (checking && (await fs.lstat(root).catch(() => null))?.isDirectory()) {
      checking(fellow.label)
    }
    const add = (file: string, kind: FellowSourceKind): void => {
      result.push({
        id: createHash('sha256').update(file).digest('hex'),
        fellow: fellow.label, app: fellow.id, kind, file
      })
    }
    for (const pattern of fellow.personalNotes ?? []) {
      const files = await findNotes(root, pattern.split('/')).catch(() => [])
      for (const file of files) {
        add(file, 'memories')
      }
    }
    if (fellow.messageHistory) {
      const files = await findNotes(root, fellow.messageHistory.split('/'), Infinity).catch(() => [])
      const sessions = await Promise.all(files.map(async (file) => ({
        file, modified: (await fs.lstat(file).catch(() => null))?.mtimeMs ?? 0
      })))
      for (const { file } of sessions.sort((a, b) => b.modified - a.modified).slice(0, MAX_SESSION_FILES)) {
        add(file, 'messages')
      }
    }
  }
  return result
}

/**
 * Discover metadata only. Pin the offer to these files until the owner agrees.
 */
export async function listFellowNotes(environment = getFellowEnvironment(),
  checking?: (name: string) => void): Promise<IntroductionSource[]> {
  const notes = await availableNotes(environment, checking)
  // Give each fellow a first turn before taking more notes from a large collection.
  const groups = Map.groupBy(notes, (note) => note.fellow)
  const offered: IntroductionSource[] = []
  for (let index = 0; offered.length < notes.length && offered.length < MAX_CONTEXT_SOURCES; index++) {
    for (const group of groups.values()) {
      const note = group[index]
      if (note && offered.length < MAX_CONTEXT_SOURCES) {
        offered.push({ id: note.id, fellow: note.fellow })
      }
    }
  }
  return offered
}

// Keep neighboring text around matches and let the model page through long notes.
function excerpts(entries: string[]): string[] {
  const chunks = new Set<string>()
  for (const entry of entries) {
    const text = StringHelper.redactSecrets(entry).trim()
    for (let start = 0; start < text.length; start += EXCERPT_LENGTH - INTRODUCTION_DETAIL_LIMIT) {
      chunks.add(text.slice(start, start + EXCERPT_LENGTH))
      if (start + EXCERPT_LENGTH >= text.length) {
        break
      }
    }
  }
  return [...chunks]
}

/**
 * Limit each search to the approved files. Cache reads only for this introduction turn.
 */
export async function createFellowSearch(ids: string[], environment = getFellowEnvironment(),
  progress?: (message: string) => void): Promise<FellowSearch> {
  const notes = (await availableNotes(environment)).filter(({ id }) => ids.includes(id))
  if (!notes.length) {
    throw new Error('This note is unavailable.')
  }
  if (notes.length < ids.length) {
    progress?.('Some notes are no longer available. I’ll use the ones I can still read.')
  }
  const sources: FellowSearch['sources'] = { memories: [], messages: [] }
  for (const { kind, fellow } of notes) {
    if (!sources[kind].includes(fellow)) {
      sources[kind].push(fellow)
    }
  }

  const cache = new Map<string, Promise<string[]>>()
  async function load(kind: FellowSourceKind, fellow: string): Promise<string[]> {
    // The model may spend time deciding what to read. Recheck paths after that delay.
    const current = await availableNotes(environment, undefined, fellow)
    const selected = notes.filter((note) => note.fellow === fellow && note.kind === kind)
    const files = selected.filter((note) => current.some(({ id }) => id === note.id))
    let entries: string[] = []
    let failed = files.length !== selected.length
    if (kind === 'messages' && files.length) {
      try {
        entries = await readFellowHistory(files.map(({ file }) => file), files[0]!.app)
      } catch {
        failed = true
      }
    } else {
      for (const { file, app } of files) {
        try {
          entries.push(await readNote(file, app === 'codex'))
        } catch {
          failed = true
        }
      }
    }
    if (failed) {
      progress?.('I couldn’t read some ' + fellow + ' ' + kind + '.')
    }
    return excerpts(entries)
  }

  return {
    sources,
    async search(kind, { fellow, terms = [], page = 1 }): Promise<SearchResult[]> {
      const names = sources[kind].filter((name) => !fellow || name === fellow)
      if (!names.length) {
        return []
      }
      const needles = terms.map((term) => term.trim().toLowerCase()).filter(Boolean)
      const limit = Math.floor(PAGE_LENGTH / names.length)
      return Promise.all(names.map(async (name) => {
        const key = kind + ':' + name
        if (!cache.has(key)) {
          progress?.((kind === 'messages' ? 'Searching ' : 'Reading ') + name + ' ' + kind)
          cache.set(key, load(kind, name))
        }
        const found: string[] = []
        let currentPage = 1
        let length = 0
        for (const text of await cache.get(key)!) {
          const lower = text.toLowerCase()
          if (needles.length && !needles.some((term) => lower.includes(term))) {
            continue
          }
          if (length && length + text.length > limit) {
            length = 0
            currentPage++
          }
          if (currentPage > page) {
            break
          }
          length += text.length
          if (currentPage === page) {
            found.push(text)
          }
        }
        return { fellow: name, excerpts: found, more: currentPage > page }
      }))
    }
  }
}
