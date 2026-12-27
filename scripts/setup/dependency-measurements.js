import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'

import { reportSetupProgress } from './setup-progress'

const UV_DOWNLOAD = /^Downloading ([\w.-]+) \(/
const UV_DOWNLOADED = /^\s*Downloaded ([\w.-]+)\s*$/
export const UV_PIN = /^([\w.-]+)==([^\s;]+)/
const MAX_TRACKED_PACKAGES = 2_048

function label(value) {
  return createHash('sha256').update(value).digest('hex')
}

/**
 * Only paired installer signals give a package interval. The collector can
 * resolve identifiers against official manifests without receiving log text.
 */
export function dependencyMeasurements(id, manager) {
  const started = performance.now()
  const tool = label(id)
  const pending = new Map()
  const pins = new Map()
  let direct = new Set()
  let installing
  let hits = 0
  let misses = 0

  function emit(sample) {
    reportSetupProgress({ phase: 'measurement', sample: { tool, manager, ...sample } })
  }

  function interval(name, operation, start, time, failed = false) {
    const key = operation + ':' + name
    if (start) {
      if (pending.size < MAX_TRACKED_PACKAGES) {
        pending.set(key, time)
      }
      return
    }

    const from = pending.get(key)
    if (from !== undefined && time >= from) {
      pending.delete(key)
      emit({
        kind: 'package', operation, dependency: label(name), direct: direct.has(name),
        ms: Math.round(time - from), outcome: failed ? 'failed' : 'completed'
      })
    }
  }

  function observePnpm(event) {
    const { name, packageId, status, time } = event
    if (name === 'pnpm:fetching-progress' && status === 'started') {
      interval(packageId, 'fetch', true, time)
    } else if (name === 'pnpm:progress' && status === 'fetched') {
      misses++
      interval(packageId, 'fetch', false, time)
    } else if (name === 'pnpm:progress' && status === 'found_in_store') {
      hits++
    } else if (name === 'pnpm:lifecycle' && (event.script || event.exitCode !== undefined)) {
      interval(event.depPath, 'build', Boolean(event.script), time, Boolean(event.exitCode))
    }
  }

  function * observe(line) {
    if (manager === 'pnpm') {
      try {
        const event = JSON.parse(line)
        observePnpm(event)
        if (event.level === 'error' || event.level === 'warn') {
          yield [event.err?.code, event.message ?? event.err?.message].filter(Boolean).join(': ')
        } else if (event.line) {
          yield event.line
        }
        return
      } catch {
        // Preserve ordinary diagnostics from wrappers or other reporter versions.
      }
    } else {
      const start = UV_DOWNLOAD.exec(line)
      const name = (start ?? UV_DOWNLOADED.exec(line))?.[1]
      if (name && pins.has(name)) {
        interval(pins.get(name), 'fetch', Boolean(start), performance.now())
      }
    }
    yield line
  }

  return {
    observe,
    begin() {
      installing = performance.now()
      reportSetupProgress({ phase: 'installing', tool, manager })
    },
    async install(dependencies, lock) {
      if (manager === 'pnpm') {
        direct = new Set(Object.entries(dependencies ?? {}).map(([name, version]) => name + '@' + version))
      } else if (lock) {
        direct = new Set(dependencies.map((entry) => entry.toLowerCase()))
        const contents = await fs.readFile(lock, 'utf8').catch(() => '')
        for (const line of contents.split('\n')) {
          const match = UV_PIN.exec(line)
          if (match) {
            pins.set(match[1], match[0].toLowerCase())
          }
        }
      }
    },
    venv(start, outcome) {
      emit({ kind: 'venv', ms: Math.round(performance.now() - start), outcome })
    },
    finish(outcome) {
      const end = performance.now()
      emit({
        kind: 'tool', ms: Math.round(end - started), outcome, hits, misses,
        checkMs: Math.round((installing ?? end) - started)
      })
    }
  }
}
