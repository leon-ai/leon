import assert from 'node:assert/strict'
import { readdir, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

import semver from 'semver'
import YAML from 'yaml'

import { REQUIRED_RUNTIME_PLATFORMS, UPDATE_FEED_TAG, releaseDownloadURL } from '../../../bridges/runtime/contracts/distribution.js'
import { allowsUnsignedWindows } from '../../../scripts/distribution/release-version.js'
import { desktopFeedDigest } from '../../../scripts/distribution/runtime.js'
import { appImageArtifactName } from './appimage-artifact.mjs'
import { fileDigest } from './file-digest.mjs'

const INSTALLERS = {
  'darwin-arm64': ['.zip', '.dmg'],
  'win32-x64': ['.exe'],
  'linux-x64': ['.AppImage', '.deb'],
  'linux-arm64': ['.AppImage', '.deb']
}
const MAXIMUM_NOTES_LENGTH = 100_000

/**
 * The macOS disk image is only used for the initial installation.
 */
export function desktopUpdateFormats(platform) {
  return INSTALLERS[platform].filter((extension) => extension !== '.dmg')
}

/**
 * Match the metadata filename Electron requests for each platform.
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
 * point at immutable product assets and are shared with the main update feed.
 */
export async function collectDesktopAssets(directory, verified, output, repository, title, approvedTag) {
  const { version, tag } = verified
  assert(semver.valid(version) && tag === `v${version}`, 'Invalid desktop release version')
  const repositoryURL = `https://github.com/${repository}`
  const feedURL = releaseDownloadURL(repositoryURL, UPDATE_FEED_TAG)
  const base = releaseDownloadURL(repositoryURL, tag)
  const notes = await readFile(path.join(output, 'release-notes.md'), 'utf8')
  const assets = []
  const feeds = new Map()
  const desktopUpdates = {}
  const downloads = new Map()
  const names = new Set()
  const unsignedWindows = allowsUnsignedWindows(version, approvedTag)

  for (const folder of await readdir(directory, { withFileTypes: true })) {
    if (!folder.isDirectory()) {
      continue
    }
    const root = path.join(directory, folder.name)
    const receipt = JSON.parse(await readFile(path.join(root, 'desktop-verification.json'), 'utf8'))
    const { platform, files } = receipt
    assert.equal(receipt.version, version)
    assert.equal(receipt.feedURL, feedURL)
    assert.equal(receipt.commit, verified.commit)
    // Native signatures are issued only by the protected tag workflow.
    const signedHere = platform === 'darwin-arm64' || (platform === 'win32-x64' && !unsignedWindows)
    const expectedRun = signedHere && process.env.LEON_CANDIDATE_RUN ? process.env.GITHUB_RUN_ID : verified.runId
    assert.equal(receipt.runId, expectedRun)
    assert(REQUIRED_RUNTIME_PLATFORMS.includes(platform) && !downloads.has(platform), 'Unexpected or duplicated platform')
    assert.equal(receipt.installedAndRelaunched, true, 'Installation and update checks are required')
    if (platform === 'win32-x64') {
      assert.equal(receipt.signed, !unsignedWindows, 'Windows signature does not match the approved release policy')
    } else if (platform.startsWith('darwin-')) {
      assert.equal(receipt.signed, true, 'Native signing verification is required')
    }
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
        const expectedName = file.name.endsWith('.AppImage')
          ? file.name === appImageArtifactName(platform)
          : file.name.startsWith(`leon-desktop-${version}-`)
        assert(expectedName &&
          INSTALLERS[platform].some((extension) => file.name.endsWith(extension) || file.name.endsWith(`${extension}.blockmap`)),
        'Unexpected desktop payload')
        assets.push(filename)
      }
    }

    const metadata = YAML.parse(await readFile(path.join(root, metadataName), 'utf8'))
    assert.equal(metadata.version, version)
    const payloads = files.filter(({ name }) => name !== metadataName && !name.endsWith('.blockmap'))
    const installers = INSTALLERS[platform].map((extension) => {
      const matches = payloads.filter(({ name }) => name.endsWith(extension))
      assert.equal(matches.length, 1, `Expected one ${platform} ${extension} installer`)
      return matches[0].name
    })
    // The macOS ZIP is for the updater. Owners install the DMG.
    downloads.set(platform, installers.filter((name) => !name.endsWith('.zip')))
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
    for (const extension of desktopUpdateFormats(platform)) {
      assert(metadata.files.some(({ url }) => url.endsWith(extension)), 'Missing desktop update payload')
    }
    desktopUpdates[platform] = desktopFeedDigest(metadata)
    metadata.releaseName = title
    metadata.releaseNotes = notes.slice(0, MAXIMUM_NOTES_LENGTH)
    const feed = path.join(output, metadataName)
    feeds.set(feed, metadata)
  }
  assert(downloads.size === REQUIRED_RUNTIME_PLATFORMS.length, 'All desktop platform checks are required')
  // Finish the feeds only after every platform digest is part of the signed manifest.
  async function writeFeeds(manifest) {
    for (const [filename, metadata] of feeds) {
      metadata.leonManifest = JSON.stringify(manifest)
      await writeFile(filename, YAML.stringify(metadata))
    }
    return [...feeds.keys()]
  }

  return { assets, desktopUpdates, downloads, writeFeeds, unsignedWindows }
}
