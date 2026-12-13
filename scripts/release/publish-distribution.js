import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

import { fileDigest } from '../../apps/desktop/scripts/file-digest.mjs'
import { collectRuntimeAssets } from '../distribution/collect-assets.js'
import { RELEASE_ASSET_NAME } from '../../bridges/runtime/contracts/update-status.js'
import { publicQuickEvalReport, QUICK_EVAL_ASSET } from '../../server/src/core/insights/evaluation-report.js'

const execute = promisify(execFile)
const COMMAND_TIMEOUT_MS = 60_000

/**
 * Publishes only the exact content and commit verified by this workflow run.
 * Uploads finish while the release is a draft so clients never see half a release.
 */
export async function publishDistribution({ publicKey } = {}) {
  const directory = process.env.LEON_RELEASE_OUTPUT
  const repository = process.env.GITHUB_REPOSITORY
  const token = process.env.GH_TOKEN
  assert(directory && repository && token, 'Release output, repository and publishing credentials are required')
  const { LEON_RUNTIME_SIGNING_KEY: signingKey, ...environment } = process.env
  const run = async (name, args, timeout = COMMAND_TIMEOUT_MS) =>
    (await execute(name, args, { timeout, env: environment })).stdout.trim()
  const read = async (filename) => JSON.parse(await fs.readFile(path.join(directory, filename), 'utf8'))
  const verified = await read('verification.json')
  const content = await read(RELEASE_ASSET_NAME)
  const evaluation = await read(QUICK_EVAL_ASSET)
  const manifest = JSON.parse(await fs.readFile('package.json', 'utf8'))
  assert.equal(verified.runId, process.env.GITHUB_RUN_ID, 'The receipt must belong to this workflow run')
  assert.equal(verified.commit, process.env.GITHUB_SHA, 'The verified commit must match the release event')
  assert.equal(await run('git', ['rev-parse', 'HEAD']), verified.commit)
  assert.equal(verified.tag, process.env.GITHUB_REF_NAME)
  assert.equal(verified.tag, `v${manifest.version}`)
  assert.equal(verified.version, manifest.version)
  assert.equal(content.version, verified.version)
  assert.equal(evaluation.sha, verified.commit, 'The evaluation must match the release commit')
  assert.equal(evaluation.version, verified.version, 'The evaluation must match the release version')
  assert.equal(evaluation.runId, verified.runId, 'The evaluation must belong to this workflow run')
  assert.equal(evaluation.source, 'release', 'Expected a release evaluation')
  const report = publicQuickEvalReport(evaluation, evaluation)
  assert(report.results.every(({ status }) => status !== 'Failed'), 'Quick Evals must pass before publication')
  const evaluationFile = path.join(directory, QUICK_EVAL_ASSET)
  await fs.writeFile(evaluationFile, `${JSON.stringify(report)}\n`)
  assert(['upgrade', 'bootstrap'].includes(verified.mode), 'Missing successful OTA verification')
  const refs = (await run('git', ['ls-remote', 'origin', `refs/tags/${verified.tag}`, `refs/tags/${verified.tag}^{}`]))
    .split('\n').map((line) => line.split('\t'))
  const current = refs.find((ref) => ref[1]?.endsWith('^{}')) ?? refs.find((ref) => ref[1] === `refs/tags/${verified.tag}`)
  assert.equal(current?.[0], verified.commit, 'The release tag moved after verification')
  const request = async (route) => {
    const endpoint = new URL(`/repos/${repository}/releases${route}`, process.env.GITHUB_API_URL || 'https://api.github.com')
    const response = await fetch(endpoint, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(COMMAND_TIMEOUT_MS) })
    if (response.status === 404) {
      return null
    }
    assert(response.ok, `Could not inspect GitHub releases (${response.status})`)
    return response.json()
  }
  const getRelease = (tag) => request(`/tags/${encodeURIComponent(tag)}`)
  // GitHub's tag endpoint can omit drafts. The authenticated list includes them.
  const getProductRelease = async () => await getRelease(verified.tag) ??
    (await request('?per_page=100'))?.find((item) => item.tag_name === verified.tag)
  const desktopDirectory = process.env.LEON_DESKTOP_ASSETS
  const existing = await getProductRelease()
  const published = existing && !existing.draft
  if (published) {
    assert(desktopDirectory, 'An already published release cannot be replaced')
  }

  assert(process.env.LEON_RUNTIME_ASSETS, 'Verified server archives are required')
  const runtimeFiles = await collectRuntimeAssets(process.env.LEON_RUNTIME_ASSETS, verified, directory, { signingKey, publicKey })
  const desktop = desktopDirectory ? await import('../../apps/desktop/scripts/publish-release.mjs') : null
  const { assets, feeds } = desktop
    ? await desktop.collectDesktopAssets(desktopDirectory, verified, directory, repository, content.title)
    : { assets: [], feeds: [] }
  const files = [path.join(directory, RELEASE_ASSET_NAME), evaluationFile, ...runtimeFiles, ...assets]
  const names = files.map((file) => path.basename(file))
  assert.equal(new Set(names).size, files.length, 'Duplicated release asset')

  if (!published) {
    if (existing) {
      assert(existing.assets.every(({ name }) => names.includes(name)), 'Unexpected assets in the release draft')
    } else {
      const args = ['release', 'create', verified.tag, '--repo', repository, '--verify-tag', '--draft',
        '--target', verified.commit, '--title', content.title, '--notes-file', path.join(directory, 'release-notes.md')]
      if (verified.version.includes('-')) {
        args.push('--prerelease')
      }
      await run('gh', args)
    }
    await run('gh', ['release', 'upload', verified.tag, ...files, '--repo', repository, '--clobber'], 15 * 60_000)
  }

  // Verify the remote draft before publishing. A retry after publication can
  // only repair feeds for the exact same files, never change product assets.
  const release = published ? existing : await getProductRelease()
  assert(release && release.draft === !published, 'The release changed during publication')
  assert.equal(release.assets.length, files.length, 'The release has missing or unexpected assets')
  for (const file of files) {
    const asset = release.assets.find(({ name }) => name === path.basename(file))
    assert.equal(asset?.digest, `sha256:${await fileDigest(file, 'sha256')}`, 'A release asset has a different digest')
  }
  if (!published) {
    await run('gh', ['release', 'edit', verified.tag, '--repo', repository, '--title', content.title,
      '--notes-file', path.join(directory, 'release-notes.md'), '--draft=false',
      `--prerelease=${verified.version.includes('-')}`, `--latest=${!verified.version.includes('-')}`])
  }
  if (desktop) {
    await desktop.advanceDesktopFeeds({ feeds, verified, repository, getRelease, run })
  }
  console.log(`Published verified release ${verified.tag}`)
}

if (process.argv[1] && await fs.realpath(process.argv[1]) === await fs.realpath(fileURLToPath(import.meta.url))) {
  publishDistribution().catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
}
