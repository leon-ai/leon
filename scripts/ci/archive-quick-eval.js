import assert from 'node:assert/strict'
import fs from 'node:fs/promises'

import { publicQuickEvalReport, QUICK_EVAL_INDEX, summarizeQuickEvalReport } from '../../server/src/core/insights/evaluation-report.js'
import { archiveEvaluation } from './evaluation-archive.js'

const [filename, remote] = process.argv.slice(2)
const input = JSON.parse(await fs.readFile(filename, 'utf8'))
const source = process.env.GITHUB_REF_TYPE === 'tag' ? 'release' : 'development'
assert.equal(input.sha, process.env.GITHUB_SHA, 'The evaluation must match the workflow commit')
assert.equal(input.runId, process.env.LEON_EVAL_RUN || process.env.GITHUB_RUN_ID, 'The evaluation must come from this workflow run')
assert.equal(input.source, source, 'The evaluation source must match the workflow')
assert(remote, 'An archive repository is required')

const report = publicQuickEvalReport(input, input)
await archiveEvaluation({
  remote, report, summary: summarizeQuickEvalReport(report), indexPath: QUICK_EVAL_INDEX,
  filename: `${report.runId}-${report.attempt}.json`,
  message: `Archive Quick Evals run ${report.runId} attempt ${report.attempt}`
})
