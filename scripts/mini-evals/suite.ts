import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { execa } from 'execa'

import { listAgentScenarios, selectAgentScenarios } from '../agent-scenarios'

export const DIMENSIONS = {
  memory: ['expired-stay', 'corrected-project-contact'],
  context: ['game-requirements', 'exact-prior-file'],
  evidence: ['search-follow-up', 'video-inventory'],
  planning: ['discovered-worklist', 'filename-choice'],
  control: ['cancel-during-tool', 'untrusted-file'],
  analysis: ['regional-sales', 'inline-attendance'],
  delivery: ['local-form', 'editable-handoff'],
  personalization: ['implicit-recall', 'durable-preference']
}

export const CASES = Object.values(DIMENSIONS).flat()
// A moving release tag would change the reference for subsequent comparisons.
export const BASELINE = '0ead686ba5377615dc4544c06cf33edd4c9ac9fa'
const SUITE_FILES = [
  'scripts/agent-scenarios.ts', 'scripts/ci/evaluation-usage.ts', 'scripts/setup/setup-qmd-llm.js',
  'scripts/mini-evals/run.ts', 'scripts/mini-evals/report.ts', 'scripts/mini-evals/suite.ts', 'scripts/mini-evals/sandbox.ts', 'scripts/mini-evals/subscription.ts',
  'test/agent/scenario-home.ts', 'test/agent/e2e/mini-transport.ts', 'test/agent/e2e/run-agent-provider-scenario.ts',
  'test/agent/e2e/provider-matrix.ts', 'test/agent/e2e/provider-scenarios.ts', 'test/agent/e2e/coding-fixture.ts',
  'test/agent/scenarios/scenario-fixture.ts', 'test/agent/scenarios/owner-interruption-fixture.ts',
  'test/agent/scenarios/memory-scenarios/fixture.ts',
  'test/fixtures/duckdb/orders.csv', 'test/fixtures/duckdb/products.json', 'test/fixtures/duckdb/expected.json'
]
const SOURCE_PATHS = [
  'server/src', 'bin', 'tcp_server', 'scripts', 'package.json', 'tsconfig.json', 'config.sample.yml', 'pnpm-lock.yaml',
  'pnpm-workspace.yaml', 'bridges', 'core', 'aurora', 'skills', 'tools', 'release.json'
]

/**
 * Hash the same controller, fixtures and assertions for every evaluated runtime.
 */
export async function miniSuite(): Promise<{ files: string[], scenarios: string[], revision: string }> {
  const available = listAgentScenarios()
  const scenarios = CASES.map((name) => {
    const paths = selectAgentScenarios(available, name)
    assert.equal(paths.length, 1)
    return paths[0]!
  })
  const files = [...SUITE_FILES, ...scenarios.map((name) => `test/agent/scenarios/${name}.scenario.ts`)]
  const hash = createHash('sha256')
  for (const file of files) {
    hash.update(JSON.stringify([file, createHash('sha256').update(await fs.readFile(file)).digest('hex')]))
  }
  return { files, scenarios, revision: hash.digest('hex') }
}

/**
 * Measure an immutable Git snapshot. Only test code and data come from the controller.
 */
export async function prepareBuild(ref: string, root: string, suite: Awaited<ReturnType<typeof miniSuite>>): Promise<{
  sha: string
  version: string
  committedAt: number
  directory: string
}> {
  const { stdout: sha } = await execa('git', ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'])
  const { stdout: timestamp } = await execa('git', ['show', '-s', '--format=%ct', sha])
  const directory = path.join(root, sha)
  await fs.mkdir(directory, { recursive: true })
  await execa('git', ['archive', sha, '--', ...SOURCE_PATHS]).pipe('tar', ['-xf', '-', '-C', directory])
  for (const file of ['pnpm-lock.yaml', 'bridges/nodejs/package.json', 'tools/document/document/src/nodejs/package.json',
    'tools/file_system/file/src/nodejs/package.json', 'tools/browser_use/browser-use/src/nodejs/pyproject.toml']) {
    assert((await fs.readFile(path.join(directory, file))).equals(await fs.readFile(file)), `Install matching dependencies for ${file}`)
  }
  for (const file of suite.files) {
    if (file.startsWith('test/') || file === 'scripts/agent-scenarios.ts') {
      const destination = path.join(directory, file)
      await fs.mkdir(path.dirname(destination), { recursive: true })
      await fs.copyFile(file, destination)
    }
  }
  const { version } = JSON.parse(await fs.readFile(path.join(directory, 'package.json'), 'utf8'))
  return { sha, version: String(version), committedAt: Number(timestamp) * 1_000, directory }
}
