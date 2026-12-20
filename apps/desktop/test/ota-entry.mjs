// This entry point exists only in the two throwaway OTA packages. Keep all
// test settings inside those packages so a native relaunch needs no arguments.
import assert from 'node:assert/strict'
import path from 'node:path'
import { readFileSync } from 'node:fs'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { app, BrowserWindow } from 'electron'
import contract from '../runtime/desktop-contract.mjs'

const { home, origin, from, to, canUseSandbox } = JSON.parse(readFileSync(new URL('./ota.json', import.meta.url), 'utf8'))
const { appId, productName } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const dataHome = path.join(home, 'data')
const image = process.platform === 'linux' ? process.env.APPIMAGE : undefined
process.env.LEON_HOME = home
process.env.LEON_PROFILE = 'ota-check'
process.env.LEON_DESKTOP_SERVER = origin
process.env.LEON_DESKTOP_EPHEMERAL = '1'
process.env.CI = 'true'
process.env.XDG_DATA_HOME = dataHome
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
    if (version === from && state.phase !== 'ready') {
      continue
    }

    if (process.platform === 'linux') {
      assert.equal(app.commandLine.hasSwitch('no-sandbox'), !canUseSandbox, 'Chromium started in the wrong sandbox mode')

      if (canUseSandbox) {
        const renderer = await readFile(`/proc/${contents.getOSProcessId()}/status`, 'utf8')

        assert.match(renderer, /^Seccomp:\s+2$/m, 'The renderer must run under a seccomp filter')
        assert.match(renderer, /^NSpid:[ \t]+\d+[ \t]+\d+/m, 'The renderer must run in a nested PID namespace')
      }
    }

    if (image) {
      const id = `${appId}.appimage`
      const icon = path.join(dataHome, 'icons/hicolor/256x256/apps', `${id}.png`)
      const entry = await readFile(path.join(dataHome, 'applications', `${id}.desktop`), 'utf8')
      const fields = entry.split('\n')

      assert(fields.includes(`Name=${productName}`))
      assert(fields.includes(`StartupWMClass=${id}`))
      assert(fields.includes('NoDisplay=true'))
      assert(fields.includes(`TryExec=${image}`))
      assert(fields.includes(`Icon=${icon}`))
      assert((await readFile(icon)).length > 0)
    }

    if (version === from) {
      assert.equal(state.version, to)
      assert(!state.installed)
      await rm(path.join(home, 'sessions'), { force: true })
      await writeFile(receipt, JSON.stringify({ from: version, pid: process.pid, profile: app.getPath('userData'), image }))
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
    assert.equal(previous.image, image, 'An AppImage update must preserve the launcher path')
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
