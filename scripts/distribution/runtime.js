import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { extract } from 'tar'
import semver from 'semver'

import {
  RUNTIME_BINARIES, isSHA256, runtimeBinary, runtimeExecutable, stageRuntimeBinary
} from '../runtime/binaries.js'
import { isMainVersion, requiredUpdateReason } from './release-version.js'
import { verifyRuntimeManifest } from './signatures.js'
import { RUNTIME_MANIFEST, RUNTIME_RELEASE_ASSET, RUNTIME_SCHEMA_VERSION, RUNTIME_DIRECTORY, runtimeArchiveName, releaseDownloadURL, UPDATE_FEED_TAG } from '../../bridges/runtime/contracts/distribution.js'

export { RUNTIME_MANIFEST, RUNTIME_RELEASE_ASSET, RUNTIME_SCHEMA_VERSION, RUNTIME_DIRECTORY, runtimeArchiveName }
const MAXIMUM_METADATA_BYTES = 1_048_576
const RELEASE_PAGE_SIZE = 10
const GITHUB_API_ORIGIN = 'https://api.github.com'
const MAXIMUM_RELEASES = 100
const MAXIMUM_EXTRACTED_BYTES = 8 * 1_024 * 1_024 * 1_024
const MAXIMUM_ARCHIVE_ENTRIES = 150_000
const MAXIMUM_VERSION_LENGTH = 128
const LOCK_ERRORS = new Set(['EPERM', 'EBUSY', 'EACCES'])
const LOCK_RETRIES = 6
const RETRY_DELAY_MS = 200
const REMOVE_DIRECTORY = { recursive: true, force: true, maxRetries: LOCK_RETRIES, retryDelay: RETRY_DELAY_MS }
const ARCHIVE_LOCK = 'archive.lock'
const PENDING_SUFFIX = '.pending-'
const PENDING_BINARY_PREFIX = '.pending-'

/**
 * Validates versions before they become installation-directory names.
 */
export function validateRuntimeVersion(version) {
  assert(typeof version === 'string' && version.length <= MAXIMUM_VERSION_LENGTH &&
    semver.parse(version)?.raw === version, 'I received an invalid runtime version.')
  return version
}

/**
 * Provides one platform key for packaging, first install and server updates.
 */
export function runtimePlatform(platform = process.platform, architecture = process.arch) {
  assert(['darwin', 'win32', 'linux'].includes(platform) && ['arm64', 'x64'].includes(architecture),
    'I do not have a server runtime for this platform.')
  return `${platform}-${architecture}`
}

/**
 * Resolves version-local binaries without replacing a running shared runtime.
 */
export function runtimePaths(root, platform = process.platform) {
  const executable = (name) => path.join(root, RUNTIME_DIRECTORY, name, runtimeExecutable(name, platform))

  return {
    root,
    node: executable('node'),
    pnpm: executable('pnpm'),
    python: executable('python'),
    uv: executable('uv'),
    jq: executable('jq'),
    setup: path.join(root, 'server', 'dist', 'distribution-setup.js'),
    dependencies: path.join(root, 'server', 'dist', 'distribution-dependencies.js'),
    entry: path.join(root, 'server', 'dist', 'index.js'),
    frontend: path.join(root, 'apps', 'web', 'dist')
  }
}

/**
 * Publishes complete state while keeping an interrupted write recoverable.
 */
export async function writeRuntimeJSON(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    await fs.writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
    await fs.rename(temporary, file)
  } finally {
    await fs.rm(temporary, { force: true })
  }
}

/**
 * Bounds release metadata before it can select a native executable payload.
 */
export async function readRuntimeMetadata(url, { signal, githubToken } = {}) {
  const headers = { Accept: 'application/json', 'User-Agent': 'Leon-Core' }
  if (githubToken) {
    assert(new URL(url).origin === GITHUB_API_ORIGIN, 'Expected a GitHub API URL.')
    headers.Authorization = `Bearer ${githubToken}`
  }
  const response = await fetch(url, {
    signal: AbortSignal.any([signal ?? new AbortController().signal, AbortSignal.timeout(30_000)]),
    headers,
    redirect: githubToken ? 'error' : 'follow'
  })
  assert(response.ok, `I could not read runtime metadata (${response.status}).`)
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    assert(size <= MAXIMUM_METADATA_BYTES, 'Runtime metadata exceeds its size limit.')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/**
 * Read history only for compatibility fallback and release verification. Keep
 * each page below the metadata budget as releases gain more platform assets.
 * @param {string} repository GitHub owner and repository name.
 * @param {(url: string) => Promise<unknown>} [read]
 */
export async function listRuntimeReleases(repository, read = readRuntimeMetadata) {
  const releases = []
  for (let page = 1; page <= MAXIMUM_RELEASES / RELEASE_PAGE_SIZE; page++) {
    const items = await read(`${GITHUB_API_ORIGIN}/repos/${repository}/releases?per_page=${RELEASE_PAGE_SIZE}&page=${page}`)
    assert(Array.isArray(items) && items.length <= RELEASE_PAGE_SIZE, 'Invalid GitHub release listing.')
    releases.push(...items)
    if (items.length < RELEASE_PAGE_SIZE) {
      break
    }
  }
  return releases
}

/**
 * Only authenticated network metadata may select a server download.
 */
export async function readRuntimeManifest(url, options = {}) {
  return verifyRuntimeManifest(await readRuntimeMetadata(url, options))
}

/**
 * Authenticate cached and fresh feed responses alike. Only metadata moves between
 * releases. Every archive still comes from the signed version's immutable tag.
 * @param {string} repository
 * @param {(url: string) => Promise<unknown>} read
 * @param {string} [publicKey]
 */
export async function readRuntimeFeed(repository, read, publicKey) {
  const feed = releaseDownloadURL(repository, UPDATE_FEED_TAG)
  return verifyUpdateFeed(repository, await read(feed + RUNTIME_RELEASE_ASSET), publicKey)
}

/**
 * Authenticate both the server feed and its copy in Electron's update metadata.
 * @param {string} repository
 * @param {unknown} payload
 * @param {string} [publicKey]
 */
export function verifyUpdateFeed(repository, payload, publicKey) {
  const manifest = verifyRuntimeManifest(payload, publicKey)
  const version = validateRuntimeVersion(manifest.version)
  assert(semver.valid(version) === version && isMainVersion(version),
    'The server version does not belong on the main feed.')
  assert(manifest.schemaVersion === RUNTIME_SCHEMA_VERSION && Number.isSafeInteger(manifest.desktopProtocolVersion) &&
    Array.isArray(manifest.assets), 'Invalid server update feed.')
  const { release } = manifest
  assert(typeof release?.title === 'string' && typeof release.notes === 'string' &&
    typeof release.date === 'string' && Number.isFinite(Date.parse(release.date)), 'Invalid server release notes.')
  requiredUpdateReason(release, version)
  const tag = `v${version}`

  return { manifest, tag, release, baseURL: releaseDownloadURL(repository, tag) }
}

/**
 * Bind the native updater's complete file selection, including legacy fallback
 * fields. Web installers with separate packages are not Leon release assets.
 */
export function desktopFeedDigest(info) {
  const { version, files, path, sha512, packages } = info
  assert(Array.isArray(files) && files.length && packages === undefined, 'Invalid desktop update files.')
  return createHash('sha256').update(JSON.stringify({ version, files, path, sha512 })).digest('hex')
}

/**
 * Verify before Electron selects an installer or starts a background transfer.
 * @param {string} repository
 * @param {object} info
 * @param {string} [platform]
 * @param {string} [publicKey]
 */
export function verifyDesktopFeed(repository, info, platform = runtimePlatform(), publicKey) {
  assert(typeof info.leonManifest === 'string', 'I need a signed desktop update.')
  const feed = verifyUpdateFeed(repository, JSON.parse(info.leonManifest), publicKey)
  assert(feed.manifest.version === info.version &&
    feed.manifest.desktopUpdates?.[platform] === desktopFeedDigest(info),
  'My desktop update does not match the signed release.')
  return feed
}

/**
 * Pins a release asset to its reviewed platform, version, size and checksum.
 */
export function selectRuntimeAsset(manifest, version, platform = runtimePlatform(), baseURL) {
  validateRuntimeVersion(version)
  assert(manifest?.schemaVersion === RUNTIME_SCHEMA_VERSION && manifest.version === version &&
    Array.isArray(manifest.assets), 'Runtime metadata does not match this release.')
  const matches = manifest.assets.filter((asset) => asset.platform === platform)
  assert(matches.length === 1, 'I do not have exactly one server archive for this platform.')
  const asset = matches[0]
  const expected = runtimeArchiveName(version, platform)
  assert(asset.name === expected && isSHA256(asset.sha256) &&
    Number.isSafeInteger(asset.bytes) && asset.bytes > 0 && asset.bytes <= MAXIMUM_EXTRACTED_BYTES,
  'The runtime archive metadata is incomplete.')
  const url = new URL(asset.name, baseURL)
  assert(url.protocol === 'https:' || url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname),
    'Runtime archives require HTTPS or a local verification server.')
  return { ...asset, version, url: url.href }
}

async function readRuntimeIdentity(root, expected) {
  const manifest = JSON.parse(await fs.readFile(path.join(root, RUNTIME_MANIFEST), 'utf8'))
  validateRuntimeVersion(manifest.version)
  assert(manifest.schemaVersion === RUNTIME_SCHEMA_VERSION && manifest.platform === (expected.platform ?? runtimePlatform()) &&
    (!expected.version || manifest.version === expected.version), 'The installed runtime is incompatible.')
  return manifest
}

/**
 * Retry the directory move while Windows still has a newly extracted DLL open.
 */
export async function publishDirectory(source, destination, signal) {
  for (let attempt = 0; ; attempt += 1) {
    signal?.throwIfAborted()
    try {
      await fs.rename(source, destination)
      return
    } catch (error) {
      if (!LOCK_ERRORS.has(error.code) || attempt >= LOCK_RETRIES) {
        throw error
      }
      await delay(RETRY_DELAY_MS * (attempt + 1), undefined, { signal })
    }
  }
}

// A locked temporary file must never hide the original installation failure.
// The existing version pruner can reclaim leftovers when the lock clears.
async function discardStaging(directory) {
  await fs.rm(directory, REMOVE_DIRECTORY).catch((error) => {
    console.warn('Could not remove temporary runtime files', error)
  })
}

/**
 * Share complete builds across versions without replacing a running executable.
 */
async function provisionBinaries(installation, root, pins, download, signal, onBinary) {
  const cache = path.resolve(installation, 'binaries')
  await fs.mkdir(cache, { recursive: true, mode: 0o700 })
  await fs.mkdir(path.join(root, RUNTIME_DIRECTORY), { recursive: true })

  for (const name of RUNTIME_BINARIES) {
    signal?.throwIfAborted()
    const { version, sha256 } = pins[name]
    assert(isSHA256(sha256), `Invalid checksum for ${name}`)
    const asset = runtimeBinary(name, version)
    const target = path.join(cache, sha256)

    if (!await fs.stat(target).catch(missingDirectory)) {
      const staging = await fs.mkdtemp(path.join(cache, PENDING_BINARY_PREFIX))
      try {
        const file = decodeURIComponent(path.posix.basename(asset.downloadURL))
        onBinary?.(name, 'running', file)
        const candidate = await stageRuntimeBinary({
          ...asset, staging, sha256, download, signal,
          onProgress: onBinary && ((progress) => onBinary(name, 'running', file, progress)),
          onDownloaded: () => onBinary?.(name, 'running')
        })
        signal?.throwIfAborted()
        await publishDirectory(candidate, target, signal)
      } finally {
        await discardStaging(staging)
      }
    }

    // Directory junctions preserve existing launcher paths without Windows symlink privileges.
    await fs.symlink(target, path.join(root, RUNTIME_DIRECTORY, name), process.platform === 'win32' ? 'junction' : 'dir')
    onBinary?.(name, 'complete')
  }
}

/**
 * Resolves only complete, compatible releases inside the managed version store.
 */
export async function readInstalledRuntime(root, expected = {}) {
  const manifest = await readRuntimeIdentity(root, expected)
  const paths = runtimePaths(root)
  const packageJSON = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'))
  assert(packageJSON.version === manifest.version, 'The runtime code and manifest versions disagree.')
  const binaries = manifest.binaries ? RUNTIME_BINARIES : ['node', 'pnpm']
  for (const file of [...binaries.map((name) => paths[name]), paths.setup, paths.entry, path.join(paths.frontend, 'index.html')]) {
    assert((await fs.stat(file)).isFile(), 'The server runtime is incomplete.')
  }
  return { ...paths, manifest }
}

/**
 * Keeps active selection outside immutable version directories and profile data.
 */
export async function currentRuntime(installation) {
  const active = JSON.parse(await fs.readFile(path.join(installation, 'active.json'), 'utf8'))
  const version = validateRuntimeVersion(active.version)
  return readInstalledRuntime(path.join(installation, 'versions', version), { version })
}

/**
 * Stages a checksum-verified archive without running source installs or builds.
 * The host supplies Leon's existing resumable downloader and receives byte progress.
 * @param {object} options
 * @param {string} options.installation
 * @param {{name: string, version: string, platform: string, bytes: number, sha256: string, url: string}} options.asset
 * @param {typeof import('../../bridges/runtime/nodejs/file-downloader').FileDownloader.downloadFile} options.download
 * @param {AbortSignal} [options.signal]
 * @param {(progress: import('../../bridges/runtime/nodejs/file-downloader').DownloadFileProgress) => void} [options.onProgress]
 * @param {(percent: number) => void} [options.onExtract]
 * @param {(stage: string) => void | Promise<void>} [options.onStage]
 * @param {(name: string, phase: 'running' | 'complete', file?: string, progress?: import('../../bridges/runtime/nodejs/file-downloader').DownloadFileProgress) => void} [options.onBinary]
 * @param {(phase: string, milliseconds: number) => void} [options.onTiming]
 */
export async function installRuntimeArchive({ installation, asset, download, signal, onProgress, onStage, onExtract, onBinary, onTiming }) {
  validateRuntimeVersion(asset.version)
  assert(asset.platform === runtimePlatform() && asset.name === runtimeArchiveName(asset.version, asset.platform),
    'The archive does not match this platform and version.')
  await fs.mkdir(installation, { recursive: true, mode: 0o700 })
  const unlock = await acquireRuntimeLock(path.join(installation, ARCHIVE_LOCK))
  try {
    return await stageArchive({ installation, asset, download, signal, onProgress, onStage, onExtract, onBinary, onTiming })
  } finally {
    await unlock()
  }
}

async function stageArchive({ installation, asset, download, signal, onProgress, onStage, onExtract, onBinary, onTiming }) {
  const destination = path.join(installation, 'versions', asset.version)
  const existing = await fs.stat(destination).catch((error) => {
    if (error.code !== 'ENOENT') {
      throw error
    }
    return null
  })
  if (existing) {
    const installed = await readInstalledRuntime(destination, { version: asset.version, platform: asset.platform })
    if (installed.manifest.archiveSHA256) {
      assert(installed.manifest.archiveSHA256 === asset.sha256, 'This runtime version was already installed from another archive.')
      return installed
    }
    // A crash during link restoration leaves an uncommitted directory. Only
    // inactive code may be discarded; profile data is outside this store.
    const active = await fs.readFile(path.join(installation, 'active.json'), 'utf8').then(JSON.parse).catch((error) => {
      if (error.code !== 'ENOENT') {
        throw error
      }
      return null
    })
    assert(active?.version !== asset.version, 'My active runtime is incomplete and needs repair.')
    await fs.rm(destination, REMOVE_DIRECTORY)
  }
  const cache = path.join(installation, 'downloads')
  await fs.mkdir(cache, { recursive: true, mode: 0o700 })
  const archive = path.join(cache, asset.name)
  await onStage?.('downloading')
  let started = performance.now()
  await download(asset.url, archive, { signal, cliProgress: false, skipExisting: false, onProgress })
  onTiming?.('Transferred archive', performance.now() - started)
  signal?.throwIfAborted()
  await onStage?.('verifying')
  started = performance.now()
  assert((await fs.stat(archive)).size === asset.bytes, 'The runtime archive size does not match its release.')
  const digest = createHash('sha256')
  for await (const chunk of createReadStream(archive)) {
    signal?.throwIfAborted()
    digest.update(chunk)
  }
  assert(digest.digest('hex') === asset.sha256, 'The runtime archive checksum does not match its release.')
  onTiming?.('Verified archive checksum', performance.now() - started)
  await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 })
  const staging = await fs.mkdtemp(`${destination}${PENDING_SUFFIX}`)
  try {
    await onStage?.('extracting')
    let bytes = 0
    let entries = 0
    // Track compressed bytes as tar consumes them, including large native libraries.
    // Wait for the final files to close before reporting completion.
    async function* contents() {
      const input = createReadStream(archive, { signal })
      let previous = -1
      for await (const chunk of input) {
        const percent = Math.min(99, Math.floor(input.bytesRead * 100 / asset.bytes))
        if (percent !== previous) {
          onExtract?.(percent)
          previous = percent
        }
        yield chunk
      }
    }

    started = performance.now()
    const prototype = process.platform === 'win32' && process.env.LEON_WINDOWS_EXTRACTOR_PROTOTYPE
    if (prototype) {
      const { runWindowsExtractor } = await import('../ci/windows-runtime-extractor/run.js')
      await runWindowsExtractor({
        executable: prototype,
        archive,
        destination: staging,
        bytes: MAXIMUM_EXTRACTED_BYTES,
        entries: MAXIMUM_ARCHIVE_ENTRIES,
        signal,
        onExtract
      })
    } else {
      await extract({
        input: contents(),
        cwd: staging,
        strict: true,
        preservePaths: false,
        chmod: true,
        filter(name, entry) {
          bytes += entry.size
          entries += 1
          const valid = bytes <= MAXIMUM_EXTRACTED_BYTES && entries <= MAXIMUM_ARCHIVE_ENTRIES &&
            !path.posix.isAbsolute(name) && !path.win32.isAbsolute(name) &&
            !name.split(/[\\/]/).includes('..') && ['File', 'Directory', 'Link', 'OldFile'].includes(entry.type)
          if (!valid) {
            throw new Error('The runtime archive contains an unsafe or oversized entry.')
          }
          return true
        }
      })
    }
    onTiming?.('Extracted archive', performance.now() - started)
    signal?.throwIfAborted()
    onExtract?.(100)
    const manifest = await readRuntimeIdentity(staging, asset)
    if (manifest.binaries) {
      await onStage?.('provisioning')
      started = performance.now()
      await provisionBinaries(installation, staging, manifest.binaries, download, signal, onBinary)
      onTiming?.('Provisioned binaries', performance.now() - started)
    }
    signal?.throwIfAborted()
    await readInstalledRuntime(staging, asset)
    // No live version is overwritten, including an executable locked by Windows.
    await publishDirectory(staging, destination, signal)
    try {
      started = performance.now()
      await restoreRuntimeLinks(destination, manifest)
      onTiming?.('Restored dependency links', performance.now() - started)
      await writeRuntimeJSON(path.join(destination, RUNTIME_MANIFEST), { ...manifest, archiveSHA256: asset.sha256 })
    } catch (error) {
      await discardStaging(destination)
      throw error
    }
    // Cache cleanup is independent of the committed runtime.
    await fs.rm(archive, { force: true }).catch((error) => {
      console.warn('Could not remove cached runtime archive', error)
    })
    return readInstalledRuntime(destination, { version: asset.version, platform: asset.platform })
  } finally {
    await discardStaging(staging)
  }
}

/**
 * Reclaims a stopped installer's lock while refusing a live process's work.
 * Hosts serialize launches before using this cross-process guard.
 */
export async function acquireRuntimeLock(file) {
  const owner = await fs.readFile(file, 'utf8').catch((error) => {
    if (error.code !== 'ENOENT') {
      throw error
    }
    return null
  })
  if (owner) {
    const pid = Number(owner)
    assert(Number.isSafeInteger(pid) && pid > 0, 'I could not validate the runtime installation lock.')
    try {
      process.kill(pid, 0)
    } catch (error) {
      if (error.code !== 'ESRCH') {
        throw error
      }
      await fs.rm(file)
    }
  }
  const lock = await fs.open(file, 'wx', 0o600)
  await lock.writeFile(String(process.pid))
  return async () => {
    await lock.close()
    await fs.rm(file, { force: true })
  }
}

/**
 * Changes only the runtime pointer; profile migrations keep their own receipts.
 */
export async function activateRuntime(installation, version) {
  await readInstalledRuntime(path.join(installation, 'versions', validateRuntimeVersion(version)), { version })
  const before = await fs.readFile(path.join(installation, 'active.json'), 'utf8').then(JSON.parse).catch((error) => {
    if (error.code === 'ENOENT') {
      return null
    }
    throw error
  })
  if (before?.version !== version) {
    await writeRuntimeJSON(path.join(installation, 'active.json'), { version, previous: before?.version ?? null })
  }
}

/**
 * Keeps application runtimes version-local while preserving profile and tool paths.
 */
export function runtimeEnvironment(runtime, installation, environment = process.env) {
  const pathKey = Object.keys(environment).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH'
  return { ...environment, LEON_HOME: environment.LEON_HOME,
    LEON_RUNTIME_HOME: installation, LEON_CODEBASE_PATH: runtime.root,
    LEON_NODE_PATH: runtime.node, LEON_PNPM_PATH: runtime.pnpm,
    LEON_PYTHON_PATH: runtime.python, LEON_UV_PATH: runtime.uv, LEON_JQ_PATH: runtime.jq,
    LEON_MANAGED_LAUNCHER: 'true', LEON_NODE_ENV: 'production', LEON_OPEN_BROWSER: 'false',
    LEON_PUBLIC_BUILD_COMMIT: runtime.manifest.buildCommit ?? '',
    npm_package_version: runtime.manifest.version,
    [pathKey]: [path.dirname(runtime.node), path.dirname(runtime.pnpm), environment[pathKey] ?? ''].join(path.delimiter) }
}

/**
 * Restores archive-owned dependency links after the version directory is final.
 */
export async function restoreRuntimeLinks(destination, manifest) {
  for (const link of manifest.links ?? []) {
    const origin = path.resolve(destination, link.target)
    const target = path.resolve(destination, link.path)
    assert(origin.startsWith(`${destination}${path.sep}`) && target.startsWith(`${destination}${path.sep}`) &&
      !path.win32.isAbsolute(link.path) && !path.win32.isAbsolute(link.target), 'A runtime link leaves its version directory.')
    await fs.mkdir(path.dirname(target), { recursive: true })
    if (link.directory) {
      await fs.symlink(process.platform === 'win32' ? origin : path.relative(path.dirname(target), origin), target,
        process.platform === 'win32' ? 'junction' : 'dir')
    } else {
      await fs.copyFile(origin, target)
    }
  }
}

/**
 * Bounds installed versions while retaining recovery and any running launcher.
 * Windows may retain locked versions until the owning process has exited.
 */
export async function pruneRuntimeVersions(installation, executables = [], preparedVersion) {
  // Never reclaim a download while another process is staging a candidate.
  const unlock = await acquireRuntimeLock(path.join(installation, ARCHIVE_LOCK)).catch((error) => {
    if (error.code !== 'EEXIST') {
      throw error
    }
    return null
  })
  if (!unlock) {
    return
  }
  try {
    await pruneInactiveVersions(installation, executables, preparedVersion)
  } finally {
    await unlock()
  }
}

async function pruneInactiveVersions(installation, executables, preparedVersion) {
  const active = JSON.parse(await fs.readFile(path.join(installation, 'active.json'), 'utf8'))
  const versions = path.join(installation, 'versions')
  const keep = new Set([active.version, active.previous, preparedVersion])
  for (const executable of executables.filter(Boolean)) {
    const relative = path.relative(versions, executable)
    if (!relative.startsWith('..') && !path.isAbsolute(relative)) {
      keep.add(relative.split(path.sep)[0])
    }
  }
  const manifests = []
  for (const entry of await fs.readdir(versions, { withFileTypes: true })) {
    // A killed installer may leave a staging folder with no manifest.
    const pending = entry.name.includes(PENDING_SUFFIX) && semver.valid(entry.name.split(PENDING_SUFFIX)[0])
    if (!entry.isDirectory() || (!pending && !semver.valid(entry.name))) {
      continue
    }
    if (keep.has(entry.name)) {
      manifests.push(JSON.parse(await fs.readFile(path.join(versions, entry.name, RUNTIME_MANIFEST), 'utf8')))
      continue
    }
    await fs.rm(path.join(versions, entry.name), { recursive: true, force: true }).catch((error) => {
      if (!LOCK_ERRORS.has(error.code)) {
        throw error
      }
    })
  }
  await pruneBinaries(installation, manifests, executables)
  // Partial downloads from failed or cancelled updates can be discarded once ready.
  await fs.rm(path.join(installation, 'downloads'), { recursive: true, force: true })
}

function missingDirectory(error) {
  if (error.code !== 'ENOENT') {
    throw error
  }
  return null
}

/**
 * Keep only the downloads referenced by retained server versions and live launchers.
 */
async function pruneBinaries(installation, manifests, executables) {
  const cache = path.join(installation, 'binaries')
  const keep = new Set(manifests.flatMap(({ binaries }) => Object.values(binaries ?? {}).map(({ sha256 }) => sha256)))
  for (const executable of executables.filter(Boolean)) {
    keep.add(path.relative(cache, executable).split(path.sep)[0])
  }
  const entries = await fs.readdir(cache, { withFileTypes: true }).catch(missingDirectory)
  for (const entry of entries ?? []) {
    if (entry.isDirectory() && (entry.name.startsWith(PENDING_BINARY_PREFIX) || isSHA256(entry.name) && !keep.has(entry.name))) {
      await fs.rm(path.join(cache, entry.name), { recursive: true, force: true })
    }
  }
}
