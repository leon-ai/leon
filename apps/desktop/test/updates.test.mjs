import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { desktopFeedDigest, runtimePlatform, RUNTIME_SCHEMA_VERSION } from '../../../scripts/distribution/runtime.js'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import contract from '../.generated/runtime/bootstrap-contract.mjs'
import { DESKTOP_CORE_PROTOCOL_VERSION } from '../../../bridges/runtime/contracts/distribution.js'
import { assertCoreUpdateCompatibility } from '../.generated/src/compatibility.js'
import { installOnLaunch } from '../.generated/src/launch-updates.js'
import { test } from 'node:test'
import { createDesktopUpdater, desktopUpdatesAPI } from '../.generated/src/updates.js'

const keys = generateKeyPairSync('ed25519')
const publicKey = keys.publicKey.export({ format: 'pem', type: 'spki' })

function signedUpdate(version, desktopProtocolVersion = DESKTOP_CORE_PROTOCOL_VERSION) {
  const info = { version, files: [{ url: 'app.zip', sha512: 'verified' }] }
  const payload = {
    version, schemaVersion: RUNTIME_SCHEMA_VERSION, desktopProtocolVersion,
    release: { title: 'Release notes', date: '2026-12-01',
      notes: 'Native improvements.\n\n## Full changelog\n\n### Fixes\n\n- **Fixed startup.**' }, assets: [],
    desktopUpdates: { [runtimePlatform()]: desktopFeedDigest(info) }
  }
  const signature = sign(null, Buffer.from(JSON.stringify(payload)), keys.privateKey).toString('base64')
  return { ...info, leonManifest: JSON.stringify({ ...payload, signature }) }
}

class Engine extends EventEmitter {
  isUpdateSupported = ({ minimumSystemVersion }) => !minimumSystemVersion
  checks = 0
  installs = 0
  async checkForUpdates() {
    this.checks++
    this.emit('checking-for-update')
    this.emit('update-available', signedUpdate('0.1.1'))
    return { downloadPromise: this.downloadUpdate() }
  }
  async downloadUpdate() {
    this.emit('download-progress', { transferred: 32, total: 64 })
    this.emit('update-downloaded', { version: '0.1.1' })
  }
  quitAndInstall() {
    this.installs++
  }
}

test('pins a verified desktop download until an explicit matching restart, independently of the server', async () => {
  const engine = new Engine()
  const stoppedCore = false
  const updater = createDesktopUpdater({ engine, publicKey, currentVersion: '0.1.0', beforeInstall: () => {
    assert.equal(stoppedCore, false)
  } })
  try {
    assert.equal(engine.autoInstallOnAppQuit, false)
    await updater.check()
    assert.equal(updater.state.phase, 'ready')
    assert.throws(() => updater.download('0.1.2'))
    assert.equal(updater.state.phase, 'ready')
    await updater.check()
    assert.equal(engine.checks, 1)
    await assert.rejects(updater.install('0.1.2'))
    await updater.install('0.1.1')
    assert.equal(engine.installs, 1)
    assert.equal(stoppedCore, false)
  } finally {
    updater.close()
  }
  assert.equal(engine.listenerCount('error'), 0)
})

test('a rejected native replacement can reopen the old app after shutdown', async () => {
  const engine = new Engine()
  const failures = []
  const updater = createDesktopUpdater({
    engine, publicKey, currentVersion: '0.1.0',
    beforeInstall: async () => updater.close(),
    onInstallFailure: (error) => failures.push(error)
  })

  await updater.check()
  await updater.install('0.1.1')
  const rejection = new Error('Native signature rejected')
  engine.emit('error', rejection)
  assert.deepEqual(failures, [rejection])
  assert.equal(engine.listenerCount('error'), 0)
})

test('native downloads require both a main release and a supported OS', () => {
  const engine = new Engine()
  const updater = createDesktopUpdater({ engine, currentVersion: '2.0.0-alpha.0.33', publicKey })
  try {
    assert.equal(engine.allowDowngrade, false)
    const metadata = signedUpdate('2.0.0-alpha.1')
    assert.equal(engine.isUpdateSupported(metadata), true)
    assert.throws(() => engine.isUpdateSupported({ version: metadata.version }), /signed desktop update/)
    metadata.files[0].sha512 = 'changed'
    assert.throws(() => engine.isUpdateSupported(metadata), /signed release/)
    assert.equal(engine.isUpdateSupported({ version: '2.0.0-nightly.1' }), false)
    assert.equal(engine.isUpdateSupported({ ...signedUpdate('2.0.0'), minimumSystemVersion: '99' }), false)
  } finally {
    updater.close()
  }
})

test('a breaking server protocol needs the matching verified Desktop download and receipt', async (t) => {
  const version = contract.sourceVersion
  const tag = 'v' + version
  const protocol = DESKTOP_CORE_PROTOCOL_VERSION + 1
  const engine = new Engine()
  const updater = createDesktopUpdater({ engine, currentVersion: contract.minimumVersion, publicKey })
  t.after(() => updater.close())
  const server = { id: 'ready', tag, version, phase: 'ready', desktopProtocolVersion: protocol }
  const check = () => assertCoreUpdateCompatibility(tag, { id: server.id, server, updater })

  engine.emit('update-available', signedUpdate(version, protocol))
  await assert.rejects(check(), /compatible Leon server/)
  engine.emit('update-downloaded', { version })
  await check()
  server.desktopProtocolVersion++
  await assert.rejects(check(), /compatible Leon server/)
})

test('never installs a failed or mismatched desktop package', async () => {
  const engine = new Engine()
  engine.downloadUpdate = async () => {
    engine.emit('error', new Error('Signature verification failed'))
    throw new Error('Signature verification failed')
  }
  const updater = createDesktopUpdater({ engine, currentVersion: '0.1.0', publicKey })
  try {
    await updater.check()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(updater.state.phase, 'failed')
    await assert.rejects(updater.install('0.1.1'))
    assert.equal(engine.installs, 0)
    engine.emit('update-downloaded', { version: '0.1.2' })
    assert.equal(updater.state.phase, 'failed')
  } finally {
    updater.close()
  }
})

test('leaves unsigned local builds and externally managed installations without automatic writes', async () => {
  const updater = createDesktopUpdater({ currentVersion: '0.1.0', reason: 'Updates are unavailable.' })
  assert.equal(updater.state.supported, false)
  assert.throws(() => updater.check(), /unavailable/)
  await assert.rejects(updater.install('0.1.1'))
  updater.close()
})

test('relaunches Desktop once after the requested local server update succeeds', async () => {
  const controller = createDesktopUpdater({ currentVersion: '0.1.0' })
  const receipt = { id: 'verified', phase: 'installing' }
  let restarts = 0
  const api = desktopUpdatesAPI(controller, async () => receipt, () => {
    restarts++
  })
  const response = new EventEmitter()
  response.writeHead = () => response
  response.end = () => response.emit('finish')
  const restart = (id) => api({ method: 'POST' }, response, new URL('http://localhost/relaunch'),
    async () => Buffer.from(JSON.stringify({ id })))

  await assert.rejects(restart(receipt.id), { status: 409 })
  receipt.phase = 'completed'
  await assert.rejects(restart('stale'), { status: 409 })
  assert.equal(restarts, 0)
  await restart(receipt.id)
  await assert.rejects(restart(receipt.id), { status: 409 })
  assert.equal(restarts, 1)
  controller.close()
})

test('restores only a cached, reverified package and reports notes only after installing its version', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'leon-desktop-update-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const receiptFile = path.join(directory, 'receipt.json')
  const launch = (currentVersion, engine = new Engine()) => {
    const updater = createDesktopUpdater({ engine, currentVersion, receiptFile, publicKey })
    t.after(() => updater.close())
    return updater
  }
  const first = launch('0.1.0')
  assert.equal(first.state.installed, undefined)
  assert.equal(first.preparedVersion, null)
  await first.check()
  assert.equal(launch('0.1.1').state.installed, undefined)
  const downloaded = launch('0.1.0')
  assert.equal(await downloaded.restore(), false)
  assert.ok(downloaded.state.readyAt > 0)

  const cached = new Engine()
  cached.downloadUpdate = async () => {
    cached.emit('update-downloaded', { version: '0.1.1' })
  }
  const next = launch('0.1.0', cached)
  assert.equal(await next.restore(), true)
  assert.equal(next.state.readyAt, downloaded.state.readyAt)
  await next.install(next.preparedVersion)
  assert.equal(cached.installs, 1)
  assert.equal(launch('0.1.0').state.installed, undefined)
  assert.equal(launch('0.1.0').preparedVersion, null)
  const { installed } = launch('0.1.1').state
  assert.equal(installed.highlights, 'Native improvements.')
  assert.equal(installed.date, '2026-12-01')
  assert.equal(installed.changelog.fixes, '- **Fixed startup.**')
  assert.equal(launch('0.1.2').state.installed, undefined)
})

test('rejects a forged required update even if the native download completes', async () => {
  const engine = new Engine()
  const updater = createDesktopUpdater({ engine, currentVersion: '0.1.0' })
  engine.emit('update-available', { version: '0.1.1', leonManifest: JSON.stringify({ signature: 'invalid' }) })
  engine.emit('update-downloaded', { version: '0.1.1' })
  assert.equal(updater.state.phase, 'failed')
  await assert.rejects(updater.install('0.1.1'))
  updater.close()
})

test('cold launch checks for idle and waits for the exact server receipt before replacing Desktop', async (t) => {
  const version = contract.sourceVersion
  const launchedAt = Date.now()
  const prepared = { id: 'prepared', tag: 'v' + version, phase: 'ready', version,
    readyAt: launchedAt - 1, desktopProtocolVersion: DESKTOP_CORE_PROTOCOL_VERSION }
  let snapshot = { state: null, busy: false }
  const applications = []
  const phases = []
  let outcome = 'completed'
  const host = createServer(async (request, response) => {
    if (request.headers.authorization !== 'Bearer fixture') {
      response.writeHead(401).end()
      return
    }
    if (request.method === 'POST' && request.url === '/api/v1/updates/apply') {
      let body = ''
      for await (const chunk of request) {
        body += chunk
      }
      applications.push(JSON.parse(body))
      response.writeHead(202).end(JSON.stringify({ state: { ...prepared, phase: 'scheduled' } }))
      snapshot.state = { ...prepared, phase: outcome }
      return
    }
    response.end(JSON.stringify(snapshot))
  })
  await new Promise((resolve) => host.listen(0, '127.0.0.1', resolve))
  t.after(() => host.close())
  let supportedProtocol = DESKTOP_CORE_PROTOCOL_VERSION
  const launch = (job, native = version) => installOnLaunch({
    server: 'http://127.0.0.1:' + host.address().port, credential: 'fixture',
    updater: {
      preparedVersion: native, restore: async () => true,
      supportsPreparedServer: (target, protocol) => target === native && protocol === supportedProtocol
    },
    prepared: job, readReceipt: async () => snapshot.state,
    launchedAt, signal: AbortSignal.timeout(5_000), status: ({ phase }) => phases.push(phase)
  })
  assert.equal(await launch(null), version)
  snapshot = { state: prepared, busy: true }
  assert.equal(await launch(prepared), undefined)
  assert.equal(await launch(null), undefined)
  snapshot.busy = false
  assert.equal(await launch({ ...prepared, requiredReason: 'I need a fix.' }), undefined)
  assert.equal(await launch({ ...prepared, readyAt: launchedAt }), undefined)
  assert.equal(await launch({ ...prepared, desktopProtocolVersion: DESKTOP_CORE_PROTOCOL_VERSION + 1 }), undefined)
  assert.equal(await launch({ ...prepared, id: 'stale' }), undefined)
  assert.equal(await launch(prepared, '0.1.2'), undefined)
  assert.deepEqual(applications, [])
  assert.deepEqual(phases, [])
  assert.equal(await launch(prepared), version)
  assert.deepEqual(phases, ['scheduled', 'completed'])
  assert.deepEqual(applications, [{ id: prepared.id, tag: prepared.tag }])
  snapshot.state = prepared
  assert.equal(await launch(prepared, null), undefined)
  assert.equal(applications.length, 2)
  snapshot.state = prepared
  outcome = 'failed'
  assert.equal(await launch(prepared), undefined)
  assert.equal(applications.length, 3)
  assert.equal(phases.at(-1), 'failed')

  outcome = 'completed'
  prepared.desktopProtocolVersion++
  snapshot.state = prepared
  assert.equal(await launch(prepared), undefined)
  supportedProtocol = prepared.desktopProtocolVersion
  assert.equal(await launch(prepared), version)
  assert.equal(applications.length, 4)
})
