import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { UPDATE_FEED_TAG, releaseDownloadURL } from '../../bridges/runtime/contracts/distribution.js'
import { github } from './candidate.js'

export const UNSIGNED_WINDOWS_NOTICE = '> **Windows:** This installer is unsigned while we wait for our signing certificate. Windows may warn you or block installation.'
const READMES = ['README.md', 'README.fr.md', 'README.zh-CN.md']
const DOWNLOADS = ['mac-arm64', 'win-x64', 'appimage-x64', 'deb-x64', 'appimage-arm64', 'deb-arm64']
const POLL_MS = 90_000
const PUBLICATION_TIMEOUT_MS = 3 * 60 * 60 * 1_000

/**
 * Keep localized warnings in the Markdown so they survive switches between
 * signed and explicitly unsigned installers.
 */
function updateDownloads(markdown, repository, release) {
  const base = releaseDownloadURL(`https://github.com/${repository}`, release.tag_name)
  const links = new Set()
  let warning = false
  const lines = markdown.split('\n').map((line) => {
    const text = line.startsWith('<!-- ') && line.endsWith(' -->') ? line.slice(5, -4) : line
    if (text.startsWith('**Windows** ')) {
      assert(!warning, 'Duplicate Windows warning')
      warning = true

      return release.body.includes(UNSIGNED_WINDOWS_NOTICE) ? text : `<!-- ${text} -->`
    }
    const key = DOWNLOADS.find((id) => line.startsWith(`[${id}]: `))
    if (!key) {
      return line
    }

    const previous = new URL(line.slice(line.indexOf(' ') + 1))
    const [oldTag, name] = previous.pathname.split('/').slice(-2)
    const filename = name.replace(oldTag.slice(1), release.tag_name.slice(1))
    const asset = release.assets.find((item) => item.name === filename)
    assert(asset && asset.state === 'uploaded' && asset.browser_download_url === base + filename,
      `Missing published installer: ${filename}`)
    assert(!links.has(key), `Duplicate download: ${key}`)
    links.add(key)

    return `[${key}]: ${asset.browser_download_url}`
  })
  assert(warning && links.size === DOWNLOADS.length, 'Incomplete Desktop download section')

  return lines.join('\n')
}

/**
 * Watch only the publication triggered by our tag. A failed run can be retried
 * on GitHub and synchronized independently without pushing the tag again.
 */
export async function waitForPublication(repository, tag, commit) {
  const query = new URLSearchParams({ event: 'push', branch: tag, head_sha: commit, per_page: '1' })
  const deadline = Date.now() + PUBLICATION_TIMEOUT_MS
  while (Date.now() < deadline) {
    const { workflow_runs: [run] } = await github(repository, `actions/workflows/release.yml/runs?${query}`)
    if (run?.status === 'completed') {
      assert.equal(run.conclusion, 'success', `Publication failed. Check ${run.html_url}`)

      return
    }
    await delay(POLL_MS)
  }
  throw new Error('Timed out waiting for publication. Check the release workflow before syncing downloads.')
}

/**
 * Write a fast-forward docs commit on the current develop tip. A separate
 * checkout leaves the owner's release branch and any ongoing work untouched.
 */
export async function syncReadmes(git, repository, tag, dryRun) {
  const release = await github(repository, `releases/tags/${tag}`)
  assert(release.tag_name === tag && !release.draft, 'Expected a published release')
  if (!release.assets.some((asset) => asset.name.startsWith('leon-desktop-'))) {
    return
  }

  const feed = await github(repository, `releases/tags/${UPDATE_FEED_TAG}`)
  const latest = release.assets.find((asset) => asset.name === 'latest.yml')
  assert(latest?.digest && feed.assets.some((asset) => asset.name === latest.name && asset.digest === latest.digest),
    'The Desktop update feed does not match this release')

  await git('fetch', 'origin', 'develop')
  const parent = await git('rev-parse', 'origin/develop')
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'leon-readmes-'))
  await git('worktree', 'add', '--detach', directory, parent)
  try {
    for (const file of READMES) {
      const filename = path.join(directory, file)
      const text = await fs.readFile(filename, 'utf8')
      await fs.writeFile(filename, updateDownloads(text, repository, release))
    }
    if (!await git('-C', directory, 'diff', '--name-only', '--', ...READMES)) {
      console.log('Desktop downloads are current.')
      return
    }
    if (!dryRun) {
      await git('-C', directory, 'commit', '-m', `docs: update Desktop downloads for ${tag}`, '--', ...READMES)
      await git('-C', directory, 'push', 'origin', 'HEAD:refs/heads/develop')
    }
    console.log(`${dryRun ? 'Would update' : 'Updated'} all Desktop download links for ${tag}.`)
  } finally {
    await git('worktree', 'remove', '--force', directory)
  }
}
