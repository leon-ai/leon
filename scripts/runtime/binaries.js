import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

export const RUNTIME_BINARIES = ['node', 'pnpm', 'python', 'uv', 'jq']
const DEFAULT_LEON_HOME_DIRNAME = '.leon'
const execute = promisify(execFile)
const TARGETS = { darwin: 'apple-darwin', linux: 'unknown-linux-gnu', win32: 'pc-windows-msvc' }
const VERSION = /^\d+\.\d+\.\d+(?:\+\d+)?$/
const SHA256_PATTERN = /^[a-f0-9]{64}$/i

/**
 * Resolve the home before TypeScript path aliases are available.
 */
export function resolveLeonHomePath() {
  const configuredLeonHome = String(process.env['LEON_HOME'] || '').trim()

  return configuredLeonHome
    ? path.resolve(configuredLeonHome)
    : path.join(os.homedir(), DEFAULT_LEON_HOME_DIRNAME)
}

/**
 * Only a complete digest can identify a download or name a cache directory.
 */
export function isSHA256(value) {
  return typeof value === 'string' && SHA256_PATTERN.test(value)
}

/**
 * Resolve the executable relative to the installed binary directory.
 */
export function runtimeExecutable(name, platform = process.platform) {
  if (platform === 'win32') {
    return `${name}.exe`
  }

  return ['node', 'python'].includes(name) ? path.join('bin', name) : name
}

/**
 * Source setup and prebuilt installations use identical upstream artifacts.
 */
export function runtimeBinary(name, version, platform = process.platform, arch = process.arch) {
  assert(RUNTIME_BINARIES.includes(name) && Object.hasOwn(TARGETS, platform) && ['arm64', 'x64'].includes(arch),
    'Unsupported runtime binary or platform')
  assert(typeof version === 'string' && VERSION.test(version), 'Invalid runtime binary version')
  const windows = platform === 'win32'
  const extension = windows ? 'zip' : 'tar.gz'
  const triple = `${arch === 'arm64' ? 'aarch64' : 'x86_64'}-${TARGETS[platform]}`
  const jqPlatform = windows ? 'windows' : platform === 'darwin' ? 'macos' : 'linux'
  const urls = {
    node: `https://nodejs.org/dist/v${version}/node-v${version}-${windows ? 'win' : platform}-${arch}.${windows ? 'zip' : 'tar.xz'}`,
    pnpm: `https://github.com/pnpm/pnpm/releases/download/v${version}/pnpm-${platform}-${arch}.${extension}`,
    // Preserve the build separator through proxies that decode a literal plus as a space.
    python: `https://github.com/astral-sh/python-build-standalone/releases/download/${version.split('+')[1]}/cpython-${encodeURIComponent(version)}-${triple}-install_only.tar.gz`,
    uv: `https://releases.astral.sh/github/uv/releases/download/${version}/uv-${triple}.${extension}`,
    jq: `https://github.com/jqlang/jq/releases/download/jq-${version}/jq-${jqPlatform}-${arch === 'arm64' ? arch : 'amd64'}${windows ? '.exe' : ''}`
  }
  const executable = runtimeExecutable(name, platform)

  return { downloadURL: urls[name], executable, archiveFileName: name === 'jq' ? null : path.posix.basename(urls[name]) }
}

/**
 * Select the pinned digest for a platform and optional asset variant.
 */
export function runtimeChecksum(versions, platform, variant = undefined) {
  const assets = versions?.binaries?.[platform]
  const { sha256 } = (variant === undefined ? assets : assets?.[variant]) ?? {}

  if (!isSHA256(sha256)) {
    const asset = variant === undefined ? platform : `${platform}/${variant}`
    throw new Error(`Missing or invalid SHA-256 for managed runtime asset: ${asset}`)
  }

  return sha256.toLowerCase()
}

/**
 * Prepare a verified executable in private staging. The caller owns activation
 * and cleanup so source installs can roll back and OTA can reuse cached builds.
 */
export async function stageRuntimeBinary({
  staging, downloadURL, archiveFileName, executable, sha256, download, signal,
  cliProgress = false, onDownloaded, onProgress
}) {
  const extracted = path.join(staging, 'extracted')
  const file = archiveFileName ? path.join(staging, archiveFileName) : path.resolve(extracted, executable)

  assert(path.resolve(extracted, executable).startsWith(path.resolve(extracted) + path.sep),
    'Runtime files must stay within their installation')
  if (archiveFileName) {
    assert(path.basename(archiveFileName) === archiveFileName, 'Expected a runtime archive filename')
    await fs.mkdir(extracted)
  } else {
    await fs.mkdir(path.dirname(file), { recursive: true })
  }

  try {
    await download(downloadURL, file, { signal, sha256, cliProgress, onProgress, parallelStreams: 3, skipExisting: false })
  } catch (error) {
    throw Object.assign(error, { setupReason: 'download' })
  }
  signal?.throwIfAborted()
  onDownloaded?.()

  let candidate = extracted
  if (archiveFileName) {
    // Native tar also handles the Windows zip builds. Keep sibling files and links intact.
    try {
      await execute('tar', ['-xf', file, '-C', extracted], { windowsHide: true, signal })
    } catch (error) {
      throw Object.assign(error, { setupReason: 'archive_extraction' })
    }
    const entries = await fs.readdir(extracted, { withFileTypes: true })
    if (entries.length === 1 && entries[0].isDirectory() && entries[0].name !== executable.split(path.sep)[0]) {
      candidate = path.join(extracted, entries[0].name)
    }
  }

  const binary = path.join(candidate, executable)
  try {
    assert((await fs.stat(binary)).isFile(), `Missing executable: ${executable}`)
  } catch (error) {
    throw Object.assign(error, { setupReason: 'archive_verification' })
  }
  if (process.platform !== 'win32') {
    await fs.chmod(binary, 0o755)
  }

  return candidate
}
