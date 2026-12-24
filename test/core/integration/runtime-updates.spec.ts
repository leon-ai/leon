import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'

import Fastify from 'fastify'
import { create } from 'tar'
import { updatesPlugin } from '@/core/http-server/api/updates'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { FileDownloader } from '@@/bridges/runtime/nodejs/file-downloader'
import { UpdateService } from '@/core/ota/update-service'
import { installRuntimeArchive, currentRuntime, activateRuntime, readInstalledRuntime, runtimeEnvironment, pruneRuntimeVersions } from '../../../scripts/distribution/runtime.js'
import { getUpdateStatePath } from '../../../scripts/update/paths.js'
import { createRuntimeArchive, runtimeFixtureHome } from '../../fixtures/runtime-update'
import { DESKTOP_CORE_PROTOCOL_VERSION } from '../../../bridges/runtime/contracts/distribution.js'
import { UpdatePhase } from '../../../bridges/runtime/contracts/updates'

let home: string
let installation: string
let archive: Awaited<ReturnType<typeof createRuntimeArchive>>
let api: http.Server
let origin: string
let downloadGate: Promise<void> | undefined
const download = FileDownloader.downloadFile.bind(FileDownloader)
const versions = ['2.0.0-alpha.0.1', '2.0.0-alpha.0.2'] as const

beforeEach(async () => {
  ({ home, installation } = await runtimeFixtureHome())
  downloadGate = undefined
  archive = await createRuntimeArchive(home, versions[0])
  api = http.createServer(async (request, response) => {
    await downloadGate
    const content = await fs.readFile(archive.archive)
    response.writeHead(200, { 'content-length': content.length })
    response.end(request.method === 'HEAD' ? undefined : content)
  })
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${(api.address() as { port: number }).port}`
})
afterEach(async () => {
  if (api?.listening) {
    api.closeAllConnections()
    await new Promise<void>((resolve) => api.close(() => resolve()))
  }
  await fs.rm(home, { recursive: true, force: true })
})

const install = async (): Promise<Awaited<ReturnType<typeof readInstalledRuntime>>> => {
  archive.asset.url = `${origin}/${archive.asset.name}`
  return installRuntimeArchive({ installation, asset: archive.asset, download })
}

it('installs a verified archive, restores dependency links and keeps profile files separate', async () => {
  const profile = path.join(home, 'profiles/owner/credential')
  await fs.mkdir(path.dirname(profile), { recursive: true })
  await fs.writeFile(profile, 'owner-private-data')
  const runtime = await install()
  await activateRuntime(installation, versions[0])
  expect((await currentRuntime(installation)).manifest.version).toBe(versions[0])
  expect(await fs.readFile(profile, 'utf8')).toBe('owner-private-data')
  expect((await fs.stat(path.join(runtime.root, 'node_modules/tar/package.json'))).isFile()).toBe(true)
  expect(await fs.stat(path.join(installation, 'downloads', archive.asset.name)).catch(() => null)).toBeNull()
  expect((await install()).root).toBe(runtime.root)
  archive.asset.sha256 = '0'.repeat(64)
  await expect(install()).rejects.toThrow('another archive')
})

it('reports extraction progress and publishes the runtime after a temporary directory lock', async () => {
  const destination = path.join(installation, 'versions', archive.asset.version)
  const rename = fs.rename
  let locked = true
  const progress: number[] = []
  const move = vi.spyOn(fs, 'rename').mockImplementation(async (source, target) => {
    if (locked && target === destination) {
      locked = false
      throw Object.assign(new Error('Directory is busy'), { code: 'EBUSY' })
    }
    await rename(source, target)
  })

  try {
    const runtime = await installRuntimeArchive({
      installation, asset: { ...archive.asset, url: origin + '/' + archive.asset.name },
      download, onExtract(percent) {
        progress.push(percent)
      }
    })
    expect(locked).toBe(false)
    expect(runtime.root).toBe(destination)
    expect(progress[0]).toBeLessThan(100)
    expect(progress.at(-1)).toBe(100)
    expect(progress).toEqual([...new Set(progress)].sort((a, b) => a - b))
  } finally {
    move.mockRestore()
  }
})

it('preserves the installation failure if cleanup cannot remove a locked file', async () => {
  const remove = fs.rm
  const cleanup = vi.spyOn(fs, 'rm').mockImplementation(async (folder, options) => {
    if (String(folder).includes('.pending-')) {
      throw Object.assign(new Error('Locked DLL'), { code: 'EBUSY' })
    }
    await remove(folder, options)
  })
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

  try {
    await expect(installRuntimeArchive({
      installation, asset: { ...archive.asset, url: origin + '/' + archive.asset.name },
      download, onStage(stage) {
        if (stage === 'extracting') {
          throw new Error('Extraction failed')
        }
      }
    })).rejects.toThrow('Extraction failed')
    expect(warning).toHaveBeenCalled()
  } finally {
    warning.mockRestore()
    cleanup.mockRestore()
  }
})

it('reuses verified dependencies and reclaims only versions no longer needed for rollback or a launcher', async () => {
  const pins: Record<string, { version: string, sha256: string }> = {}
  const sources = new Map<string, string>()
  const downloads: string[] = []
  const transfers = new Set<string>()
  const installed = new Set<string>()
  const addBinary = async (name: string, version: string): Promise<void> => {
    const folder = path.join(home, name, version)
    const executable = process.platform === 'win32' ? `${name}.exe` : ['python', 'node'].includes(name) ? `bin/${name}` : name
    const binary = path.join(folder, 'payload', executable)
    await fs.mkdir(path.dirname(binary), { recursive: true })
    await fs.writeFile(binary, `${name} ${version}`)
    const file = name === 'jq' ? binary : path.join(folder, 'payload.tar.gz')
    if (name !== 'jq') {
      await create({ cwd: folder, file, gzip: true }, ['payload'])
    }
    const sha256 = createHash('sha256').update(await fs.readFile(file)).digest('hex')
    sources.set(sha256, file)
    pins[name] = { sha256, version }
  }
  const stage = async (version: string): Promise<Awaited<ReturnType<typeof readInstalledRuntime>>> => {
    const release = await createRuntimeArchive(home, version, { binaries: pins })
    return installRuntimeArchive({
      installation, asset: { ...release.asset, url: release.archive },
      onBinary(name, phase, file) {
        expect(['running', 'complete']).toContain(phase)
        if (file) {
          transfers.add(name)
          expect(path.basename(file)).toBe(file)
        }
        if (phase === 'complete') {
          installed.add(name)
        }
      },
      download: (url, file, options) => {
        if (url.startsWith('https:')) {
          const source = sources.get(options?.sha256 ?? '')
          assert(source)
          downloads.push(source)
          return download(source, file, options)
        }
        return download(url, file, options)
      }
    })
  }

  for (const name of ['node', 'pnpm', 'python', 'uv', 'jq']) {
    await addBinary(name, name === 'python' ? '3.0.0+20260101' : '1.0.0')
  }
  const first = await stage('1.0.0')
  await activateRuntime(installation, first.manifest.version)
  expect(downloads).toHaveLength(5)
  expect(transfers).toEqual(new Set(Object.keys(pins)))
  expect(installed).toEqual(transfers)
  transfers.clear()
  installed.clear()
  const firstNode = await fs.realpath(first.node)
  await addBinary('node', '1.1.0')
  const second = await stage('1.1.0')
  expect(downloads).toHaveLength(6)
  expect(transfers).toEqual(new Set(['node']))
  expect(installed).toEqual(new Set(Object.keys(pins)))
  expect(await fs.realpath(second.python)).toBe(await fs.realpath(first.python))
  await activateRuntime(installation, second.manifest.version)
  await pruneRuntimeVersions(installation)
  expect(await fs.readFile(first.node, 'utf8')).toBe('node 1.0.0')

  await addBinary('jq', '1.2.0')
  const jq = sources.get(pins['jq'].sha256)!
  await fs.writeFile(jq, 'corrupt')
  await expect(stage('1.2.0')).rejects.toThrow('checksum')
  expect((await currentRuntime(installation)).root).toBe(second.root)
  await fs.writeFile(jq, 'jq 1.2.0')
  const third = await stage('1.3.0')
  await activateRuntime(installation, third.manifest.version)
  await pruneRuntimeVersions(installation, [first.node])
  expect(await fs.readFile(firstNode, 'utf8')).toBe('node 1.0.0')
  await pruneRuntimeVersions(installation)
  await expect(fs.access(firstNode)).rejects.toThrow()
  await expect(fs.access(first.root)).rejects.toThrow()
  expect(await fs.readFile(second.jq, 'utf8')).toBe('jq 1.0.0')
  expect(await fs.readFile(third.jq, 'utf8')).toBe('jq 1.2.0')
  expect(await fs.readdir(path.join(installation, 'binaries'))).toHaveLength(6)
})

it('rejects checksum failures before selecting a runtime', async () => {
  archive.asset.sha256 = '0'.repeat(64)
  await expect(install()).rejects.toThrow('checksum')
  await expect(fs.stat(path.join(installation, 'downloads', archive.asset.name))).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(fs.stat(path.join(installation, 'active.json'))).rejects.toThrow()
  await expect(fs.stat(path.join(installation, 'versions', versions[0]))).rejects.toThrow()
})

it('discards cancelled extraction and can install the same verified release again', async () => {
  const controller = new AbortController()
  archive.asset.url = `${origin}/${archive.asset.name}`

  await expect(installRuntimeArchive({
    installation,
    asset: archive.asset,
    download,
    signal: controller.signal,
    onStage(stage) {
      if (stage === 'extracting') {
        controller.abort()
      }
    }
  })).rejects.toThrow(/abort/i)

  expect(await fs.readdir(path.join(installation, 'versions'))).toEqual([])
  const request = vi.fn()
  api.on('request', request)
  expect((await install()).manifest.version).toBe(versions[0])
  expect(request).not.toHaveBeenCalled()
})

it('rejects dependency links outside a runtime without replacing profile data', async () => {
  const profile = path.join(home, 'profiles/owner/private')
  await fs.mkdir(path.dirname(profile), { recursive: true })
  await fs.writeFile(profile, 'keep my data')
  archive = await createRuntimeArchive(home, versions[1], { escape: true })
  await expect(install()).rejects.toThrow('leaves its version directory')
  expect(await fs.readFile(profile, 'utf8')).toBe('keep my data')
  await expect(fs.stat(path.join(installation, 'active.json'))).rejects.toThrow()
})

it.each([
  { scenario: 'waits for explicit restart after preparing dependencies', dependencyFailure: false },
  { scenario: 'keeps the active server running if dependency installation fails', dependencyFailure: true }
])('$scenario', async ({ dependencyFailure }) => {
  const initial = await install()
  await activateRuntime(installation, versions[0])
  archive = await createRuntimeArchive(home, versions[1], { dependencyFailure })
  const release = { tag_name: `v${versions[1]}`, name: 'A new server', published_at: new Date().toISOString(),
    policy: { server: { minimumSupportedVersion: versions[1] }, requiredUpdateReason: 'I need a server fix.' },
    body: 'Ready to use.', html_url: `${origin}/release`, draft: false, prerelease: true }
  const service = new UpdateService({ root: initial.root, home, runtimeHome: installation, managed: true,
    releases: async (): Promise<typeof release[]> => [release], runtimeAssets: async (): Promise<{ baseURL: string, manifest: unknown }> => ({ baseURL: `${origin}/`,
      manifest: { schemaVersion: 1, version: versions[1], assets: [archive.asset] } }) })
  const check = await service.check()
  expect(check.canInstall).toBe(true)
  const gate = Promise.withResolvers<void>()
  downloadGate = gate.promise
  const app = Fastify()
  await app.register(updatesPlugin, { apiVersion: 'v1', service })
  try {
    // A manual check can arrive while the startup check is starting the download.
    const request = { method: 'POST', url: '/api/v1/updates/check' } as const
    const [first, second] = await Promise.all([app.inject(request), app.inject(request)])

    for (const response of [first, second]) {
      expect(response.statusCode, response.body).toBe(200)
      expect(response.json().state.phase).toBe(UpdatePhase.Preparing)
    }
    expect(second.json().state.id).toBe(first.json().state.id)
    await expect.poll(async () => (await service.snapshot()).state?.phase).toBe(UpdatePhase.Preparing)
    await expect(service.schedule(release.tag_name, (await service.snapshot()).state!.id)).rejects.toThrow()
    await expect(fs.stat(path.join(installation, 'versions', versions[1]))).rejects.toThrow()
  } finally {
    gate.resolve()
    await app.close()
  }
  if (dependencyFailure) {
    await expect(service.waitUntilPrepared()).rejects.toThrow('could not prepare')
    const failed = (await service.snapshot()).state!
    expect(failed.phase).toBe(UpdatePhase.Failed)
    expect((await currentRuntime(installation)).root).toBe(initial.root)
    await expect(service.schedule(release.tag_name, failed.id)).rejects.toThrow()
    return
  }
  await service.waitUntilPrepared()
  const ready = (await service.snapshot()).state!
  expect(ready.phase).toBe(UpdatePhase.Ready)
  expect(ready.readyAt).toBeGreaterThan(0)
  const staged = path.join(installation, 'versions', ready.version)
  expect(await fs.readFile(path.join(staged, 'dependencies-ready'), 'utf8')).toBeTruthy()
  expect((await currentRuntime(installation)).root).toBe(initial.root)
  expect(ready.desktopProtocolVersion).toBe(DESKTOP_CORE_PROTOCOL_VERSION)
  expect(ready.requiredReason).toBe(release.policy.requiredUpdateReason)
  await service.downloadAvailable(check)
  expect((await service.snapshot()).state?.id).toBe(ready.id)
  await pruneRuntimeVersions(installation, [], ready.version)
  expect((await currentRuntime(installation)).manifest.version).toBe(versions[0])
  expect((await readInstalledRuntime(path.join(installation, 'versions', versions[1]))).manifest.version).toBe(versions[1])
  const state = JSON.parse(await fs.readFile(getUpdateStatePath(home, initial.root, installation), 'utf8'))
  expect(state.asset.sha256).toBe(archive.asset.sha256)
  expect(state.kind).toBe('runtime')
  expect((await service.schedule(release.tag_name, ready.id)).state?.phase).toBe(UpdatePhase.Scheduled)
})

it.skipIf(process.platform === 'win32')('restarts into a staged release through the launcher and completes its update receipt', async () => {
  const initial = await install()
  await activateRuntime(installation, versions[0])
  archive = await createRuntimeArchive(home, versions[1])
  await install()
  const portProbe = http.createServer()
  await new Promise<void>((resolve) => portProbe.listen(0, '127.0.0.1', resolve))
  const port = (portProbe.address() as { port: number }).port
  await new Promise<void>((resolve) => portProbe.close(() => resolve()))
  const statePath = getUpdateStatePath(home, initial.root, installation)
  await fs.mkdir(path.dirname(statePath), { recursive: true })
  const child = spawn(process.execPath, [path.join(initial.root, 'scripts/run-runtime.js')], {
    cwd: initial.root, env: { ...runtimeEnvironment(initial, installation, { ...process.env, LEON_HOME: home }),
      FIXTURE_PORT: String(port) }, stdio: ['ignore', 'ignore', 'pipe']
  })
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()))
  let diagnostics = ''
  child.stderr?.on('data', (chunk) => {
    diagnostics += chunk
  })
  const waitForVersion = async (version: string): Promise<void> => {
    const deadline = Date.now() + 10_000
    let result
    while (Date.now() < deadline && child.exitCode === null) {
      result = await fetch(`http://127.0.0.1:${port}`).then((response) => response.text()).catch(() => null)
      if (result === version) {
        return
      }
      await delay(25)
    }
    assert.equal(result, version, diagnostics)
  }
  try {
    await waitForVersion(versions[0])
    await fs.writeFile(statePath, JSON.stringify({ id: 'owner-update', kind: 'runtime', phase: UpdatePhase.Scheduled,
      version: versions[1], expectedVersion: versions[0], installation, root: initial.root,
      asset: archive.asset, profile: 'owner', error: null }))
    await fetch(`http://127.0.0.1:${port}/update`)
    await waitForVersion(versions[1])
    expect((await currentRuntime(installation)).manifest.version).toBe(versions[1])
    const state = JSON.parse(await fs.readFile(statePath, 'utf8'))
    expect(state.phase).toBe(UpdatePhase.Completed)
  } finally {
    child.kill('SIGTERM')
    await closed
  }
})

it.skipIf(process.platform === 'win32')('recovers the previous runtime when the selected candidate cannot become ready', async () => {
  const initial = await install()
  await activateRuntime(installation, versions[0])
  archive = await createRuntimeArchive(home, versions[1], { broken: true })
  const candidate = await install()
  const portProbe = http.createServer()
  await new Promise<void>((resolve) => portProbe.listen(0, '127.0.0.1', resolve))
  const port = (portProbe.address() as { port: number }).port
  await new Promise<void>((resolve) => portProbe.close(() => resolve()))
  const statePath = getUpdateStatePath(home, initial.root, installation)
  await fs.mkdir(path.dirname(statePath), { recursive: true })
  await fs.writeFile(statePath, JSON.stringify({ id: 'owner-update', kind: 'runtime', phase: UpdatePhase.Restarting,
    version: versions[1], expectedVersion: versions[0], installation, root: initial.root, asset: archive.asset, profile: 'owner', error: null }))
  await activateRuntime(installation, versions[1])
  const child = spawn(process.execPath, [path.join(initial.root, 'scripts/run-runtime.js')], {
    cwd: initial.root, env: { ...runtimeEnvironment(candidate, installation, { ...process.env, LEON_HOME: home }),
      FIXTURE_PORT: String(port) }, stdio: ['ignore', 'ignore', 'pipe']
  })
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()))
  let diagnostics = ''
  child.stderr?.on('data', (chunk) => {
    diagnostics += chunk
  })
  try {
    const deadline = Date.now() + 10_000
    let result
    while (Date.now() < deadline && child.exitCode === null) {
      result = await fetch(`http://127.0.0.1:${port}`).then((response) => response.text()).catch(() => null)
      if (result === versions[0]) {
        break
      }
      await delay(25)
    }
    assert.equal(result, versions[0], `The old runtime must answer after candidate startup fails: ${diagnostics}`)
    expect((await currentRuntime(installation)).manifest.version).toBe(versions[0])
    const state = JSON.parse(await fs.readFile(statePath, 'utf8'))
    expect(state.phase).toBe(UpdatePhase.Failed)
    expect(state.error).toContain('startup')
  } finally {
    child.kill('SIGTERM')
    await closed
  }
})
