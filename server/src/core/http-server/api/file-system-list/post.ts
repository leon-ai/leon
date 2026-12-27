import fs from 'node:fs'
import os from 'node:os'
import { setImmediate } from 'node:timers/promises'
import path from 'node:path'

import type { FastifyPluginAsync, FastifySchema } from 'fastify'
import { Type } from '@sinclair/typebox'
import type { Static } from '@sinclair/typebox'

import type { APIOptions } from '@/core/http-server/http-server'
import { WorkspaceResourceKind } from '@@/bridges/runtime/contracts/workspace'
import { CONVERSATION_REPOSITORY } from '@/core/session-manager/conversation-repository'
import { referenceIndex } from './reference-index'
import { FileHelper } from '@/helpers/file-helper'

const MIN_SEARCH_LENGTH = 2
const MAX_SEARCH_RESULTS = 30
const MAX_RECENCY_CANDIDATES = 100
const METADATA_BATCH_SIZE = 8
const SEARCH_BATCH_SIZE = 4_096
const FILE_SYSTEM_TRIGGER = '@'
const PATH_SEPARATOR = '/'
const MAXIMUM_FILE_SYSTEM_ENTRIES = 80
const MAXIMUM_EXPANDED_FOLDERS = 5
const MAXIMUM_FOLDER_CHILDREN = 24
const ROOT_PATH_VALUE = '@/'

const postFileSystemListSchema = {
  body: Type.Object({
    value: Type.String(),
    directory: Type.Optional(Type.String()),
    workspace_id: Type.Optional(Type.String()),
    folders_only: Type.Optional(Type.Boolean())
  })
} satisfies FastifySchema

interface PostFileSystemListSchema {
  body: Static<typeof postFileSystemListSchema.body>
}

interface FileSystemListEntry {
  name: string
  value: string
  absolutePath: string
  iconName: string
  type: 'file' | 'folder'
}

interface ScoredFileSystemListEntry extends FileSystemListEntry {
  entryPath: string
  score: number
}

function getRootPath(): string {
  return path.parse(os.homedir()).root
}

function normalizePathValue(value: string): string {
  return value.replaceAll(path.win32.sep, PATH_SEPARATOR)
}

function parsePathValue(value: string, foldersOnly = false, directory?: string): {
  directoryPath: string
  directoryValue: string
  query: string
} {
  // Composer filters are relative to the folder selected in the explorer.
  if (directory !== undefined) {
    const base = FileHelper.expandHomeAlias(directory.replaceAll(path.win32.sep, path.sep))
    const directoryPath = path.resolve(os.homedir(), base)

    return { directoryPath, directoryValue: formatAbsolutePath(directoryPath, 'folder'), query: value }
  }

  if (foldersOnly) {
    const input = value.trim().replaceAll(path.win32.sep, path.sep)
    const expanded = FileHelper.expandHomeAlias(input || '~')
    const normalized = path.normalize(expanded)
    const hasTrailingSeparator = !input || input === '~' || input.endsWith(path.sep)
    const directoryPath = path.resolve(os.homedir(), hasTrailingSeparator ? normalized : path.dirname(normalized))

    return { directoryPath, directoryValue: directoryPath, query: hasTrailingSeparator ? '' : path.basename(normalized) }
  }
  const normalizedValue = normalizePathValue(value.trim())
  const tokenValue = normalizedValue.startsWith(FILE_SYSTEM_TRIGGER)
    ? normalizedValue.slice(FILE_SYSTEM_TRIGGER.length)
    : normalizedValue
  const lastSeparatorIndex = tokenValue.lastIndexOf(PATH_SEPARATOR)
  const hasTrailingSeparator = tokenValue.endsWith(PATH_SEPARATOR)
  const directoryValue =
    hasTrailingSeparator || lastSeparatorIndex === -1
      ? hasTrailingSeparator
        ? tokenValue
        : ''
      : tokenValue.slice(0, lastSeparatorIndex + 1)
  const query =
    hasTrailingSeparator || lastSeparatorIndex === -1
      ? hasTrailingSeparator
        ? ''
        : tokenValue
      : tokenValue.slice(lastSeparatorIndex + 1)
  const rootPath = getRootPath()
  const directoryPath = directoryValue.startsWith(PATH_SEPARATOR)
    ? path.resolve(rootPath, directoryValue.slice(1))
    : path.resolve(os.homedir(), directoryValue)

  return {
    directoryPath,
    directoryValue,
    query
  }
}

function getFuzzyScore(query: string, value: string): number | null {
  const normalizedQuery = query.toLowerCase()
  const normalizedValue = value.toLowerCase()

  if (!normalizedQuery) {
    return 0
  }

  if (normalizedValue.startsWith(normalizedQuery)) {
    return 0
  }

  const includedAt = normalizedValue.indexOf(normalizedQuery)

  if (includedAt !== -1) {
    return includedAt + 10
  }

  let score = 20
  let valueIndex = 0

  for (const queryCharacter of normalizedQuery) {
    const foundAt = normalizedValue.indexOf(queryCharacter, valueIndex)

    if (foundAt === -1) {
      return null
    }

    score += foundAt - valueIndex
    valueIndex = foundAt + 1
  }

  return score
}

function buildEntryValue(directoryValue: string, entryName: string): string {
  if (directoryValue === PATH_SEPARATOR) {
    return `${ROOT_PATH_VALUE}${entryName}`
  }

  return `${FILE_SYSTEM_TRIGGER}${directoryValue}${entryName}`
}

function formatAbsolutePath(entryPath: string, type: FileSystemListEntry['type']): string {
  if (type === 'file' || entryPath.endsWith(path.sep)) {
    return entryPath
  }

  return `${entryPath}${path.sep}`
}

function sortEntries(
  leftEntry: ScoredFileSystemListEntry,
  rightEntry: ScoredFileSystemListEntry
): number {
  if (leftEntry.type !== rightEntry.type) {
    return leftEntry.type === 'folder' ? -1 : 1
  }

  if (leftEntry.score !== rightEntry.score) {
    return leftEntry.score - rightEntry.score
  }

  return leftEntry.name.localeCompare(rightEntry.name)
}

async function listFolderChildren(
  parentEntry: ScoredFileSystemListEntry
): Promise<ScoredFileSystemListEntry[]> {
  try {
    const childEntries = await fs.promises.readdir(parentEntry.entryPath, {
      withFileTypes: true
    })

    return childEntries
      .filter((entry) => entry.isDirectory() || entry.isFile())
      .map((entry) => {
        const type: FileSystemListEntry['type'] = entry.isDirectory()
          ? 'folder'
          : 'file'
        const entryPath = path.join(parentEntry.entryPath, entry.name)

        return {
          name: entry.name,
          value: `${parentEntry.value}${entry.name}${
            type === 'folder' ? PATH_SEPARATOR : ''
          }`,
          absolutePath: formatAbsolutePath(entryPath, type),
          iconName:
            type === 'folder'
              ? FileHelper.FOLDER_REMIX_ICON_NAME
              : FileHelper.getRemixIconName(entry.name),
          type,
          entryPath,
          score: 0
        }
      })
      .sort(sortEntries)
      .slice(0, MAXIMUM_FOLDER_CHILDREN)
  } catch {
    return []
  }
}

async function expandMatchedFolders(
  entries: ScoredFileSystemListEntry[],
  query: string
): Promise<ScoredFileSystemListEntry[]> {
  if (!query) {
    return entries
  }

  const foldersToExpand = entries
    .filter((entry) => entry.type === 'folder')
    .slice(0, MAXIMUM_EXPANDED_FOLDERS)
  const expandedEntries: ScoredFileSystemListEntry[] = []

  for (const entry of entries) {
    expandedEntries.push(entry)

    if (!foldersToExpand.includes(entry)) {
      continue
    }

    expandedEntries.push(...(await listFolderChildren(entry)))
  }

  return expandedEntries
}

enum ReferenceRank {
  CaseFilename,
  CaseStem,
  CasePrefix,
  Filename,
  Stem,
  Prefix,
  Substring,
  Path,
  Fuzzy
}

interface ReferenceMatch {
  name: string
  absolutePath: string
  type: FileSystemListEntry['type']
  relativeDirectory: string
  rank: number
  depth: number
  modified: number
}

function compareReferences(a: ReferenceMatch, b: ReferenceMatch): number {
  // Short paths keep duplicate filenames in projects ahead of deep generated trees.
  return a.rank - b.rank || b.modified - a.modified || a.relativeDirectory.length - b.relativeDirectory.length ||
    a.depth - b.depth || a.name.localeCompare(b.name) ||
    a.absolutePath.localeCompare(b.absolutePath)
}

// Keep only the best suggestions, even when a short query matches almost every file.
async function searchReferences(directory: string, query: string, workspaceId: string | undefined,
  direct: fs.Dirent[], canceled: () => boolean): Promise<{
    entries: Omit<ReferenceMatch, 'rank' | 'depth' | 'modified'>[]
    searching: boolean
  }> {
  const workspace = workspaceId ? CONVERSATION_REPOSITORY.workspaces.get(workspaceId) : undefined
  const folders = workspace?.resources.filter((resource) => resource.kind === WorkspaceResourceKind.Folder) ?? []
  const roots = [...new Set([directory, ...folders.map((folder) => path.resolve(folder.location))])]
  const needle = normalizePathValue(query.toLowerCase())
  const preferCase = query !== query.toLowerCase()
  const indexes = await Promise.all(roots.map((root) => referenceIndex(root, needle)))
  const best: ReferenceMatch[] = []

  function consider(root: string, relative: string, type: FileSystemListEntry['type']): void {
    const name = path.basename(relative)
    const lower = name.toLowerCase()
    let rank: number
    if (preferCase && name === query) {
      rank = ReferenceRank.CaseFilename
    } else if (preferCase && path.parse(name).name === query) {
      rank = ReferenceRank.CaseStem
    } else if (preferCase && name.startsWith(query)) {
      rank = ReferenceRank.CasePrefix
    } else if (lower === needle) {
      rank = ReferenceRank.Filename
    } else if (path.parse(lower).name === needle) {
      rank = ReferenceRank.Stem
    } else if (lower.startsWith(needle)) {
      rank = ReferenceRank.Prefix
    } else if (lower.includes(needle)) {
      rank = ReferenceRank.Substring
    } else if (normalizePathValue(relative.toLowerCase()).includes(needle)) {
      rank = ReferenceRank.Path
    } else {
      const score = getFuzzyScore(needle, lower)
      if (score === null) {
        return
      }
      rank = ReferenceRank.Fuzzy + score
    }

    if (best.length === MAX_RECENCY_CANDIDATES && rank > best.at(-1)!.rank) {
      return
    }
    const parent = path.dirname(relative)
    const relativeDirectory = roots.length > 1 ? path.join(path.basename(root), parent) : parent
    const absolutePath = formatAbsolutePath(path.join(root, relative), type)
    const match = { name, absolutePath, type, relativeDirectory: relativeDirectory + path.sep,
      rank, modified: 0, depth: parent === '.' ? 0 : parent.split(path.sep).length }

    if (best.length === MAX_RECENCY_CANDIDATES && compareReferences(match, best.at(-1)!) >= 0 ||
      best.some((item) => item.absolutePath === absolutePath)) {
      return
    }
    best.push(match)
    best.sort(compareReferences)
    if (best.length > MAX_RECENCY_CANDIDATES) {
      best.pop()
    }
  }

  for (const entry of direct) {
    if (entry.isDirectory() || entry.isFile()) {
      consider(directory, entry.name, entry.isDirectory() ? 'folder' : 'file')
    }
  }
  for (const [index, { paths: files }] of indexes.entries()) {
    for (let offset = 0; offset < files.length; offset++) {
      if (offset && offset % SEARCH_BATCH_SIZE === 0) {
        await setImmediate()
      }
      if (canceled()) {
        return { entries: [], searching: false }
      }
      const file = files[offset]!
      consider(roots[index]!, file, file.endsWith(path.sep) ? 'folder' : 'file')
    }
  }

  // Lower relevance tiers cannot overtake the last visible match.
  const cutoff = best[MAX_SEARCH_RESULTS - 1]?.rank
  const shortlist = cutoff === undefined ? best : best.filter((match) => match.rank <= cutoff)

  // Stat only the shortlist, in small batches. Newly modified files win ties
  // within a relevance tier, never over a stronger filename match.
  for (let start = 0; start < shortlist.length && !canceled(); start += METADATA_BATCH_SIZE) {
    await Promise.all(shortlist.slice(start, start + METADATA_BATCH_SIZE).map(async (match) => {
      try {
        match.modified = (await fs.promises.lstat(match.absolutePath)).mtimeMs
      } catch {
        // A cached path may have disappeared since discovery.
        match.modified = Number.NEGATIVE_INFINITY
      }
    }))
  }

  return {
    entries: shortlist.filter((match) => Number.isFinite(match.modified)).sort(compareReferences).slice(0, MAX_SEARCH_RESULTS)
      .map(({ name, type, absolutePath, relativeDirectory }) => ({ name, type, absolutePath, relativeDirectory })),
    searching: indexes.some((index) => index.searching)
  }
}

export const postFileSystemList: FastifyPluginAsync<APIOptions> = async (
  fastify,
  options
) => {
  fastify.route<{
    Body: PostFileSystemListSchema['body']
  }>({
    method: 'POST',
    url: `/api/${options.apiVersion}/file-system/list`,
    schema: postFileSystemListSchema,
    handler: async (request, reply) => {
      const { value, folders_only: foldersOnly, directory } = request.body
      const browsing = foldersOnly || directory !== undefined
      const { directoryPath, directoryValue, query } = parsePathValue(
        value, foldersOnly, directory
      )

      try {
        const directoryEntries = await fs.promises.readdir(directoryPath, {
          withFileTypes: true
        })
        if (directory !== undefined && !foldersOnly && query.length >= MIN_SEARCH_LENGTH) {
          const result = await searchReferences(directoryPath, query, request.body.workspace_id,
            directoryEntries, () => reply.raw.destroyed)

          return reply.send({ success: true, ...result, directory: formatAbsolutePath(directoryPath, 'folder'),
            parent: formatAbsolutePath(path.dirname(directoryPath), 'folder') })
        }

        const matchedEntries = directoryEntries
          .filter((entry) => entry.isDirectory() || !foldersOnly && entry.isFile())
          .map((entry) => {
            const type: FileSystemListEntry['type'] = entry.isDirectory()
              ? 'folder'
              : 'file'
            const score = getFuzzyScore(query, entry.name)

            if (score === null) {
              return null
            }

            const entryPath = path.join(directoryPath, entry.name)

            return {
              name: entry.name,
              value: `${buildEntryValue(directoryValue, entry.name)}${
                type === 'folder' ? PATH_SEPARATOR : ''
              }`,
              absolutePath: formatAbsolutePath(entryPath, type),
              iconName:
                type === 'folder'
                  ? FileHelper.FOLDER_REMIX_ICON_NAME
                  : FileHelper.getRemixIconName(entry.name),
              type,
              entryPath,
              score
            }
          })
          .filter((entry): entry is ScoredFileSystemListEntry => {
            return entry !== null
          })
          .sort(sortEntries)

        const entries = (browsing ? matchedEntries : await expandMatchedFolders(matchedEntries, query))
          .slice(0, MAXIMUM_FILE_SYSTEM_ENTRIES)
          .map(({ name, value, absolutePath, iconName, type }) => {
            return {
              name,
              value,
              absolutePath,
              iconName,
              type
            }
          })

        reply.send({
          success: true,
          entries,
          ...(browsing ? {
            directory: formatAbsolutePath(directoryPath, 'folder'),
            parent: formatAbsolutePath(path.dirname(directoryPath), 'folder')
          } : {})
        })
      } catch (error) {
        reply.send({
          success: !browsing,
          entries: [],
          message: error instanceof Error ? error.message : String(error)
        })
      }
    }
  })
}

export default postFileSystemList
