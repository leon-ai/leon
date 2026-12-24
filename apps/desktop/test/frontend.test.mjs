import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

// Static requests use the actual gateway without forwarding through Electron.
const electron = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'electron') {
      return {
        url: 'data:text/javascript,export const net = undefined',
        shortCircuit: true
      }
    }

    return next(specifier, context)
  }
})
const { createGateway } = await import('../.generated/src/gateway.js').finally(() => electron.deregister())

async function fixtureFrontend(root, entry) {
  await mkdir(path.join(root, 'assets'), { recursive: true })
  await writeFile(path.join(root, 'index.html'),
    `<html><head><script type="module" src="/assets/${entry}.js"></script></head></html>`)
  await writeFile(path.join(root, 'assets', `${entry}.js`), `export default '${entry}'`)
}

test('a startup page retains its assets until navigation opens the ready frontend', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'leon-frontend-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const bundled = path.join(directory, 'bundled')
  const managed = path.join(directory, 'managed')
  await Promise.all([fixtureFrontend(bundled, 'setup-entry'), fixtureFrontend(managed, 'client-entry')])

  let phase = 'running'
  let startup
  const gateway = await createGateway({
    startupFrontend: () => startup,
    async frontend() {
      const root = phase === 'complete' ? managed : bundled

      // The server may become ready while the bundled document is being prepared.
      phase = 'complete'
      return root
    },
    bootstrapPhase: () => phase
  })
  t.after(() => gateway.close())

  const entry = await fetch(gateway.entry, { redirect: 'manual' })
  assert.equal(entry.status, 303)
  assert.equal(entry.headers.get('location'), '/')
  const cookie = entry.headers.getSetCookie()[0].split(';')[0]
  const navigation = { Accept: 'text/html', 'Sec-Fetch-Dest': 'document' }
  const request = (route, options = {}) => fetch(new URL(route, gateway.origin), {
    ...options,
    headers: { cookie, ...options.headers }
  })

  const bookmark = await request('/web-app/session/example?item=one', { redirect: 'manual' })
  assert.equal(bookmark.headers.get('location'), '/session/example?item=one')
  assert.equal((await request('/__desktop/missing', { headers: navigation })).status, 404)
  assert.equal((await request('/api/v1/profile-auth', { headers: navigation })).status, 503)

  const initial = await request('/', { headers: navigation }).then((response) => response.text())
  assert.match(initial, /\/assets\/setup-entry\.js/)
  assert.equal((await request('/', { method: 'HEAD' })).status, 200)
  const asset = await request('/assets/setup-entry.js')
  assert.equal(asset.status, 200)
  assert.equal(await asset.text(), 'export default \'setup-entry\'')
  assert.match(initial, /name="leon-desktop-bootstrap" content="pending"/)

  // A fast connection must still open the bundled view in the compact window.
  startup = bundled + path.sep
  const compact = await request('/', { headers: navigation }).then((response) => response.text())
  assert.match(compact, /\/assets\/setup-entry\.js/)
  assert.match(compact, /name="leon-desktop-bootstrap" content="pending" data-startup/)
  startup = undefined

  const reloaded = await request('/session/example', { headers: navigation }).then((response) => response.text())
  assert.match(reloaded, /\/assets\/client-entry\.js/)
  assert.match(reloaded, /name="leon-desktop-bootstrap" content="complete"/)
  const client = await request('/assets/client-entry.js')
  assert.equal(client.status, 200)
  assert.equal(await client.text(), 'export default \'client-entry\'')
})

test('Desktop serves seekable media from bundled assets and granted files', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'leon-media-'))
  const file = path.join(directory, 'track.mp3')
  const gateway = await createGateway({ frontend: directory })

  t.after(async () => {
    gateway.close()
    await rm(directory, { recursive: true, force: true })
  })

  await writeFile(file, '0123456789')
  const entry = await fetch(gateway.entry, { redirect: 'manual' })
  const cookie = entry.headers.getSetCookie()[0].split(';')[0]
  const { files } = await gateway.grantFiles([file])

  for (const route of ['/track.mp3', files[0].url]) {
    const url = new URL(route, gateway.origin)
    const request = (range) => fetch(url, { headers: { cookie, range } })
    const initial = await request('bytes=0-')

    assert.equal(initial.status, 206)
    assert.equal(initial.headers.get('accept-ranges'), 'bytes')
    assert.equal(initial.headers.get('content-range'), 'bytes 0-9/10')
    assert.equal(await initial.text(), '0123456789')

    const seek = await request('bytes=3-5')

    assert.equal(seek.status, 206)
    assert.equal(seek.headers.get('content-length'), '3')
    assert.equal(seek.headers.get('content-range'), 'bytes 3-5/10')
    assert.equal(await seek.text(), '345')

    const invalid = await request('bytes=10-')

    assert.equal(invalid.status, 416)
    assert.equal(invalid.headers.get('content-range'), 'bytes */10')
  }
})

test('only the local desktop session can open the two computer access panes', async (t) => {
  const opened = []
  const gateway = await createGateway({
    frontend: os.tmpdir(),
    openPrivacySettings: async (url) => {
      opened.push(url)
    }
  })
  t.after(() => gateway.close())

  const entry = await fetch(gateway.entry, { redirect: 'manual' })
  const cookie = entry.headers.getSetCookie()[0].split(';')[0]
  const headers = { cookie, origin: gateway.origin }
  const open = async (permission, requestHeaders = headers) => {
    const response = await fetch(new URL('/__desktop/privacy-settings', gateway.origin), {
      method: 'POST', headers: requestHeaders, body: JSON.stringify({ permission })
    })
    return response.status
  }

  assert.equal(await open('Accessibility', { cookie }), 403)
  assert.equal(await open('Accessibility', { origin: gateway.origin }), 401)
  assert.equal(await open('https://example.org/'), 400)
  assert.equal(await open('direct capture'), 400)
  assert.equal(await open('Accessibility'), 204)
  assert.equal(await open('Screen Recording'), 204)
  assert.deepEqual(opened, [
    'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
    'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'
  ])
})

test('only the local desktop session can bring back or expand the setup window', async (t) => {
  const actions = []
  const gateway = await createGateway({
    frontend: os.tmpdir(),
    onPersonalization: () => actions.push('personalization'),
    onSignInReturn: () => actions.push('sign-in-return')
  })
  t.after(() => gateway.close())

  const entry = await fetch(gateway.entry, { redirect: 'manual' })
  const cookie = entry.headers.getSetCookie()[0].split(';')[0]
  const headers = { cookie, origin: gateway.origin }

  for (const action of ['sign-in-return', 'personalization']) {
    const target = new URL('/__desktop/' + action, gateway.origin)

    assert.equal((await fetch(target, { method: 'POST', headers: { origin: gateway.origin } })).status, 401)
    assert.equal((await fetch(target, { method: 'POST', headers: { cookie } })).status, 403)
    assert.equal((await fetch(target, { headers })).status, 403)
    assert.equal((await fetch(target, { method: 'POST', headers })).status, 204)
    assert.deepEqual(actions.splice(0), [action])
  }
})
