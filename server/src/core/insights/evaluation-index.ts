import path from 'node:path'

import { GITHUB_URL, LEON_HOME_PATH } from '@/constants'
import { createReleaseSource } from '@/core/ota/release-source'

import type { EvaluationRun } from './insights-contract'
import { readLocalEvaluations } from './evaluation-history'
import { isEvaluationIndex } from './evaluation-index-schema'
import { isMiniIndex } from './mini-evaluation'
import { MINI_EVAL_INDEX_URL, QUICK_EVAL_INDEX_LIMIT, QUICK_EVAL_INDEX_URL } from './evaluation-report.js'

const MISSING_INDEX_CACHE_MS = 5 * 60_000

function createIndex<T>(url: string, validateData: (value: unknown) => value is T) {
  const source = createReleaseSource(path.join(LEON_HOME_PATH, 'cache', 'evaluations'), {
    maximumResponseBytes: QUICK_EVAL_INDEX_LIMIT, validateData
  })
  let pending: Promise<T | undefined> | undefined
  let missingUntil = 0

  return async (refresh: boolean): Promise<T | undefined> => {
    if (!refresh || missingUntil > Date.now()) {
      return source.cached<T>(url)
    }
    pending ??= source<T>(url).catch((error: unknown) => {
      if ((error as { upstreamStatus?: number })?.upstreamStatus !== 404) {
        throw error
      }
      // Each suite can have local results before its first published report.
      missingUntil = Date.now() + MISSING_INDEX_CACHE_MS
      return source.cached<T>(url)
    }).finally(() => {
      pending = undefined
    })
    return pending
  }
}

const quick = createIndex(QUICK_EVAL_INDEX_URL, isEvaluationIndex)
const mini = createIndex(MINI_EVAL_INDEX_URL, isMiniIndex)

/**
 * Fetch only the selected series and merge reports from the authenticated profile.
 */
export async function readEvaluationHistory(refresh: boolean, benchmark: 'quick' | 'mini' = 'quick'): Promise<EvaluationRun[]> {
  const [published, local] = await Promise.all([
    benchmark === 'mini' ? mini(refresh).then((index) => index?.runs ?? []) :
      quick(refresh).then((index) => index?.runs.map((run) => ({
        ...run, runUrl: `${GITHUB_URL}/actions/runs/${run.runId}`
      })) ?? []),
    readLocalEvaluations()
  ])
  const ids = new Set(published.map(({ sha, recordedAt }) => `${sha}/${recordedAt}`))
  return [
    ...published,
    ...local.filter((run) => (run.benchmark ?? 'quick') === benchmark && !ids.has(`${run.sha}/${run.recordedAt}`))
  ].sort((first, second) => second.recordedAt - first.recordedAt)
}
