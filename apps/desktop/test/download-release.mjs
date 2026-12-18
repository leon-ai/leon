import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { app } from 'electron'
import updater from '../.generated/runtime/desktop-updater.mjs'
import { createDesktopUpdater } from '../.generated/src/updates.js'

// This entry point runs exclusively in a disposable Electron application.
// The delivered app never accepts a test key, test feed or injected scripts.
const root = app.getAppPath()
app.setPath('userData', root)
app.whenReady().then(async () => {
  const { extension, publicKey, url } = JSON.parse(await readFile(path.join(root, 'fixture.json'), 'utf8'))
  const engine = extension === '.deb' ? new updater.DebUpdater() : updater.autoUpdater
  engine.forceDevUpdateConfig = true
  engine.disableDifferentialDownload = true
  engine.setFeedURL({ provider: 'generic', url })
  const controller = createDesktopUpdater({ engine, currentVersion: app.getVersion(), publicKey })
  const downloaded = once(engine, 'update-downloaded', { signal: AbortSignal.timeout(90_000) })
  const [, [event]] = await Promise.all([controller.check(), downloaded])
  assert.equal(controller.state.phase, 'ready')
  assert.equal(path.extname(event.downloadedFile), extension)
  await writeFile(path.join(root, 'downloaded.txt'), event.downloadedFile)
  controller.close()
  app.exit(0)
}).catch((error) => {
  console.error(error)
  app.exit(1)
})
