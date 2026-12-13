import assert from 'node:assert/strict'
import { readdir, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

import semver from 'semver'
import YAML from 'yaml'

import { REQUIRED_RUNTIME_PLATFORMS } from '../../../bridges/runtime/contracts/distribution.js'
import { fileDigest } from './file-digest.mjs'

const INSTALLERS = {
  'darwin-arm64': ['.zip', '.dmg'],
  'win32-x64': ['.exe'],
  'linux-x64': ['.AppImage', '.deb'],
  'linux-arm64': ['.AppImage', '.deb']
}
const MAXIMUM_NOTES_LENGTH = 100_000

/**
 * Both channels select their feed by URL. Electron reads the same filenames in each.
 */
export function desktopMetadataName(platform) {
  const [os, arch] = platform.split('-')
  if (os === 'darwin') {
    return 'latest-mac.yml'
  }
  if (os === 'win32') {
    return 'latest.yml'
  }
  return `latest-linux${arch === 'x64' ? '' : `-${arch}`}.yml`
}

/**
 * Validate every native receipt before creating the product draft. Feed files
 * point at immutable product assets and are kept out of the versioned release.
 */
export async function collectDesktopAssets(directory, verified, output, repository, title) {
  const { version, tag } = verified
  assert(semver.valid(version) && tag === `v${version}`, 'Invalid desktop release version')
  const channel = semver.prerelease(version) ? 'preview' : 'stable'
  const base = `https://github.com/${repository}/releases/download/${tag}/`
  const notes = await readFile(path.join(output, 'release-notes.md'), 'utf8')
  const assets = []
  const feeds = []
  const names = new Set()
  const platforms = new Set()

  for (const folder of await readdir(directory, { withFileTypes: true })) {
    if (!folder.isDirectory()) {
      continue
    }
    const root = path.join(directory, folder.name)
    const receipt = JSON.parse(await readFile(path.join(root, 'desktop-verification.json'), 'utf8'))
    const { platform, files } = receipt
    assert.equal(receipt.version, version)
    assert.equal(receipt.channel, channel)
    assert.equal(receipt.commit, verified.commit)
    assert.equal(receipt.runId, verified.runId)
    assert(REQUIRED_RUNTIME_PLATFORMS.includes(platform) && !platforms.has(platform), 'Unexpected or duplicated platform')
    platforms.add(platform)
    assert(platform.startsWith('linux-') || receipt.signed === true, 'Native signing verification is required')
    assert(platform !== 'darwin-arm64' || receipt.notarized === true, 'macOS notarization is required')

    const metadataName = desktopMetadataName(platform)
    assert(files.some(({ name }) => name === metadataName), `Missing ${metadataName}`)
    for (const file of files) {
      assert(!names.has(file.name) && path.win32.basename(file.name) === file.name &&
        encodeURIComponent(file.name) === file.name, 'Invalid or duplicated desktop asset')
      names.add(file.name)
      const filename = path.join(root, file.name)
      assert.equal((await stat(filename)).size, file.bytes)
      assert.equal(await fileDigest(filename, 'sha256'), file.sha256)
      if (file.name !== metadataName) {
        assert(file.name.startsWith(`leon-desktop-${version}-`) &&
          INSTALLERS[platform].some((extension) => file.name.endsWith(extension) || file.name.endsWith(`${extension}.blockmap`)),
        'Unexpected desktop payload')
        assets.push(filename)
      }
    }

    const metadata = YAML.parse(await readFile(path.join(root, metadataName), 'utf8'))
    assert.equal(metadata.version, version)
    const payloads = files.filter(({ name }) => name !== metadataName && !name.endsWith('.blockmap'))
    for (const extension of INSTALLERS[platform]) {
      assert(payloads.some(({ name }) => name.endsWith(extension)), `Missing ${platform} ${extension} installer`)
    }
    if (metadata.path) {
      assert(metadata.files.some(({ url }) => url === metadata.path), 'Unverified update path')
      metadata.path = new URL(metadata.path, base).href
    }
    for (const item of metadata.files) {
      const payload = payloads.find(({ name }) => name === item.url)
      assert(payload, 'The update payload was not verified')
      assert.equal(await fileDigest(path.join(root, payload.name), 'sha512', 'base64'), item.sha512)
      assert.equal(item.size ?? payload.bytes, payload.bytes)
      item.url = new URL(item.url, base).href
    }
    assert(metadata.files.some(({ url }) => url.endsWith(INSTALLERS[platform][0])), 'Missing desktop update payload')
    metadata.releaseName = title
    metadata.releaseNotes = notes.slice(0, MAXIMUM_NOTES_LENGTH)
    const feed = path.join(output, metadataName)
    await writeFile(feed, YAML.stringify(metadata))
    feeds.push(feed)
  }
  assert(platforms.size === REQUIRED_RUNTIME_PLATFORMS.length, 'All desktop platform checks are required')
  return { assets, feeds }
}

/**
 * Run only after publication. A stable release can also supersede a preview,
 * while a retry must never move either feed backwards.
 */
export async function advanceDesktopFeeds({ feeds, verified, repository, getRelease, run }) {
  const { version, commit } = verified
  const channels = semver.prerelease(version) ? ['preview'] : ['stable', 'preview']
  for (const channel of channels) {
    const tag = `desktop-${channel}`
    const prior = await getRelease(tag)
    if (prior) {
      const previous = prior.body.trim()
      assert(semver.valid(previous) && !prior.draft, 'Invalid Desktop update feed')
      if (semver.gt(previous, version)) {
        continue
      }
      await run('gh', ['release', 'upload', tag, ...feeds, '--repo', repository, '--clobber'])
      await run('gh', ['release', 'edit', tag, '--repo', repository, '--notes', version])
    } else {
      await run('gh', ['release', 'create', tag, ...feeds, '--repo', repository, '--target', commit,
        '--title', `Desktop ${channel} update feed`, '--notes', version, '--prerelease', '--latest=false'])
    }
  }
}
