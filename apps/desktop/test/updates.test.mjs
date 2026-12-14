import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { createDesktopUpdater, desktopUpdatesAPI } from '../.generated/src/updates.js'

class Engine extends EventEmitter {
  isUpdateSupported = ({ minimumSystemVersion }) => !minimumSystemVersion
  checks = 0
  installs = 0
  async checkForUpdates() {
    this.checks++
    this.emit('checking-for-update')
    this.emit('update-available', { version: '0.1.1', releaseNotes: 'Native improvements.' })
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
  const updater = createDesktopUpdater({ engine, currentVersion: '0.1.0', beforeInstall: () => {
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

test('native downloads require both a main release and a supported OS', () => {
  const engine = new Engine()
  const updater = createDesktopUpdater({ engine, currentVersion: '2.0.0-alpha.0.33' })
  try {
    assert.equal(engine.allowDowngrade, false)
    assert.equal(engine.isUpdateSupported({ version: '2.0.0-alpha.1' }), true)
    assert.equal(engine.isUpdateSupported({ version: '2.0.0-nightly.1' }), false)
    assert.equal(engine.isUpdateSupported({ version: '2.0.0', minimumSystemVersion: '99' }), false)
  } finally {
    updater.close()
  }
})

test('never installs a failed or mismatched desktop package', async () => {
  const engine = new Engine()
  engine.downloadUpdate = async () => {
    engine.emit('error', new Error('Signature verification failed'))
    throw new Error('Signature verification failed')
  }
  const updater = createDesktopUpdater({ engine, currentVersion: '0.1.0' })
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
