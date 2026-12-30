import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import {
  publicQuickEvalReport, QUICK_EVAL_ARCHIVE_PATH, QUICK_EVAL_BRANCH, QUICK_EVAL_INDEX_LIMIT, QUICK_EVAL_SCHEMA, summarizeQuickEvalReport
} from '../../server/src/core/insights/evaluation-report.js'

const GIT_TIMEOUT_MS = 30_000
const PUSH_ATTEMPTS = 4
const REF = `refs/heads/${QUICK_EVAL_BRANCH}`
const git = promisify(execFile)

/**
 * Append an immutable report, retrying a conflicting push from the new archive tip.
 */
export async function archiveEvaluation({ remote, report, summary, indexPath, filename, message, validate }) {
  const content = `${JSON.stringify(report)}\n`
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'leon-quick-eval-archive-'))
  const run = async (...args) => (await git('git', args, { cwd: scratch, timeout: GIT_TIMEOUT_MS })).stdout.trim()
  const directory = path.join(scratch, path.dirname(indexPath), report.sha)
  const destination = path.join(directory, filename)
  const indexFile = path.join(scratch, indexPath)

  async function readOptional(filename) {
    return fs.readFile(filename, 'utf8').catch((error) => {
      if (error.code !== 'ENOENT') {
        throw error
      }
      return null
    })
  }

  async function readIndex() {
    const stored = await readOptional(indexFile)
    if (stored) {
      const index = JSON.parse(stored)
      assert.equal(index.schemaVersion, QUICK_EVAL_SCHEMA, 'Unknown evaluation index schema')
      assert(!validate || validate(index), 'Invalid evaluation index')
      return index
    }

    if (validate) {
      return { schemaVersion: QUICK_EVAL_SCHEMA, runs: [] }
    }

    // An archive may already contain individual reports before the first index.
    const reports = (await run('ls-files', 'quick-evals')).split('\n').filter((entry) => QUICK_EVAL_ARCHIVE_PATH.test(entry))
    const runs = await Promise.all(reports.map(async (entry) => {
      const report = JSON.parse(await fs.readFile(path.join(scratch, entry), 'utf8'))
      return summarizeQuickEvalReport(publicQuickEvalReport(report, report))
    }))
    return { schemaVersion: QUICK_EVAL_SCHEMA, runs }
  }

  try {
    // An independent Git history keeps generated reports and their revisions
    // available without bringing source files into the archive.
    await run('init', '-b', QUICK_EVAL_BRANCH)
    await run('remote', 'add', 'origin', remote)
    for (let retry = 0; retry < PUSH_ATTEMPTS; retry++) {
      if (await run('ls-remote', '--heads', 'origin', REF)) {
        await run('fetch', '--depth=1', 'origin', REF)
        await run('reset', '--hard', 'FETCH_HEAD')
      }
      const existing = await readOptional(destination)
      if (existing !== null) {
        assert.equal(existing === content, true, 'This evaluation identity already has a different report')
      }
      const index = await readIndex()
      if (existing !== null && index.runs.some(({ id }) => id === summary.id) && await readOptional(indexFile)) {
        break
      }
      if (!index.runs.some(({ id }) => id === summary.id)) {
        index.runs.push(summary)
      }
      index.runs.sort((first, second) => second.recordedAt - first.recordedAt || first.id.localeCompare(second.id))
      await fs.mkdir(directory, { recursive: true })
      await fs.writeFile(destination, content)
      const serialized = JSON.stringify(index) + '\n'
      assert(Buffer.byteLength(serialized) <= QUICK_EVAL_INDEX_LIMIT, 'Evaluation index is too large')
      await fs.writeFile(indexFile, serialized)
      await run('add', '--', path.relative(scratch, destination), indexPath)
      const identity = validate ? [] : [
        '-c', 'user.name=github-actions[bot]', '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com'
      ]
      await run(...identity, 'commit', '-m', message)
      try {
        await run('push', 'origin', `HEAD:${REF}`)
        break
      } catch (error) {
        if (retry + 1 === PUSH_ATTEMPTS) {
          throw error
        }
        // Retry from the new remote tip if another job added a report first.
      }
    }
  } finally {
    await fs.rm(scratch, { recursive: true, force: true })
  }
}
