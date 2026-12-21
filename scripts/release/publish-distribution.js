import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

import semver from 'semver'

import { REQUIRED_RUNTIME_PLATFORMS, RUNTIME_RELEASE_ASSET, releaseDownloadURL,
  runtimeArchiveName, UPDATE_FEED_TAG } from '../../bridges/runtime/contracts/distribution.js'
import { fileDigest } from '../../apps/desktop/scripts/file-digest.mjs'
import { isGitHubPrerelease, isMainVersion } from '../distribution/release-version.js'
import { collectRuntimeAssets } from '../distribution/collect-assets.js'
import { RELEASE_ASSET_NAME } from '../../bridges/runtime/contracts/update-status.js'
import { publicQuickEvalReport, QUICK_EVAL_ASSET } from '../../server/src/core/insights/evaluation-report.js'

const execute = promisify(execFile)
const COMMAND_TIMEOUT_MS = 60_000
const PLATFORM_NAMES = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' }

/**
 * Link only files in this release. Server-only versions label their archives
 * explicitly so owners can distinguish them from Desktop installers.
 */
export function downloadTable(repository, verified, builds) {
  const { downloads, unsignedWindows } = builds ?? {}
  const base = releaseDownloadURL(`https://github.com/${repository}`, verified.tag)
  const rows = [
    `| Platform | Architecture | ${downloads ? 'Download Leon Desktop' : 'Download Leon server'} |`,
    '| --- | --- | --- |'
  ]
  for (const platform of REQUIRED_RUNTIME_PLATFORMS) {
    const [os, arch] = platform.split('-')
    const architecture = os === 'darwin' ? 'Apple silicon' : arch === 'arm64' ? 'ARM64' : arch
    const files = downloads ? downloads.get(platform) : [runtimeArchiveName(verified.version, platform)]
    const links = files.map((name) => {
      // Keep the original extension in the asset URL, including the case of .AppImage.
      const { name: stem, ext } = path.parse(name)
      return `[Download ${stem}${ext.toLowerCase()}](${new URL(name, base).href})`
    })
    rows.push(`| ${PLATFORM_NAMES[os]} | ${architecture} | ${links.join('<br>')} |`)
  }

  if (unsignedWindows) {
    rows.push('', '> **Windows:** This installer is unsigned while we wait for our signing certificate. Windows may warn you or block installation.')
  }
  return rows.join('\n')
}

/**
 * Make the maturity visible even when GitHub marks an alpha or beta as Latest.
 */
function githubTitle(version, title) {
  const { major, minor, patch, prerelease } = semver.parse(version)
  if (!prerelease.length || !isMainVersion(version)) {
    return `Leon ${version} — ${title}`
  }
  const [stage, ...numbers] = prerelease
  const label = stage === 'rc' ? 'RC' : stage[0].toUpperCase() + stage.slice(1)
  const base = patch ? `${major}.${minor}.${patch}` : `${major}.${minor}`

  if (isGitHubPrerelease(version)) {
    const sequence = numbers.slice(1).join('.')
    return `Leon ${base} Pre-Alpha${sequence ? ` ${sequence}` : ''} — ${title}`
  }
  return `Leon ${base} ${label} ${numbers.join('.')} — ${title}`
}

/**
 * Advance the feed after publication. An older retry must never roll it back.
 */
export async function advanceUpdateFeed({ feeds, verified, repository, getRelease, run }) {
  const { version, commit } = verified
  if (!isMainVersion(version)) {
    return
  }
  const prior = await getRelease(UPDATE_FEED_TAG)
  const flags = ['--repo', repository, '--notes', version, '--prerelease', '--latest=false']
  if (!prior) {
    await run('gh', ['release', 'create', UPDATE_FEED_TAG, ...feeds, '--target', commit,
      '--title', 'Leon main update feed', ...flags])
    return
  }
  const previous = prior.body.trim()
  assert(isMainVersion(previous) && !prior.draft, 'Invalid update feed')
  if (semver.gt(previous, version)) {
    return
  }
  // Reserve the version first so only this release or a newer one can repair a partial upload.
  await run('gh', ['release', 'edit', UPDATE_FEED_TAG, ...flags])
  await run('gh', ['release', 'upload', UPDATE_FEED_TAG, ...feeds, '--repo', repository, '--clobber'])
}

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

  assert(process.env.LEON_RUNTIME_ASSETS, 'Verified server archives are required')
  const notes = await fs.readFile(path.join(directory, 'release-notes.md'), 'utf8')
  assert(content.title && notes.trim() && Number.isFinite(Date.parse(content.date)), 'Incomplete release notes')
  const desktop = desktopDirectory ? await import('../../apps/desktop/scripts/publish-release.mjs') : null
  const builds = desktop
    ? await desktop.collectDesktopAssets(desktopDirectory, verified, directory, repository, content.title,
      process.env.LEON_UNSIGNED_WINDOWS_TAG)
    : null
  const runtimeFiles = await collectRuntimeAssets(process.env.LEON_RUNTIME_ASSETS, verified, directory, {
    signingKey, publicKey, desktopUpdates: builds?.desktopUpdates, release: { title: content.title, date: content.date, notes,
      ...(content.requiredUpdateReason && { requiredUpdateReason: content.requiredUpdateReason,
        server: content.server, desktop: content.desktop }) }
  })
  const assets = builds?.assets ?? []
  const feeds = builds ? await builds.writeFeeds(await read(RUNTIME_RELEASE_ASSET)) : []
  const files = [path.join(directory, RELEASE_ASSET_NAME), evaluationFile, ...runtimeFiles, ...assets, ...feeds]
  const names = files.map((file) => path.basename(file))
  assert.equal(new Set(names).size, files.length, 'Duplicated release asset')

  const prerelease = isGitHubPrerelease(verified.version)
  const title = githubTitle(verified.version, content.title)
  const githubBody = path.join(directory, 'github-release.md')
  if (!published) {
    const githubNotes = await fs.readFile(path.join(directory, 'github-notes.md'), 'utf8')
    await fs.writeFile(githubBody, `${downloadTable(repository, verified, builds)}\n\n${githubNotes}`)
    if (existing) {
      assert(existing.assets.every(({ name }) => names.includes(name)), 'Unexpected assets in the release draft')
    } else {
      const args = ['release', 'create', verified.tag, '--repo', repository, '--verify-tag', '--draft',
        '--target', verified.commit, '--title', title, '--notes-file', githubBody]
      if (prerelease) {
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
  assert(Array.isArray(release.assets) && release.assets.length === files.length, 'The release has missing or unexpected assets')
  for (const file of files) {
    const asset = release.assets.find(({ name }) => name === path.basename(file))
    assert.equal(asset?.digest, `sha256:${await fileDigest(file, 'sha256')}`, 'A release asset has a different digest')
  }
  if (!published) {
    // A failed draft can be retried after another workflow has published a newer version.
    if (!prerelease) {
      const latest = await request('/latest')
      assert(!latest || !isMainVersion(latest.tag_name) || semver.gt(verified.version, latest.tag_name),
        'A newer release is already Latest. Leave this draft unpublished.')
    }
    await run('gh', ['release', 'edit', verified.tag, '--repo', repository, '--title', title,
      '--notes-file', githubBody, '--draft=false',
      `--prerelease=${prerelease}`, `--latest=${!prerelease}`])
  }
  // Keep the last verified installers available when only the server ships.
  await advanceUpdateFeed({
    feeds: [...feeds, path.join(directory, RUNTIME_RELEASE_ASSET)], verified, repository, getRelease, run
  })
  console.log(`Published verified release ${verified.tag}`)
}

if (process.argv[1] && await fs.realpath(process.argv[1]) === await fs.realpath(fileURLToPath(import.meta.url))) {
  publishDistribution().catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
}
