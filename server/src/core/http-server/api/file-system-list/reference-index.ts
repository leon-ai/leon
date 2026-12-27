import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { getRemoteSearchRoots, localSearchCommand, localSearchScope } from '@@/bridges/runtime/nodejs/local-search'
import { resolveToolBinaryPath } from '@@/bridges/runtime/nodejs/tool-binary'
import { LEON_TOOLKITS_PATH, PYTHON_RUNTIME_BIN_PATH, TOOLS_PATH } from '@/constants'
import { getActiveProfileName } from '@/core/profile-runtime/profile-context'
import { resolveToolDirectory } from '@/leon-roots'
import { SystemHelper } from '@/helpers/system-helper'
import type { ToolManifestSchema } from '@/schemas/tool-schemas'

const TOOLKIT = 'file_system'
const INDEX_TTL_MS = 60_000
const TIMEOUT_MS = 2_000
const HOME_TIMEOUT_MS = 8_000
const FIRST_RESULTS_MS = 180
const MAX_ENTRIES = 50_000
const MAX_BYTES = 8 * 1_024 * 1_024
const MAX_ROOTS = 4
const MAX_SCANS = 3
const THREADS = 2
// Ripgrep already skips hidden directories. Leave ambiguous names such as
// build, dist and tmp alone outside known system locations.
const GENERATED_DIRECTORIES = ['node_modules', 'bower_components', 'venv', '__pycache__']
const HOME_EXCLUSIONS: Partial<Record<NodeJS.Platform, string[]>> = {
  darwin: [
    'Library/Caches', 'Library/Logs', 'Library/Developer', 'Library/Containers',
    'Library/Group Containers', 'Library/pnpm/store', 'Library/pnpm/package-manager-store',
    'Library/Application Support/**/Cache', 'Library/Application Support/**/Code Cache',
    'Library/Application Support/**/GPUCache', 'Library/Application Support/**/Service Worker/CacheStorage'
  ],
  win32: [
    'AppData/Local/Temp', 'AppData/Local/Packages', 'AppData/Local/CrashDumps',
    'AppData/Local/pnpm/store', 'AppData/Local/npm-cache'
  ]
}

interface IndexEntry {
  filter: string
  entries: Set<string>
  controller: AbortController
  done: Promise<void>
  truncated: boolean
  expiry?: NodeJS.Timeout
}

const indexes = new Map<string, IndexEntry>()
let scans = 0

// Only use the bundled declaration. Browsing must never install a binary or
// execute a profile-supplied replacement for the search tool.
async function scan(directory: string, index: IndexEntry): Promise<void> {
  const { entries, filter } = index
  const signal = AbortSignal.any([index.controller.signal, AbortSignal.timeout(filter ? HOME_TIMEOUT_MS : TIMEOUT_MS)])
  const manifest: ToolManifestSchema = JSON.parse(await fs.readFile(
    path.join(resolveToolDirectory(TOOLS_PATH, TOOLKIT, 'ripgrep'), 'tool.json'), { encoding: 'utf8', signal }
  ))
  const source = manifest.binaries?.[SystemHelper.getBinariesFolderName()]
  if (!source) {
    return
  }

  const binary = resolveToolBinaryPath(LEON_TOOLKITS_PATH, TOOLKIT, source)
  await fs.access(binary, fs.constants.X_OK)
  const remote = await getRemoteSearchRoots(signal)
  if (!localSearchScope([directory], remote, true).paths.length) {
    return
  }

  const [root, home] = await Promise.all([fs.realpath(directory), fs.realpath(os.homedir())])
  const scope = localSearchScope([root], remote, true)
  if (!canIndex(root, home) || !scope.paths.length) {
    return
  }

  // Anchor exclusions to our cwd. A synced subfolder should not disable search
  // throughout the rest of the home directory.
  const globFlag = process.platform === 'win32' ? '--iglob' : '--glob'
  const ignored = scope.excluded.map((child) => '!/' + path.relative(root, child).split(path.sep).join('/'))

  // Only the recursive walker receives these patterns. Opening an excluded
  // directory explicitly still lists its contents through the ordinary picker.
  ignored.push(...GENERATED_DIRECTORIES.map((name) => '!' + name + '/'))
  if (path.relative(root, home) === '') {
    for (const pattern of HOME_EXCLUSIONS[process.platform] ?? []) {
      ignored.push('!/' + pattern + '/')
    }
  }
  const command = localSearchCommand(binary, [
    '--no-config', '--files', '--null', '--threads', String(THREADS), '--one-file-system',
    ...ignored.flatMap((glob) => [globFlag, glob])
  ], () => PYTHON_RUNTIME_BIN_PATH, { cwd: root })
  const child = spawn(command.binary, command.args, {
    cwd: command.cwd, windowsHide: true, signal, stdio: ['ignore', 'pipe', 'ignore']
  })
  // Optional discovery can fail or time out. Keep complete paths already read.
  child.on('error', () => {
    index.truncated = true
  })
  let pending = ''
  let bytes = 0
  child.stdout.setEncoding('utf8')
  try {
    for await (const chunk of child.stdout) {
      const records = (pending + chunk).split('\0')
      pending = records.pop()!
      for (const file of records) {
        // A home can contain far more paths than fit in a workspace index.
        // Count only matching paths against the cache budget, in any walk order.
        if (filter && !file.toLowerCase().includes(filter)) {
          continue
        }
        // When a folder matches, retain it once instead of every descendant.
        let candidate = file
        while (candidate !== '.' && !entries.has(candidate)) {
          if (!filter || (filter.includes(path.sep)
            ? candidate : path.basename(candidate)).toLowerCase().includes(filter)) {
            // Split strings can retain an entire stdout chunk for one match.
            // Cache a standalone copy while measuring its actual UTF-8 size.
            const encoded = Buffer.from(candidate)
            bytes += encoded.length + 1
            if (bytes > MAX_BYTES || entries.size >= MAX_ENTRIES) {
              index.truncated = true
              return
            }
            entries.add(encoded.toString())
          }
          const parent = path.dirname(candidate)
          if (parent === '.' || filter && !parent.toLowerCase().includes(filter)) {
            break
          }
          candidate = parent + path.sep
        }
      }
    }
  } finally {
    child.kill()
  }
}

function canIndex(root: string, home: string): boolean {
  // Home is searchable, but its parents and filesystem roots are not.
  const relative = path.relative(root, home)
  return root !== path.parse(root).root && !root.startsWith(path.win32.sep.repeat(2)) &&
    (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
}

/**
 * Share discovery across keystrokes. Home searches keep matching paths only,
 * so narrowing a complete search can reuse its results without walking again.
 */
export async function referenceIndex(directory: string, query: string): Promise<{
  paths: string[]
  searching: boolean
}> {
  const root = path.resolve(directory)
  const empty = { paths: [], searching: false }
  if (!canIndex(root, os.homedir())) {
    return empty
  }

  const filter = path.relative(root, os.homedir()) === '' ? query.split('/').join(path.sep) : ''
  const key = JSON.stringify([getActiveProfileName(), root])
  const existing = indexes.get(key)
  if (existing) {
    // A filename-only scan doesn't retain children of every matching folder.
    const canNarrow = !existing.truncated && filter.startsWith(existing.filter) &&
      filter.includes(path.sep) === existing.filter.includes(path.sep)
    if (filter === existing.filter || canNarrow) {
      return { paths: [...existing.entries], searching: !existing.expiry }
    }
    clearTimeout(existing.expiry)
    existing.controller.abort()
    indexes.delete(key)
    await existing.done
    // Another request may have started a replacement while this one waited.
    if (indexes.has(key)) {
      return empty
    }
  }
  if (scans >= MAX_SCANS) {
    return empty
  }

  if (indexes.size >= MAX_ROOTS) {
    for (const [oldest, entry] of indexes) {
      if (entry.expiry) {
        clearTimeout(entry.expiry)
        indexes.delete(oldest)
        break
      }
    }
  }

  scans++
  const index: IndexEntry = {
    filter, entries: new Set(), controller: new AbortController(), done: Promise.resolve(), truncated: false
  }
  indexes.set(key, index)
  index.done = scan(root, index).catch(() => {
    // Missing binaries and inaccessible roots leave ordinary browsing available.
    index.truncated = true
  }).finally(() => {
    scans--
    if (indexes.get(key) === index) {
      index.expiry = setTimeout(() => indexes.delete(key), INDEX_TTL_MS).unref()
    }
  })

  // Return a snapshot promptly on large homes. The picker requests more only
  // while visible and still showing the same search.
  if (filter) {
    const pause = Promise.withResolvers<void>()
    const timer = setTimeout(pause.resolve, FIRST_RESULTS_MS)
    await Promise.race([index.done, pause.promise])
    clearTimeout(timer)
  } else {
    await index.done
  }

  return { paths: [...index.entries], searching: !index.expiry }
}
