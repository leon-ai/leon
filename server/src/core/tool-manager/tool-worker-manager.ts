import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import treeKill from 'tree-kill'
import { ToolTimeout } from '@@/bridges/runtime/nodejs/tool-timeout'

import {
  CODEBASE_PATH,
  COMPILED_NODEJS_TOOL_RUNTIME_PATH,
  NODE_RUNTIME_BIN_PATH,
  OXC_NODE_REGISTER,
  NODEJS_BRIDGE_ROOT_PATH,
  NODEJS_BRIDGE_TOOL_RUNTIME_SRC_PATH
} from '@/constants'
import { RuntimeHelper } from '@/helpers/runtime-helper'
import { runWithProfileContext } from '@/core/profile-runtime/profile-context'
import { getProfilePaths } from '@/core/profile-runtime/profile-paths'
import { runWithConversationSession } from '@/core/session-manager/session-context'
import {
  COMPILED_TOOLS_PATH, NODEJS_TOOL_COMPILED_ENTRY, NODEJS_TOOL_SOURCE_ENTRY, resolveToolDirectory
} from '@/leon-roots'
import { ToolConcurrency } from '@/types'
import {
  ToolRuntimeLifetime,
  ToolRuntimePhase,
  type ToolExecutionContext,
  type ToolRuntimeProgress,
  type ToolRuntimeResult,
  type ToolWorkerResponse
} from '@@/bridges/runtime/contracts/tool-runtime-types'

const SHUTDOWN_TIMEOUT_MS = 10_000
const WORKER_IDLE_TIMEOUT_MS = 60_000
const DIAGNOSTIC_LIMIT = 16_000

type WorkerIdentity = Pick<ToolExecutionContext, 'profileName' | 'toolkitId' | 'toolId'> &
  Partial<Pick<ToolExecutionContext, 'conversationSessionId'>>

interface Worker {
  process: ChildProcess
  closed: Promise<void>
  result?: (message: Extract<ToolWorkerResponse, { type: 'result' }>) => void
  fail?: (message: string) => void
  log?: (line: string) => void
  diagnostics: string
  approvePreparation?: (request: Extract<ToolWorkerResponse, { type: 'prepared' }>) => void
  lifetime?: ToolRuntimeLifetime
  idleTimer?: NodeJS.Timeout
  idleRetirement?: Promise<void>
  retainedResources: Set<string | AbortSignal>
  progress: Map<string, {
    receive: (progress: ToolRuntimeProgress) => void
    streams: Set<string>
    returned: boolean
  }>
}

/**
 * Owns generic tool processes; native state and cleanup remain inside each tool.
 */
export class ToolWorkerManager {
  private readonly workers = new Map<string, Worker>()
  private readonly tails = new Map<string, Promise<void>>()
  private closing = false

  /**
   * Serialize shared sessions across profiles; ordinary calls use isolated workers.
   */
  public async execute(
    context: ToolExecutionContext,
    args: unknown[],
    log: (line: string) => void,
    options: { concurrency?: ToolConcurrency } = {}
  ): Promise<ToolRuntimeResult> {
    if (this.closing || context.signal?.aborted) {
      return this.failure('Tool execution canceled before dispatch.')
    }

    if (options.concurrency !== ToolConcurrency.Serial) {
      return this.dispatch(context, args, log, true)
    }

    const toolKey = JSON.stringify([context.toolkitId, context.toolId])
    const previous = this.tails.get(toolKey) ?? Promise.resolve()
    const execution = previous.then(() => {
      if (this.closing || context.signal?.aborted) {
        return this.failure('Tool execution canceled before dispatch.')
      }

      return this.dispatch(context, args, log)
    })
    const tail = execution.then(() => undefined, () => undefined)
    this.tails.set(toolKey, tail)
    try {
      return await execution
    } finally {
      if (this.tails.get(toolKey) === tail) {
        this.tails.delete(toolKey)
      }
    }
  }

  /**
   * Keeps an execution runtime alive while tool calls or retained resources own workers.
   */
  public isIdle(): boolean {
    return this.workers.size === 0 && this.tails.size === 0
  }

  /**
   * Drain active calls and release workers on both the server and Satellite.
   */
  public async dispose(): Promise<void> {
    this.closing = true
    await Promise.all([...this.workers.values()].map((worker) => worker.idleRetirement ?? this.stop(worker)))
    await Promise.all(this.tails.values())
    this.workers.clear()
  }

  /**
   * Start only the IPC bridge for a shared tool. The worker imports and
   * prepares the tool on the first authorized execution, never on standby.
   */
  public prewarm(context: WorkerIdentity, lifetime?: AbortSignal): void {
    if (this.closing || lifetime?.aborted) {
      return
    }
    const key = this.workerKey(context)
    try {
      const worker = this.workers.get(key) ?? this.create(context, key)
      worker.lifetime ??= ToolRuntimeLifetime.Idle
      if (lifetime && !worker.idleRetirement && !worker.retainedResources.has(lifetime)) {
        // A conversation can pause for longer than the worker idle timeout.
        // Keep its approved connection without simulating tool activity.
        clearTimeout(worker.idleTimer)
        delete worker.idleTimer
        worker.retainedResources.add(lifetime)
        const release = (): void => {
          worker.retainedResources.delete(lifetime)
          this.scheduleIdleRetirement(worker)
        }
        lifetime.addEventListener('abort', release, { once: true })
        void worker.closed.then(() => lifetime.removeEventListener('abort', release))
      }
      this.scheduleIdleRetirement(worker)
    } catch {
      // An optional warmup must not prevent the normal dispatch from trying.
    }
  }

  private workerKey(context: WorkerIdentity, isolated = false): string {
    return JSON.stringify([
      context.profileName,
      context.toolkitId,
      context.toolId,
      process.cwd(),
      ...(isolated ? [randomUUID()] : [])
    ])
  }

  private create(context: WorkerIdentity, key: string): Worker {
    const compiled = this.hasCompiledTool(context)
    // Source tools load through the same child process so even large IPC results
    // reach the host before the worker shuts down.
    const workerArgs = compiled ? [COMPILED_NODEJS_TOOL_RUNTIME_PATH]
      : ['--import', import.meta.resolve(OXC_NODE_REGISTER), NODEJS_BRIDGE_TOOL_RUNTIME_SRC_PATH]
    const child = spawn(NODE_RUNTIME_BIN_PATH, [
      ...workerArgs,
      '--runtime', 'tool',
      '--toolkit', context.toolkitId,
      '--tool', context.toolId
    ], {
      cwd: NODEJS_BRIDGE_ROOT_PATH,
      env: {
        ...RuntimeHelper.getManagedNodeEnvironment(),
        OXC_TSCONFIG_PATH: path.join(NODEJS_BRIDGE_ROOT_PATH, 'tsconfig.json'),
        LEON_CODEBASE_PATH: CODEBASE_PATH,
        // Tool assets belong to the codebase; relative task files belong to
        // the caller's workspace, including across fresh conversations.
        LEON_WORKSPACE_PATH: process.cwd(),
        LEON_PROFILE: context.profileName,
        LEON_SESSION_ID: context.conversationSessionId || ''
      },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc']
    })
    const worker: Worker = {
      process: child,
      diagnostics: '',
      progress: new Map(),
      retainedResources: new Set(),
      closed: new Promise((resolve) => child.once('close', () => resolve()))
    }
    let pendingLine = ''
    child.stderr?.on('data', (data: Buffer) => {
      worker.diagnostics = (worker.diagnostics + data.toString()).slice(-DIAGNOSTIC_LIMIT)
      pendingLine += data.toString()
      const lines = pendingLine.split('\n')
      pendingLine = lines.pop() || ''
      for (const line of lines) {
        worker.log?.(line)
      }
    })
    child.stdout?.on('data', (data: Buffer) => {
      worker.diagnostics = (worker.diagnostics + data.toString()).slice(-DIAGNOSTIC_LIMIT)
    })
    child.on('message', (message: ToolWorkerResponse) => {
      if (message.type === 'result') {
        worker.result?.(message)
      } else if (message.type === 'prepared') {
        worker.approvePreparation?.(message)
      } else if (message.type === 'retention') {
        if (message.retained) {
          worker.retainedResources.add(message.id)
          clearTimeout(worker.idleTimer)
          delete worker.idleTimer
        } else if (worker.retainedResources.delete(message.id)) {
          this.scheduleIdleRetirement(worker)
        }
      } else if (message.type === 'progress') {
        const subscription = worker.progress.get(message.requestId)
        if (!subscription) {
          return
        }

        if (message.progress.stream) {
          const { id, state } = message.progress.stream
          if (state === 'running') {
            subscription.streams.add(id)
          } else {
            subscription.streams.delete(id)
          }
        }

        subscription.receive(message.progress)
        if (subscription.returned && subscription.streams.size === 0) {
          worker.progress.delete(message.requestId)
          this.scheduleIdleRetirement(worker)
        }
      }
    })
    child.on('error', (error) => worker.fail?.(error.message))
    child.on('close', () => {
      clearTimeout(worker.idleTimer)
      for (const subscription of worker.progress.values()) {
        for (const id of subscription.streams) {
          subscription.receive({
            source: 'log',
            message: 'The tool worker stopped before the retained command completed.',
            stream: { id, state: 'failed' }
          })
        }
      }
      worker.progress.clear()
      if (this.workers.get(key) === worker) {
        this.workers.delete(key)
      }
      if (pendingLine) {
        worker.log?.(pendingLine)
      }
      worker.fail?.('Tool worker exited before returning its result. Input may have been delivered; inspect before retrying.')
    })
    this.workers.set(key, worker)
    return worker
  }

  private hasCompiledTool(context: WorkerIdentity): boolean {
    // A server running from source should pick up local edits immediately. Profile-installed tools
    // keep precedence over shipped JavaScript with the same toolkit and tool IDs.
    if (!import.meta.url.endsWith('.js') || !existsSync(COMPILED_NODEJS_TOOL_RUNTIME_PATH)) {
      return false
    }

    const { toolkitId, toolId, profileName } = context
    const profileTool = resolveToolDirectory(getProfilePaths(profileName).tools, toolkitId, toolId)
    const compiledTool = resolveToolDirectory(COMPILED_TOOLS_PATH, toolkitId, toolId)

    return !existsSync(path.join(profileTool, NODEJS_TOOL_SOURCE_ENTRY)) &&
      existsSync(path.join(compiledTool, NODEJS_TOOL_COMPILED_ENTRY))
  }

  private async dispatch(
    context: ToolExecutionContext,
    args: unknown[],
    log: (line: string) => void,
    isolated = false
  ): Promise<ToolRuntimeResult> {
    const key = this.workerKey(context, isolated)
    let current = this.workers.get(key)
    if (current?.idleRetirement) {
      await current.idleRetirement
      if (this.closing || context.signal?.aborted) {
        return this.failure('Tool execution canceled before dispatch.')
      }

      current = undefined
    }

    const timeout = context.timeout ? new ToolTimeout(context.timeout) : undefined
    const worker = current ?? this.create(context, key)
    clearTimeout(worker.idleTimer)
    delete worker.idleTimer
    const requestId = randomUUID()
    let preparing = false
    let forceStopTimer: NodeJS.Timeout | undefined
    // A persistent worker may serve another conversation while earlier work
    // still emits output. Correlate progress with the original call and owner.
    const subscription = {
      streams: new Set<string>(),
      returned: false,
      receive: (progress: ToolRuntimeProgress): void => {
        if (progress.phase) {
          preparing = progress.phase === ToolRuntimePhase.Preparation
          if (preparing && !timeout?.signal.aborted) {
            clearTimeout(forceStopTimer)
            forceStopTimer = undefined
          } else if (!preparing && context.signal?.aborted && !forceStopTimer) {
            forceStopTimer = setTimeout(() => void this.stop(worker, 0), SHUTDOWN_TIMEOUT_MS)
          }
        }
        if (!subscription.returned && progress.activity) {
          timeout?.touch()
        }

        runWithProfileContext({ profileName: context.profileName }, () =>
          runWithConversationSession({ sessionId: context.conversationSessionId || '' }, () =>
            context.onProgress?.(progress)
          )
        )
      }
    }
    worker.progress.set(requestId, subscription)
    worker.log = log
    worker.diagnostics = ''
    const abort = (): void => {
      if (!context.preparationSignal) {
        void this.stop(worker)
        return
      }
      if (context.preparationSignal.aborted) {
        return
      }

      worker.process.send({ type: 'cancel', requestId,
        reason: 'New owner instructions require reassessment.', name: 'AbortError' }, () => {})
      if (!preparing) {
        forceStopTimer = setTimeout(() => void this.stop(worker, 0), SHUTDOWN_TIMEOUT_MS)
      }
    }
    const cancelPreparation = (): void => {
      void this.stop(worker)
    }
    context.signal?.addEventListener('abort', abort, { once: true })
    context.preparationSignal?.addEventListener('abort', cancelPreparation, { once: true })
    const cancelTimedOutCall = (): void => {
      if (worker.process.connected) {
        worker.process.send({
          type: 'cancel', requestId, reason: timeout!.signal.reason.message
        }, () => {})
      }

      // Give the tool time to return partial evidence and release only this
      // call's resources before retiring an unresponsive worker and its children.
      forceStopTimer = setTimeout(() => {
        void this.stop(worker, 0)
      }, SHUTDOWN_TIMEOUT_MS)
    }
    timeout?.signal.addEventListener('abort', cancelTimedOutCall, { once: true })
    let retire = false
    const result = await new Promise<ToolRuntimeResult>((resolve) => {
      const finish = (value: ToolRuntimeResult): void => {
        delete worker.result
        delete worker.fail
        delete worker.approvePreparation
        resolve(value)
      }
      worker.fail = (message): void => {
        retire = true
        finish(this.failure(message, worker.diagnostics))
      }
      worker.result = (message): void => {
        worker.lifetime = message.lifetime
        retire = isolated || (
          message.lifetime !== ToolRuntimeLifetime.Persistent &&
          message.lifetime !== ToolRuntimeLifetime.Idle
        )
        finish(message.result)
      }
      worker.approvePreparation = (request): void => {
        if (request.requestId !== requestId) {
          return
        }
        // The acknowledgement closes the IPC race between finishing a download
        // and starting an action after newer owner instructions have arrived.
        worker.process.send({ type: 'preparation-result', requestId,
          preparationId: request.preparationId,
          ...(context.signal?.aborted || timeout?.signal.aborted
            ? { error: 'Tool assets are prepared; reassess the latest owner instructions before executing the action.' }
            : {})
        }, () => {})
      }
      // Progress callbacks are local; only serializable call context crosses IPC.
      const callContext = { ...context }
      delete callContext.onProgress
      delete callContext.signal
      delete callContext.preparationSignal
      delete callContext.onPreparationComplete
      delete callContext.retainWorker
      worker.process.send({ type: 'execute', requestId, context: callContext, args }, (error) => {
        if (error) {
          worker.fail?.(error.message)
        }
      })
    })
    clearTimeout(forceStopTimer)
    timeout?.signal.removeEventListener('abort', cancelTimedOutCall)
    timeout?.dispose()
    context.signal?.removeEventListener('abort', abort)
    context.preparationSignal?.removeEventListener('abort', cancelPreparation)
    subscription.returned = true
    if (subscription.streams.size === 0) {
      worker.progress.delete(requestId)
    }
    if (retire || context.signal?.aborted) {
      this.workers.delete(key)
      await this.stop(worker)
    } else {
      this.scheduleIdleRetirement(worker)
    }
    delete worker.log
    if (context.signal?.aborted) {
      return { ...result, success: false, message: 'Tool execution canceled. Inspect any delivered input before retrying.' }
    }
    if (timeout?.signal.aborted) {
      return {
        ...result,
        success: false,
        message: `${timeout.signal.reason.message} Inspect any delivered input and retained results before retrying.`
      }
    }

    return result
  }

  private scheduleIdleRetirement(worker: Worker): void {
    // Progress subscriptions cover active calls and ongoing output. Silent live
    // resources hold the worker independently until their owners release them.
    if (this.closing || !worker.lifetime || worker.lifetime === ToolRuntimeLifetime.Call ||
        worker.progress.size > 0 || worker.retainedResources.size > 0 ||
        worker.idleTimer || worker.idleRetirement) {
      return
    }

    worker.idleTimer = setTimeout(() => {
      worker.idleRetirement = this.stop(worker)
    }, WORKER_IDLE_TIMEOUT_MS).unref()
  }

  private async stop(worker: Worker, graceMs = SHUTDOWN_TIMEOUT_MS): Promise<void> {
    clearTimeout(worker.idleTimer)
    const timer = setTimeout(() => {
      // A non-cooperative call can retain command children. Killing only the
      // worker would orphan them and leave their output pipes open.
      if (worker.process.pid) {
        treeKill(worker.process.pid, 'SIGKILL', (error) => {
          if (error) {
            worker.process.kill('SIGKILL')
          }
        })
      }
    }, graceMs)
    try {
      if (worker.process.connected) {
        worker.process.send({ type: 'shutdown' }, () => {})
      }
      await worker.closed
    } finally {
      clearTimeout(timer)
    }
  }

  private failure(message: string, diagnostics = ''): ToolRuntimeResult {
    return { success: false, message, output: { runtime_stderr: diagnostics } }
  }
}
