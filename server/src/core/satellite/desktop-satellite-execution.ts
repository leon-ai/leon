import { fork, type ChildProcess } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { buildSatelliteToolError } from '@/core/satellite/satellite-tool-error'
import type {
  SatelliteToolkitDefinition,
  SatelliteToolCancellation,
  SatelliteToolInvocation,
  SatelliteToolProgressPayload,
  SatelliteToolResultPayload
} from '@/core/satellite/types'

const WORKER_ENTRY = fileURLToPath(new URL(
  `../../satellite-execution-worker${path.extname(import.meta.url)}`, import.meta.url
))

export interface SatelliteExecution {
  invoke: (invocation: SatelliteToolInvocation) => Promise<void>
  cancel: (cancellation: SatelliteToolCancellation) => void
  abort: () => void
  close: () => Promise<void>
}

interface Worker {
  child: ChildProcess
  closed: Promise<void>
  send: (command: DesktopExecutionCommand) => void
}

export type DesktopExecutionCommand =
  | { type: 'initialize', localProfile: string, manifest: SatelliteToolkitDefinition[] }
  | { type: 'invoke', invocation: SatelliteToolInvocation }
  | { type: 'cancel', cancellation: SatelliteToolCancellation }

export type DesktopExecutionEvent =
  | { type: 'progress', payload: SatelliteToolProgressPayload }
  | { type: 'result', payload: SatelliteToolResultPayload }
  | { type: 'idle' }

/**
 * Keeps the paired socket reachable while the process that executes tools is idle.
 */
export function createDesktopSatelliteExecution({ localProfile, manifest, onProgress, onResult }: {
  localProfile: string
  manifest: SatelliteToolkitDefinition[]
  onProgress: (payload: SatelliteToolProgressPayload) => void
  onResult: (payload: SatelliteToolResultPayload) => void
}): SatelliteExecution {
  const pending = new Map<string, SatelliteToolInvocation>()
  let worker: Worker | undefined
  let retiring: Promise<void> | undefined
  let closing = false

  function fail(invocation: SatelliteToolInvocation, error: Error): void {
    if (pending.delete(invocation.invocationId)) {
      onResult({ invocationId: invocation.invocationId, result: buildSatelliteToolError(invocation, error) })
    }
  }

  function retire(): void {
    if (!worker) {
      return
    }

    const { child, closed } = worker
    worker = undefined
    retiring = closed.finally(() => {
      retiring = undefined
    })
    if (child.connected) {
      child.disconnect()
    }
  }

  function start(): Worker {
    const child = fork(WORKER_ENTRY, [], { serialization: 'advanced' })
    const send = (command: DesktopExecutionCommand): void => {
      child.send(command, (error) => {
        if (error && child.connected) {
          child.disconnect()
        }
      })
    }
    const finished = Promise.withResolvers<void>()
    const finish = (): void => {
      if (worker?.child === child) {
        worker = undefined
        for (const invocation of pending.values()) {
          fail(invocation, new Error('My device worker stopped before replying. An action may have already run.'))
        }
      }
      finished.resolve()
    }
    child.once('exit', finish)
    child.once('error', () => {
      if (!child.pid) {
        finish()
      } else if (child.connected) {
        child.disconnect()
      }
    })
    child.on('message', (event: DesktopExecutionEvent) => {
      if (worker?.child !== child) {
        return
      }

      switch (event.type) {
        case 'progress':
          onProgress(event.payload)
          break
        case 'result':
          if (pending.delete(event.payload.invocationId)) {
            onResult(event.payload)
          }
          break
        case 'idle':
          // A call can be on its way to this worker while its idle notice is in flight.
          if (pending.size === 0) {
            retire()
          }
          break
      }
    })
    send({ type: 'initialize', localProfile, manifest })

    return { child, closed: finished.promise, send }
  }

  function abort(): void {
    pending.clear()
    retire()
  }

  return {
    async invoke(invocation: SatelliteToolInvocation): Promise<void> {
      const { invocationId } = invocation
      if (closing || pending.has(invocationId)) {
        return
      }
      pending.set(invocationId, invocation)

      while (retiring) {
        await retiring
      }
      if (pending.get(invocationId) !== invocation) {
        return
      }

      try {
        worker ??= start()
        worker.send({ type: 'invoke', invocation })
      } catch (error) {
        fail(invocation, error instanceof Error ? error : new Error(String(error)))
      }
    },
    cancel(cancellation: SatelliteToolCancellation): void {
      pending.delete(cancellation.invocationId)
      worker?.send({ type: 'cancel', cancellation })
    },
    abort,
    async close(): Promise<void> {
      closing = true
      abort()
      await retiring
    }
  }
}
