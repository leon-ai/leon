// This entry point exists only in the two throwaway OTA packages. Keep all
// test settings inside those packages so a native relaunch needs no arguments.
import assert from 'node:assert/strict'
import path from 'node:path'
import { readFileSync } from 'node:fs'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { app, BrowserWindow } from 'electron'
import contract from '../runtime/desktop-contract.mjs'

const { home, origin, from, to } = JSON.parse(readFileSync(new URL('./ota.json', import.meta.url), 'utf8'))
process.env.LEON_HOME = home
process.env.LEON_PROFILE = 'ota-check'
process.env.LEON_DESKTOP_SERVER = origin
process.env.LEON_DESKTOP_EPHEMERAL = '1'
process.env.CI = 'true'
app.setPath('appData', home)

async function check() {
  const version = app.getVersion()
  const receipt = path.join(home, 'previous.json')
  const deadline = Date.now() + 120_000
  const endpoint = JSON.stringify(contract.updatesPath)

  if (version === from) {
    assert(!await readFile(receipt, 'utf8').catch(() => null), 'The installer returned to the old version')
  }

  while (Date.now() < deadline) {
    await delay(500)
    const contents = BrowserWindow.getAllWindows().find((window) => window.isVisible())?.webContents
    if (!contents || contents.isLoadingMainFrame()) {
      continue
    }
    // Use the same authenticated gateway as the cloud button. The splash
    // window can disappear while the main window is loading.
    const state = await contents.executeJavaScript(
      `fetch(${endpoint} + 'state').then(response => response.json())`
    ).catch(() => null)
    if (!state || !await readFile(path.join(home, 'sessions'), 'utf8').catch(() => null)) {
      continue
    }
    assert.equal(state.currentVersion, version)
    assert(state.supported, state.reason)
    assert.notEqual(state.phase, 'failed', state.error)
    if (version === from) {
      if (state.phase !== 'ready') {
        continue
      }
      assert.equal(state.version, to)
      assert(!state.installed)
      await rm(path.join(home, 'sessions'), { force: true })
      await writeFile(receipt, JSON.stringify({ from: version, pid: process.pid, profile: app.getPath('userData') }))
      await contents.executeJavaScript(`fetch(${endpoint} + 'install', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ version: ${JSON.stringify(to)} })
      }).then(response => response.status)`).then((status) => assert.equal(status, 202))
      return
    }

    const previous = JSON.parse(await readFile(receipt, 'utf8'))
    assert.equal(previous.from, from)
    assert.notEqual(previous.pid, process.pid)
    assert.equal(previous.profile, app.getPath('userData'))
    assert.equal(version, to)
    assert.equal(state.installed?.version, to)
    assert(state.installed.highlights)
    await writeFile(path.join(home, 'result.json'), JSON.stringify({ version, pid: process.pid }))
    app.quit()
    return
  }
  throw new Error('Timed out waiting for Desktop update state')
}

void import(new URL('./main.js', import.meta.url).href).then(check).catch(async (error) => {
  await writeFile(path.join(home, 'failure.txt'), String(error.stack ?? error))
  app.exit(1)
})
