import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { create } from 'tar'
import { RUNTIME_BINARIES, runtimeBinary, runtimeChecksum } from '../runtime/binaries.js'
import { copyRuntimeDependencies, runtimeDependencyLinks } from './dependencies.js'
import { RUNTIME_MANIFEST, RUNTIME_SCHEMA_VERSION, RUNTIME_RELEASE_ASSET, runtimeArchiveName, runtimePlatform } from './runtime.js'
import { DESKTOP_CORE_PROTOCOL_VERSION } from '../../bridges/runtime/contracts/distribution.js'

const execute = promisify(execFile)
const SOURCE_DIRECTORIES = ['bin', 'core', 'tools', 'skills', 'bridges', 'tcp_server', 'schemas']
const ROOT_FILES = ['LICENSE.md', 'README.md', '.env.sample', 'config.sample.yml', 'uv.toml', 'pnpm-workspace.yaml']

/**
 * Discover source by repository convention so new packages and renamed files
 * are included automatically. Only the packager needs the additional runtime assets.
 */
export async function listRuntimeSources(source, assets = []) {
  const patterns = [
    ':(glob)**/src/**', ':(glob)**/scripts/**', ':(glob)**/runtime/**',
    ':(glob)**/AGENTS.md', 'docs/reference', ':(exclude)apps/web-legacy'
  ]
  const revision = process.env.GITHUB_REPOSITORY === 'leon-ai/leon' &&
    (process.env.GITHUB_REF_TYPE === 'tag' || process.env.GITHUB_REF?.startsWith('refs/heads/release/'))
    ? process.env.GITHUB_SHA : undefined
  if (revision) {
    assert.equal((await execute('git', ['rev-parse', 'HEAD'], { cwd: source })).stdout.trim(), revision,
      'The server checkout must match the release commit')
    await execute('git', ['diff', '--quiet', revision, '--', ...patterns], { cwd: source })
  }

  const { stdout } = await execute('git', ['ls-files', '-z', '--', ...patterns, ...assets], {
    cwd: source, maxBuffer: 16 * 1_024 * 1_024
  })
  return { revision, files: stdout.split('\0').filter(Boolean) }
}

/**
 * Use the same architecture and version policy as source setup.
 */
async function runtimeBinaryPins(source, serverDist) {
  const { SystemHelper } = await import(pathToFileURL(path.join(serverDist, 'helpers/system-helper.js')).href)
  const { cpuArchitecture } = SystemHelper.getInformation()
  const platform = SystemHelper.getBinariesFolderName(cpuArchitecture)
  const pins = {}

  for (const name of RUNTIME_BINARIES) {
    const versions = JSON.parse(await fs.readFile(path.join(source, 'bin', name, 'versions.json'), 'utf8'))
    const version = versions[name]
    runtimeBinary(name, version)
    pins[name] = { version, sha256: runtimeChecksum(versions, platform) }
  }

  return pins
}

/**
 * Packages the exact built release and production dependencies on its native
 * build worker. It never reads owner profiles or bundles optional model caches.
 */
export async function buildRuntime({ source = process.cwd(), output, development } = {}) {
  const serverDist = development?.serverDist ?? path.join(source, 'server/dist')
  const webDist = development?.webDist ?? path.join(source, 'apps/web/dist')
  assert(output, 'Runtime output is required')
  const manifest = JSON.parse(await fs.readFile(path.join(source, 'package.json'), 'utf8'))
  const versions = JSON.parse(await fs.readFile(path.join(source, 'bin/node/versions.json'), 'utf8'))
  assert.equal(process.versions.node, versions.node, 'Build native dependencies with the pinned Node version')
  const platform = runtimePlatform()
  const staging = await fs.mkdtemp(path.join(path.resolve(output), '.runtime-build-'))
  const payload = path.join(staging, 'payload')
  try {
    const { revision, files } = await listRuntimeSources(source, [...SOURCE_DIRECTORIES, ...ROOT_FILES])
    if (development) {
      // Uncommitted runtime modules must work in local installs without staging changes in Git.
      const { stdout } = await execute('git', ['ls-files', '-z', '--others', '--exclude-standard', '--',
        'scripts/**/*.js', 'server/src/**/*.ts', 'bridges/runtime/**/*.ts', 'bridges/runtime/**/*.js'], { cwd: source })
      files.push(...stdout.split('\0').filter(Boolean))
    }
    await fs.mkdir(payload)
    await copyRuntimeDependencies(source, path.join(payload, 'node_modules'))
    await fs.writeFile(path.join(payload, 'package.json'), JSON.stringify({ ...manifest,
      scripts: {}, devDependencies: undefined, pnpm: undefined }, null, 2))
    for (const name of files) {
      const origin = path.join(source, name)
      const info = await fs.stat(origin).catch(() => null)
      if (!info?.isFile()) {
        continue
      }
      // Generated global defaults must come from samples, never local settings.
      if (name.startsWith('core/config/') && name.endsWith('.json') && !name.endsWith('.sample.json')) {
        continue
      }
      const destination = path.join(payload, name)
      await fs.mkdir(path.dirname(destination), { recursive: true })
      await fs.copyFile(origin, destination)
      if (name.startsWith('core/config/') && name.endsWith('.sample.json')) {
        await fs.copyFile(origin, destination.replace('.sample.json', '.json'))
      }
    }
    for (const generated of ['core/data', 'schemas']) {
      await fs.cp(path.join(source, generated), path.join(payload, generated), { recursive: true })
    }
    // Source skills and tools run against the shipped server JavaScript. Keep
    // their aliases available without the development-only tsconfig presets.
    const { compilerOptions } = JSON.parse(await fs.readFile(path.join(source, 'tsconfig.json'), 'utf8'))
    const serverModules = ['./server/dist/*']
    await fs.writeFile(path.join(payload, 'tsconfig.json'), JSON.stringify({
      compilerOptions: {
        ...compilerOptions,
        paths: {
          ...compilerOptions.paths,
          '@/*': serverModules,
          '@server/*': serverModules,
          '@@/server/src/*': serverModules
        }
      }
    }, null, 2))
    await fs.writeFile(path.join(payload, 'bridges/nodejs/tsconfig.json'), JSON.stringify({
      extends: '../../tsconfig.json'
    }, null, 2))
    // Tool dependency hooks load the TypeScript configs above during lock generation.
    const { lockReleaseDependencies } = await import(pathToFileURL(path.join(serverDist, 'scripts/setup/sync-source-dependencies.js')).href)
    const toolPackages = await lockReleaseDependencies(payload, files)
    await fs.cp(serverDist, path.join(payload, 'server/dist'), { recursive: true })
    await fs.cp(webDist, path.join(payload, 'apps/web/dist'), { recursive: true })
    // Source workers keep their bridge-owned dependencies, apart from the server's.
    await copyRuntimeDependencies(path.join(source, 'bridges/nodejs'), path.join(payload, 'bridges/nodejs/node_modules'))
    const binaries = await runtimeBinaryPins(payload, serverDist)
    const python = path.join(source, 'bridges/python/src/.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
    const packages = (await execute(python, ['-c', 'import sysconfig; print(sysconfig.get_path("purelib"))'])).stdout.trim()
    await fs.cp(packages, path.join(payload, 'runtime/python-bridge/site-packages'), { recursive: true })
    // Restore links as junctions on Windows; extracting symlinks needs privileges.
    const links = await runtimeDependencyLinks(payload)
    await fs.writeFile(path.join(payload, RUNTIME_MANIFEST), JSON.stringify({ schemaVersion: RUNTIME_SCHEMA_VERSION,
      version: manifest.version, platform, nodeVersion: versions.node, binaries, links, desktopProtocolVersion: DESKTOP_CORE_PROTOCOL_VERSION,
      ...(/^[a-f0-9]{40}$/.test(revision ?? '') ? { buildCommit: revision } : {}) }, null, 2))
    const name = runtimeArchiveName(manifest.version, platform)
    const archive = path.join(output, name)
    await create({
      file: archive,
      cwd: payload,
      // Keep the release archive format but skip compression for local setup.
      gzip: development ? { level: 0 } : true,
      portable: true,
      strict: true,
      filter: (_name, info) => 'isSymbolicLink' in info && !info.isSymbolicLink()
    }, await fs.readdir(payload))
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(archive)) {
      hash.update(chunk)
    }
    const asset = { platform, name, sha256: hash.digest('hex'), bytes: (await fs.stat(archive)).size }
    await fs.writeFile(path.join(output, RUNTIME_RELEASE_ASSET), JSON.stringify({ schemaVersion: RUNTIME_SCHEMA_VERSION,
      version: manifest.version, desktopProtocolVersion: DESKTOP_CORE_PROTOCOL_VERSION, assets: [asset], toolPackages }, null, 2))
    return asset
  } finally {
    await fs.rm(staging, { recursive: true, force: true })
  }
}

if (process.argv[1] && await fs.realpath(process.argv[1]) === await fs.realpath(fileURLToPath(import.meta.url))) {
  const output = path.resolve(process.argv[2])
  await fs.mkdir(output, { recursive: true })
  await buildRuntime({ output })
}
