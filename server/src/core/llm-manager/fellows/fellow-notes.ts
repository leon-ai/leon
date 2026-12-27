import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'

import { INTRODUCTION_DETAIL_LIMIT, type IntroductionCoverage, type IntroductionSource } from '@@/bridges/runtime/contracts/onboarding'
import { FileHelper } from '@/helpers/file-helper'
import { StringHelper } from '@/helpers/string-helper'
import { FellowIndex } from './fellow-index'
import { readFellowHistory } from './fellow-history'
import { FELLOWS, getFellowDirectory, getFellowEnvironment } from './fellow-catalog'

export const MAX_CONTEXT_SOURCES = 64
const PAGE_LENGTH = 4_000
const EXCERPT_LENGTH = 800
const MAX_SESSION_FILES = 16
const MAX_NOTE_BYTES = 128 * 1_024
const CODEX_PROFILE = /^## User (?:Profile|preferences)\s*\n([\s\S]*?)(?=^## |(?![\s\S]))/gimu
const CLAUDE_INDEX = 'MEMORY.md'
const CLAUDE_PERSONAL = /^(?:user|feedback)/iu
const CLAUDE_PERSONAL_TYPE = /^---\r?\n(?:(?!^---)[^\n]*\n)*?type:\s*(?:user|feedback)\s*$/imu

export type FellowSourceKind = IntroductionSource['kind']

interface Note extends IntroductionSource {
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
  close: () => void
  coverage: IntroductionCoverage
  sources: Record<FellowSourceKind, string[]>
  search: (kind: FellowSourceKind, options: SearchOptions) => Promise<SearchResult[]>
}

interface Candidate {
  file: string
  modified: number
}

// Only match catalog paths, never a path supplied by the client or by a memory file.
async function findNotes(root: string, parts: string[], maximum = MAX_NOTE_BYTES): Promise<Candidate[]> {
  const stat = await fs.lstat(root).catch(() => null)
  if (!stat || stat.isSymbolicLink()) {
    return []
  }
  const [part, ...rest] = parts
  if (!part) {
    return stat.isFile() && stat.size > 0 && stat.size <= maximum ? [{ file: root, modified: stat.mtimeMs }] : []
  }
  if (!stat.isDirectory()) {
    return []
  }
  if (!part.includes('*')) {
    return findNotes(path.join(root, part), rest, maximum)
  }

  // Walk every matching directory before ranking sessions. Limit concurrent
  // metadata reads even when a project contains years of history.
  const files: Candidate[] = []
  const names = (await fs.readdir(root)).filter((name) => path.matchesGlob(name, part))
  for (let start = 0; start < names.length; start += MAX_CONTEXT_SOURCES) {
    const batch = names.slice(start, start + MAX_CONTEXT_SOURCES)
    if (rest.length) {
      for (const name of batch) {
        files.push(...await findNotes(path.join(root, name), rest, maximum).catch(() => []))
      }
    } else {
      const matches = await Promise.all(batch.map((name) => findNotes(path.join(root, name), rest, maximum)))
      files.push(...matches.flat())
    }
  }
  return files
}

async function readNote(file: string, app?: string): Promise<string> {
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size > MAX_NOTE_BYTES) {
      throw new Error('This note is unavailable.')
    }
    const text = await handle.readFile('utf8')
    if (app === 'codex') {
      return [...text.matchAll(CODEX_PROFILE)].map((match) => match[1]?.trim()).join('\n')
    }
    if (app === 'claude-code') {
      const name = path.basename(file)
      // Index links are evidence only. Never follow a path from a note.
      if (name !== CLAUDE_INDEX && !CLAUDE_PERSONAL.test(name) && !CLAUDE_PERSONAL_TYPE.test(text)) {
        return ''
      }
    }
    return text.trim()
  } finally {
    await handle.close()
  }
}

/**
 * Only user-level settings can redirect discovery. Relative paths depend on
 * the fellow's launch directory and cannot be resolved from Leon's workspace.
 */
async function configuredDirectory(
  root: string,
  home: string,
  settings: string,
  key: string,
  override?: string
): Promise<string | undefined> {
  let configured: unknown = override
  if (!configured) {
    const [candidate] = await findNotes(root, [settings])
    if (!candidate) {
      return
    }
    configured = JSON.parse(await readNote(candidate.file))?.[key]
  }

  if (typeof configured !== 'string' || !configured) {
    return
  }
  const directory = FileHelper.expandHomeAlias(configured, home)
  return path.isAbsolute(directory) ? path.normalize(directory) : undefined
}

function newestFiles(files: Candidate[], limit: number): string[] {
  return files.sort((a, b) => b.modified - a.modified).slice(0, limit).map(({ file }) => file)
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
    const memoryRoot = fellow.id === 'claude-code'
      ? await configuredDirectory(
        root, environment.home, fellow.files[1]![0]!, 'autoMemoryDirectory'
      ).catch(() => undefined)
      : undefined
    for (const pattern of fellow.personalNotes ?? []) {
      const parts = memoryRoot ? [path.basename(pattern)] : pattern.split('/')
      const files = await findNotes(memoryRoot ?? root, parts).catch(() => [])
      for (const file of newestFiles(files, MAX_CONTEXT_SOURCES)) {
        add(file, 'memories')
      }
    }

    // Pi writes directly into an explicit session directory, without project folders.
    const sessionRoot = fellow.sessionDirectorySetting
      ? await configuredDirectory(
        root,
        environment.home,
        fellow.files[1]![0]!,
        fellow.sessionDirectorySetting,
        fellow.sessionDirectoryEnv && environment.env[fellow.sessionDirectoryEnv]
      ).catch(() => undefined)
      : undefined
    for (const pattern of [fellow.messageHistory, fellow.sessions]) {
      if (!pattern) {
        continue
      }
      const parts = sessionRoot ? [path.basename(pattern)] : pattern.split('/')
      const files = await findNotes(sessionRoot ?? root, parts, Infinity).catch(() => [])
      for (const file of newestFiles(files, MAX_SESSION_FILES)) {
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
  const groups = Map.groupBy(notes, (note) => note.app + note.kind)
  const offered: IntroductionSource[] = []
  for (let index = 0; offered.length < notes.length && offered.length < MAX_CONTEXT_SOURCES; index++) {
    for (const group of groups.values()) {
      const note = group[index]
      if (note && offered.length < MAX_CONTEXT_SOURCES) {
        offered.push({ id: note.id, fellow: note.fellow, kind: note.kind })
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

  const coverage = { memories: 0, messages: 0 }
  const indexes = new Map<string, FellowIndex>()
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
        entries = [...new Set(await readFellowHistory(files.map(({ file }) => file), files[0]!.app))]
      } catch {
        failed = true
      }
    } else {
      for (const { file, app } of files) {
        try {
          entries.push(await readNote(file, app))
        } catch {
          failed = true
        }
      }
    }
    if (failed) {
      progress?.('I couldn’t read some ' + fellow + ' ' + kind + '.')
    }
    // Count usable records once per cached source, independent of pagination and repeated searches.
    const records = entries.filter(Boolean)
    coverage[kind] += records.length
    return excerpts(records)
  }

  return {
    sources, coverage,
    close(): void {
      for (const index of indexes.values()) {
        index.close()
      }
      indexes.clear()
      cache.clear()
    },
    async search(kind, { fellow, terms = [], page = 1 }): Promise<SearchResult[]> {
      const names = sources[kind].filter((name) => !fellow || name === fellow)
      if (!names.length) {
        return []
      }
      const limit = Math.floor(PAGE_LENGTH / names.length)
      return Promise.all(names.map(async (name) => {
        const key = kind + ':' + name
        if (!cache.has(key)) {
          progress?.((kind === 'messages' ? 'Searching ' : 'Reading ') + name + ' ' + kind)
          cache.set(key, load(kind, name))
        }
        const entries = await cache.get(key)!
        if (terms.length && !indexes.has(key)) {
          indexes.set(key, new FellowIndex(entries))
        }
        const ranked = terms.length ? indexes.get(key)!.rank(terms) : entries
        const found: string[] = []
        let currentPage = 1
        let length = 0
        for (const text of ranked) {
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
