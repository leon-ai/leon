import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { execa } from 'execa'

import { isMiniIndex, isMiniReport } from '@/core/insights/mini-evaluation'
import { MINI_EVAL_INDEX } from '@/core/insights/evaluation-report.js'
import { summarizeEvaluationBatch } from '@/core/insights/evaluation-view'
import { archiveEvaluation } from '../ci/evaluation-archive.js'
import { CASES, miniSuite } from './suite'

const { values, positionals } = parseArgs({
  args: process.argv.slice(process.argv[2] === '--' ? 3 : 2),
  options: { 'dry-run': { type: 'boolean' } }, allowPositionals: true
})
assert.equal(positionals.length, 1, 'Provide one completed Mini Evals report file')
const report = JSON.parse(await fs.readFile(positionals[0]!, 'utf8'))
assert(isMiniReport(report) && !report.source, 'Expected a sanitized local report')
assert.equal(report.suiteRevision, (await miniSuite()).revision, 'Use the evaluated suite revision')
assert.deepEqual(report.cases.map((entry) => entry.scenario), CASES)
const git = async (...args: string[]): Promise<string> => (await execa('git', args)).stdout
assert.equal(report.version, JSON.parse(await git('show', report.sha + ':package.json')).version)
assert.equal(report.committedAt, Number(await git('show', '-s', '--format=%ct', report.sha)) * 1_000)
assert(report.served.length && report.tiers.length, 'Missing provider provenance')
for (const entry of report.cases) {
  assert.deepEqual(entry.measured, summarizeEvaluationBatch(entry.observations).measured)
  const failed = entry.details.some((sample) => !sample.passed)
  assert.equal(entry.status, failed ? 'Failed' : entry.observations.some((sample) => sample.failedCalls) ? 'Warning' : 'Passed')
  for (const metrics of entry.observations) {
    assert.equal(metrics.cachedInputTokens + metrics.uncachedInputTokens, metrics.inputTokens)
    assert.equal(metrics.foregroundInputTokens + metrics.maintenanceInputTokens, metrics.inputTokens)
    assert(metrics.modelCalls > 0 && metrics.failedCalls <= metrics.modelCalls)
  }
}

report.source = 'maintainer'
console.log('Verified Mini Evals report', report.id, report.sha, report.model, report.cases.length, 'cases')
if (!values['dry-run']) {
  assert.equal(await git('status', '--porcelain'), '', 'Publish from a clean suite checkout')
  await archiveEvaluation({
    remote: await git('remote', 'get-url', '--push', 'origin'), report, summary: report,
    indexPath: MINI_EVAL_INDEX, filename: report.id + '.json',
    message: 'Archive Mini Evals for ' + report.sha, validate: isMiniIndex
  })
}
