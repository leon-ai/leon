import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const CANDIDATE_WORKFLOW = 'release-candidate.yml'
const TIMEOUT_MS = 60_000
const REQUIRED_ARTIFACTS = [
  'verified-release', 'leon-quick-evals', 'core-runtime-Linux-X64',
  'core-runtime-Linux-ARM64', 'core-runtime-macOS-ARM64', 'core-runtime-Windows-X64'
]

/**
 * Read release state through the same API locally and in the tag workflow.
 */
export async function github(repository, resource) {
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN
  const url = new URL(`/repos/${repository}/${resource}`, process.env.GITHUB_API_URL || 'https://api.github.com')
  const response = await fetch(url, {
    headers: { Accept: 'application/vnd.github+json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    signal: AbortSignal.timeout(TIMEOUT_MS)
  })
  assert(response.ok, `Could not verify ${resource} (HTTP ${response.status})`)

  return response.json()
}

/**
 * Only the latest push run for this exact branch and commit can supply artifacts.
 * Check again on the tag so a manually pushed tag cannot skip verification.
 */
export async function verifiedCandidate(repository, version, commit) {
  const branch = `release/${version}`
  const query = new URLSearchParams({ branch, event: 'push', head_sha: commit, per_page: '1' })
  const { workflow_runs: [run] } = await github(repository, `actions/workflows/${CANDIDATE_WORKFLOW}/runs?${query}`)
  assert(run && run.head_sha === commit && run.head_branch === branch && run.event === 'push' &&
    run.head_repository?.full_name === repository && run.path === `.github/workflows/${CANDIDATE_WORKFLOW}`,
  `No matching verification for ${branch} at ${commit}`)
  assert(run.status === 'completed' && run.conclusion === 'success',
    `Candidate verification has not passed: ${run.html_url}`)

  const { artifacts } = await github(repository, `actions/runs/${run.id}/artifacts?per_page=100`)
  const required = [...REQUIRED_ARTIFACTS]
  const desktop = artifacts.some(({ name }) => name.startsWith('desktop-release-'))
  const unsigned = artifacts.some(({ name }) => name === 'desktop-release-win32-x64')
  if (desktop) {
    required.push('desktop-release-linux-x64', 'desktop-release-linux-arm64')
  }
  if (unsigned) {
    required.push('desktop-release-win32-x64')
  }
  for (const name of required) {
    assert(artifacts.some((item) => item.name === name && !item.expired), `Missing or expired candidate artifact: ${name}`)
  }

  return { id: String(run.id), desktop, unsigned }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { version } = JSON.parse(await fs.readFile('package.json', 'utf8'))
  const tag = `v${version}`
  assert.equal(process.env.GITHUB_REF, `refs/tags/${tag}`)
  const candidate = await verifiedCandidate(process.env.GITHUB_REPOSITORY, version, process.env.GITHUB_SHA)
  assert.equal(candidate.desktop, process.env.LEON_RELEASE_DESKTOP === 'true', 'Desktop delivery changed after verification')
  assert.equal(candidate.unsigned, candidate.desktop && process.env.LEON_UNSIGNED_WINDOWS_TAG === tag,
    'Windows signing policy changed after verification')
  await fs.appendFile(process.env.GITHUB_OUTPUT, `run=${candidate.id}\n`)
}
