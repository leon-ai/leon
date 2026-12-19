import { createInterface } from 'node:readline'
import type { Readable } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'

import axios from 'axios'

import { createTurnProgress, TurnPhase } from '@/core/turn-lifecycle/observability/timing'

const MODEL_EVENTS_PATH = '/models/sse'
const SSE_DATA_PREFIX = 'data:'
const PROMPT_PROGRESS_DELAY_MS = 1_000

/**
 * Reads llama-server's startup stream until the readiness check settles.
 * The listener may take a moment to bind after the child process has spawned.
 */
export async function watchLlamaCPPModelLoad(
  baseURL: string,
  authorization: string,
  signal: AbortSignal,
  retryIntervalMs: number,
  report: (percentage: number) => void
): Promise<void> {
  const url = new URL(MODEL_EVENTS_PATH, baseURL).toString()

  try {
    while (!signal.aborted) {
      let stream: Readable
      try {
        const response = await axios.get<Readable>(url, {
          signal, responseType: 'stream', headers: { Authorization: authorization }
        })
        stream = response.data
        if (!String(response.headers['content-type']).includes('text/event-stream')) {
          stream.destroy()
          return
        }
      } catch (error) {
        if (!axios.isAxiosError(error) || error.code !== 'ECONNREFUSED') {
          if (axios.isAxiosError<Readable>(error)) {
            error.response?.data?.destroy()
          }
          return
        }
        await sleep(retryIntervalMs, undefined, { signal })
        continue
      }

      let previousPercentage = -1
      // The native endpoint writes each snapshot as a single JSON data line.
      const lines = createInterface({ input: stream, crlfDelay: Infinity })
      for await (const line of lines) {
        if (!line.startsWith(SSE_DATA_PREFIX) || signal.aborted) {
          continue
        }
        let event: {
          event?: string
          data?: { status?: string, progress?: { stages?: string[], current?: string, value?: number } }
        }
        try {
          event = JSON.parse(line.slice(SSE_DATA_PREFIX.length))
        } catch {
          continue
        }
        const progress = event?.data?.progress
        if (event?.event !== 'status_change' || event.data?.status !== 'loading' ||
          !Array.isArray(progress?.stages) || typeof progress.current !== 'string' ||
          typeof progress.value !== 'number' || !Number.isFinite(progress.value) ||
          progress.value < 0 || progress.value > 1) {
          continue
        }
        const stage = progress.stages.indexOf(progress.current)
        if (stage < 0) {
          continue
        }

        // Keep readiness separate from tensor loading, including context warmup.
        const percentage = Math.min(99, Math.floor(100 * (stage + progress.value) / progress.stages.length))
        if (percentage > previousPercentage) {
          previousPercentage = percentage
          report(percentage)
        }
      }
      return
    }
  } catch {
    // Observation is optional. Process readiness owns startup success and errors.
  }
}

/**
 * Reports advancing native prefill and shows it once it lasts long enough to
 * be noticeable. A live activity subscriber is optional.
 */
export function createLlamaCPPPromptProgress(onAdvance?: () => void): {
  observe: (chunk: Record<string, unknown>) => void
  finish: (outcome: 'completed' | 'failed' | 'canceled') => void
} | undefined {
  const activity = createTurnProgress(TurnPhase.PromptProcessing)
  if (!activity && !onAdvance) {
    return undefined
  }

  let startedAt: number | undefined
  let percentage = 0
  let uncachedTokensProcessed = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let finished = false
  const finish = (outcome: 'completed' | 'failed' | 'canceled'): void => {
    finished = true
    clearTimeout(timer)
    activity?.finish(outcome)
  }

  return {
    observe(chunk): void {
      const progress = chunk['prompt_progress'] as {
        total?: number
        cache?: number
        processed?: number
        time_ms?: number
      } | undefined
      const { total, cache, processed, time_ms: timeMs } = progress ?? {}
      if (finished || typeof total !== 'number' || !Number.isSafeInteger(total) ||
        typeof cache !== 'number' || !Number.isSafeInteger(cache) || cache < 0 ||
        typeof processed !== 'number' || !Number.isSafeInteger(processed) ||
        processed < cache || processed > total || total <= cache ||
        typeof timeMs !== 'number' || !Number.isFinite(timeMs) || timeMs < 0) {
        return
      }
      const uncached = processed - cache
      if (uncached > uncachedTokensProcessed) {
        uncachedTokensProcessed = uncached
        onAdvance?.()
      }
      if (processed === total) {
        finish('completed')
        return
      }
      if (!activity) {
        return
      }

      startedAt ??= Date.now() - timeMs
      const elapsed = Math.max(Date.now() - startedAt, timeMs)
      percentage = Math.max(percentage, Math.floor(100 * uncached / (total - cache)))
      if (elapsed >= PROMPT_PROGRESS_DELAY_MS) {
        activity.update(percentage, startedAt)
      } else if (!timer) {
        // A long first batch may not yield another sample before the card is due.
        timer = setTimeout(() => activity.update(percentage, startedAt), PROMPT_PROGRESS_DELAY_MS - elapsed)
      }
    },
    finish
  }
}
