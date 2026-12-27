import { createHash, randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

import {
  isPreparationSample, MAX_PACKAGE_SAMPLES, MAX_PREPARATION_SAMPLES,
  type PreparationReport, type PreparationSample
} from './preparation-contract'
import { EVENT_ENDPOINT, sendReport, SERVER_OS } from './reporting'

export interface PreparationReporter {
  record(item: unknown): void
  binary(name: string, phase: string): void
  installing(tool: string, manager: string): void
  task(id: string, complete: boolean): void
  finish(outcome: string): void
}

const RETRY_DELAY_MS = 5_000

async function deliver(report: PreparationReport): Promise<void> {
  if (!await sendReport(EVENT_ENDPOINT, report).catch(() => false)) {
    // A retry uses the same event ID and must not keep Desktop alive.
    await delay(RETRY_DELAY_MS, undefined, { ref: false })
    await sendReport(EVENT_ENDPOINT, report)
  }
}

/**
 * Keep preparation separate from installation identity. Publish one bounded
 * summary per consenting attempt, retaining failures and the slowest packages.
 */
export function createPreparationReporter(version: string): PreparationReporter {
  const steps: PreparationSample[] = []
  const packages: PreparationSample[] = []
  const binaries = new Map<string, number>()
  const active = new Map<string, { tool: string, manager: string, start: number }>()
  let task: { id: string, start: number } | undefined

  function record(item: unknown): void {
    if (!isPreparationSample(item)) {
      return
    }
    if (item.kind === 'tool') {
      active.delete(item.tool)
    }
    if (item.kind === 'package') {
      packages.push(item)
      packages.sort((a, b) => Number(b.outcome === 'failed') - Number(a.outcome === 'failed') || b.ms - a.ms)
      packages.length = Math.min(packages.length, MAX_PACKAGE_SAMPLES)
    } else if (steps.length < MAX_PREPARATION_SAMPLES - MAX_PACKAGE_SAMPLES) {
      steps.push(item)
    }
  }

  function finishTask(outcome: string): void {
    if (task) {
      record({ kind: 'task', task: task.id, ms: Math.round(performance.now() - task.start), outcome })
      task = undefined
    }
  }

  function binary(name: string, phase: string): void {
    const start = binaries.get(name)
    if (phase === 'running') {
      if (start === undefined) {
        binaries.set(name, performance.now())
      }
      return
    }
    record({
      kind: 'binary', binary: createHash('sha256').update(name).digest('hex'),
      ms: start === undefined ? 0 : Math.round(performance.now() - start),
      outcome: start === undefined ? 'current' : phase === 'complete' ? 'completed' : phase
    })
    binaries.delete(name)
  }

  return {
    record, binary,
    installing(tool: string, manager: string): void {
      if (active.size < MAX_PREPARATION_SAMPLES && typeof tool === 'string' && typeof manager === 'string') {
        active.set(tool, { tool, manager, start: performance.now() })
      }
    },
    task(id: string, complete: boolean): void {
      if (complete) {
        finishTask('completed')
      } else if (task?.id !== id) {
        task = { id, start: performance.now() }
      }
    },
    finish(outcome: string): void {
      finishTask(outcome)
      if (outcome !== 'completed') {
        for (const { tool, manager, start } of active.values()) {
          record({
            kind: 'tool', tool, manager, outcome,
            hits: 0, misses: 0, checkMs: 0, ms: Math.round(performance.now() - start)
          })
        }
      }
      for (const name of binaries.keys()) {
        binary(name, outcome)
      }
      const samples = [...steps, ...packages]
      if (!samples.length) {
        return
      }

      const report: PreparationReport = {
        kind: 'preparation', id: randomBytes(32).toString('hex'), at: Date.now(), version, os: SERVER_OS,
        arch: process.arch === 'x64' || process.arch === 'arm64' ? process.arch : 'other', samples
      }
      void deliver(report).catch(() => undefined)
    }
  }
}
