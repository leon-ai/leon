import { LogHelper } from '@/helpers/log-helper'
import { randomUUID } from 'node:crypto'
import { getTurnTimingContext, recordMaintenanceEvent, runWithTurnTiming, TurnStage, type MaintenanceTaskResult } from '@/core/turn-lifecycle/observability/timing'
import { bindConversationSession, getActiveConversationSessionId } from '@/core/session-manager/session-context'
import { getActiveProfileName, runWithProfileContext } from '@/core/profile-runtime/profile-context'
import { classifyTurnFailure } from '@/core/turn-lifecycle/observability/failure'

export const OWNER_PROFILE_SYNC_TASK = 'owner profile sync'

export type PostTurnMaintenanceTask = () => Promise<void | MaintenanceTaskResult> | void | MaintenanceTaskResult
export type PostTurnMaintenanceTaskPreparer = () =>
  | Promise<PostTurnMaintenanceTask | null>
  | PostTurnMaintenanceTask
  | null

function waitForDisplayPathToUnwind(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve)
  })
}

/**
 * Keeps updates to each profile store ordered and drains all scheduled work
 * during shutdown, including independent turn-start tasks.
 */
export default class PostTurnMaintenanceQueue {
  private queue: Promise<void> = Promise.resolve()
  private learning: Promise<void> = Promise.resolve()
  private ownerUpdates: Promise<void> = Promise.resolve()
  private pendingCount = 0
  private readonly concurrent = new Set<Promise<void>>()
  private readonly batches = new Map<string, unknown[]>()

  /**
   * Joins only work that has not started, bounded by conversation and profile.
   * Single turns start normally; no debounce delays the first task.
   */
  public enqueueBatch<T>(
    label: string,
    item: T,
    maxItems: number,
    execute: (items: T[]) => ReturnType<PostTurnMaintenanceTask>
  ): void {
    const key = JSON.stringify([
      getActiveProfileName(), getActiveConversationSessionId(), label
    ])
    const pending = this.batches.get(key)
    if (pending && pending.length < maxItems) {
      pending.push(item)
      return
    }

    const items = [item]
    this.batches.set(key, items)
    this.enqueue(label, () => {
      // Full batches can have a successor already waiting under the same key.
      if (this.batches.get(key) === items) {
        this.batches.delete(key)
      }
      return execute(items)
    })
  }

  /**
   * Serialize verified edits across this profile's sessions while returning the result
   * to the agent that requested the edit.
   */
  public runOwnerProfileUpdate<T>(update: () => Promise<T>): Promise<T> {
    const result = this.ownerUpdates.then(update)
    this.ownerUpdates = result.then(() => undefined, () => undefined)

    return result
  }

  public enqueue(label: string, task: PostTurnMaintenanceTask): void {
    this.enqueueIfNeeded(label, () => task)
  }

  /**
   * Serializes a lightweight eligibility check and only announces maintenance
   * when that check returns work to execute.
   */
  public enqueueIfNeeded(
    label: string,
    prepareTask: PostTurnMaintenanceTaskPreparer
  ): void {
    this.queue = this.schedule(this.queue, label, prepareTask)
  }

  /**
   * Updating a learned method depends on earlier procedure revisions,
   * but should not delay saving owner facts for the next turn.
   */
  public enqueueExperience(task: PostTurnMaintenanceTask): void {
    this.learning = this.schedule(this.learning, 'experience learning', () => task)
  }

  private schedule(
    previous: Promise<void>,
    label: string,
    prepareTask: PostTurnMaintenanceTaskPreparer
  ): Promise<void> {
    const execute = this.createTask(label, prepareTask, TurnStage.PostTurn)

    this.pendingCount += 1
    return previous.then(execute).finally(() => {
      this.pendingCount = Math.max(0, this.pendingCount - 1)
    })
  }

  /**
   * Starts independent work without waiting behind post-turn maintenance or
   * sharing the foreground turn's timing and inference collections.
   */
  public startConcurrent(label: string, task: PostTurnMaintenanceTask, stage: TurnStage): void {
    const pending = this.createTask(label, () => task, stage)()
    this.concurrent.add(pending)
    void pending.finally(() => this.concurrent.delete(pending))
  }

  private createTask(label: string, prepareTask: PostTurnMaintenanceTaskPreparer, stage: TurnStage): () => Promise<void> {
    const profile = getActiveProfileName()
    const sessionId = getActiveConversationSessionId()
    const taskId = randomUUID()
    const context = {
      turnId: getTurnTimingContext()?.turnId ?? taskId,
      stage,
      taskId,
      task: label
    }
    const record = (outcome: Parameters<typeof recordMaintenanceEvent>[3], details?: MaintenanceTaskResult): Promise<void> =>
      recordMaintenanceEvent(context, profile, sessionId, outcome, details)
    const heading = stage === TurnStage.PostTurn ? 'Post-Turn Maintenance' : 'Turn-Start Maintenance'
    const execute = bindConversationSession(() => runWithProfileContext({ profileName: profile }, () =>
      runWithTurnTiming(context.turnId, sessionId, async () => {
        await record('running')
        const task = await prepareTask()
        if (!task) {
          await record('skipped')
          return
        }

        const startedAt = Date.now()
        LogHelper.title(heading)
        LogHelper.debug(`Running "${label}" | pending=${this.pendingCount}`)
        const result = await task()
        const outcome = result?.outcome ?? 'completed'
        LogHelper.title(heading)
        const summary = `${outcome} "${label}" in ${Date.now() - startedAt}ms` +
          `${result?.reason ? ` | reason=${result.reason}` : ''}` +
          `${result?.issueCount === undefined ? '' : ` | issues=${result.issueCount}`}`
        if (outcome === 'failed' || outcome === 'rejected') {
          LogHelper.warning(summary)
        } else {
          LogHelper.debug(summary)
        }
        await record(outcome, result ?? undefined)
      }, context)
    ))

    void record('queued')
    return async (): Promise<void> => {
      try {
        await waitForDisplayPathToUnwind()
        await execute()
      } catch (error) {
        await recordMaintenanceEvent(context, profile, sessionId, 'failed', undefined, classifyTurnFailure(error))
        LogHelper.title(heading)
        LogHelper.warning(`Failed "${label}": ${String(error)}`)
      }
    }
  }

  /**
   * Waits for already scheduled work, including maintenance added by that work.
   */
  public async whenIdle(): Promise<void> {
    let pending: Promise<void>
    let ownerUpdates: Promise<void>
    let learning: Promise<void>

    do {
      pending = this.queue
      ownerUpdates = this.ownerUpdates
      learning = this.learning
      await Promise.all([pending, ownerUpdates, learning, ...this.concurrent])
    } while (
      pending !== this.queue || ownerUpdates !== this.ownerUpdates ||
      learning !== this.learning || this.concurrent.size > 0
    )
  }
}
