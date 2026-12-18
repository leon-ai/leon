import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'

import Fastify, { type FastifyInstance } from 'fastify'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'

import { CONFIG_MANAGER } from '@/config'
import { VIBE_PACKS } from '@/core/ambient/vibe-packs'
import { webAppPlugin } from '@/core/http-server/web-app'
import { renderWebAppDocument } from '@/core/http-server/web-app-document'
import { PROFILE_AUTH_BOOTSTRAP_ID, type ProfileAuthentication } from '@/core/http-server/profile-auth-contract'
import { profileAuthRoutes } from '@/core/http-server/profile-auth-routes'
import { PROFILE_AUTH_COOKIE_NAME, PROFILE_TOKEN_ENV_NAME } from '@/core/profile-runtime/profile-auth'
import { getProfilePaths } from '@/core/profile-runtime/profile-paths'
import { LEON_PROFILE_NAME } from '@/leon-roots'
import { DESKTOP_CORE_PROTOCOL_VERSION } from '../../../bridges/runtime/contracts/distribution.js'

const fixture = vi.hoisted(() => ({ root: '', authEnabled: true, initialize: vi.fn() }))
const DOCUMENT = '<!doctype html><html><head><title>Leon</title></head><body><div id="root"></div></body></html>'
const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>'
const ICON_VERSION = createHash('sha256').update(ICON).digest('hex')
let app: FastifyInstance

vi.mock('@/constants', () => ({
  LEON_VERSION: '2.0.0',
  get CACHE_PATH(): string {
    return path.join(fixture.root, 'cache')
  },
  get IS_CLIENT_INTERFACE_AUTH_ENABLED(): boolean {
    return fixture.authEnabled
  }
}))
vi.mock('@/core/profile-runtime/initialize-profile-runtime', () => ({
  ensureActiveProfileRuntime: fixture.initialize
}))
vi.mock('@/core/profile-runtime/profile-paths', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/core/profile-runtime/profile-paths')>()

  return {
    ...actual,
    getProfilePaths: (name: string): ReturnType<typeof actual.getProfilePaths> =>
      actual.getProfilePaths(name, fixture.root)
  }
})

function readBootstrap(html: string): ProfileAuthentication {
  const start = html.indexOf(`id="${PROFILE_AUTH_BOOTSTRAP_ID}"`)
  expect(start).toBeGreaterThanOrEqual(0)
  const content = html.slice(html.indexOf('>', start) + 1, html.indexOf('</script>', start))

  return JSON.parse(content) as ProfileAuthentication
}

function cookie(profile: string): string {
  return `${PROFILE_AUTH_COOKIE_NAME}=${encodeURIComponent(`${profile}:${profile}-secret`)}`
}

beforeEach(async () => {
  fixture.root = await fs.mkdtemp(path.join(os.tmpdir(), 'leon-html-bootstrap-'))
  fixture.authEnabled = true
  const assets = path.join(fixture.root, 'web')
  await fs.mkdir(assets)
  await fs.writeFile(path.join(assets, 'index.html'), DOCUMENT)
  await fs.writeFile(path.join(assets, 'app.js'), 'export const ready = true')
  const icons = path.join(assets, 'img/file-icons')
  await fs.mkdir(path.join(icons, ICON_VERSION), { recursive: true })
  await fs.writeFile(path.join(icons, ICON_VERSION, 'example.svg'), ICON)
  await fs.writeFile(path.join(icons, 'example.svg'), ICON)
  await fs.mkdir(path.join(icons, 'draft'))
  await fs.writeFile(path.join(icons, 'draft', 'example.svg'), ICON)
  for (const name of ['alice', 'bob']) {
    const directory = path.join(fixture.root, name)
    await fs.mkdir(directory)
    await fs.writeFile(path.join(directory, '.env'), `${PROFILE_TOKEN_ENV_NAME}=${name}-secret\n`)
  }
  app = Fastify()
  await app.register(webAppPlugin, { root: assets })
  await app.register(profileAuthRoutes, { apiVersion: 'v1' })
  await app.ready()
})

it('serves the web app and its assets at the server root', async () => {
  const origin = await app.listen({ host: '127.0.0.1', port: 0 })
  const [document, asset] = await Promise.all([fetch(origin), fetch(`${origin}/app.js`)])

  expect(document.status).toBe(200)
  expect(readBootstrap(await document.text())).toEqual({ authenticated: false, profile_name: null })
  expect(await asset.text()).toBe('export const ready = true')
})

it.each([
  ['/web-app', '/'],
  ['/web-app/?workspace=one', '/?workspace=one'],
  ['/web-app/session/example?item=one%20two', '/session/example?item=one%20two'],
  ['/web-app//example.com', '/'],
  ['/web-app/api/v1/profile-auth', '/']
])('redirects an old bookmark %s within the web app', async (url, target) => {
  const response = await app.inject(url)

  expect(response.statusCode).toBe(302)
  expect(response.headers.location).toBe(target)
})

it.each(['/api', '/api/v1/missing', '/__desktop/missing', '/socket.io/'])(
  'keeps %s outside the web app fallback', async (url) => {
    const response = await app.inject(url)

    expect(response.statusCode).toBe(404)
    expect(response.body).not.toContain(PROFILE_AUTH_BOOTSTRAP_ID)
  }
)

afterEach(async () => {
  await app?.close()
  await fs.rm(fixture.root, { recursive: true, force: true })
})

it.each([
  '/', '/index.html', '/session/example',
  '/insights/sessions/example/turns/external.request'
])(
  'bootstraps %s from its validated cookie without initializing models', async (url) => {
    const response = await app.inject({ url, headers: { cookie: cookie('alice') } })
    expect(response.statusCode).toBe(200)
    expect(readBootstrap(response.body)).toEqual({ authenticated: true, profile_name: 'alice' })
    expect(response.headers['cache-control']).toBe('private, no-store')
    expect(response.headers['vary']).toContain('Cookie')
    expect(response.headers['etag']).toBeUndefined()
    expect(response.body).not.toContain('alice-secret')
    expect(fixture.initialize).not.toHaveBeenCalled()
    const probe = await app.inject({ url: '/api/v1/profile-auth', headers: { cookie: cookie('alice') } })
    expect(probe.json()).toMatchObject(readBootstrap(response.body))
    expect(probe.json()).toMatchObject({ version: '2.0.0', desktop_protocol_version: DESKTOP_CORE_PROTOCOL_VERSION })
  }
)

it('only opens first-run setup for the authenticated profile with unfinished onboarding', async () => {
  await fs.writeFile(getProfilePaths('alice').onboarding, '{}')
  for (const name of ['alice', 'bob']) {
    const headers = { cookie: cookie(name) }
    const page = await app.inject({ url: '/', headers })
    const auth = await app.inject({ url: '/api/v1/profile-auth', headers })

    expect(readBootstrap(page.body).onboarding).toBe(name === 'alice' ? true : undefined)
    expect(auth.json()).toMatchObject(readBootstrap(page.body))
    expect(auth.json().onboarding).toBe(readBootstrap(page.body).onboarding)
  }
})

it('advertises local desktop support only on a direct loopback connection with a display', async () => {
  const url = '/api/v1/profile-auth'
  const headers = { host: 'localhost:5366' }
  vi.stubEnv('DISPLAY', ':1')
  try {
    const local = await app.inject({ url, headers, remoteAddress: '127.0.0.1' })
    expect(local.json().local_desktop).toBe(true)
    const remote = await app.inject({ url, headers, remoteAddress: '192.0.2.1' })
    expect(remote.json().local_desktop).toBe(false)
    const proxy = await app.inject({ url, headers: { ...headers, 'x-forwarded-host': 'localhost' }, remoteAddress: '127.0.0.1' })
    expect(proxy.json().local_desktop).toBe(false)
    if (process.platform === 'linux') {
      vi.stubEnv('DISPLAY', '')
      vi.stubEnv('WAYLAND_DISPLAY', '')
      expect((await app.inject({ url, headers, remoteAddress: '127.0.0.1' })).json().local_desktop).toBe(false)
    }
  } finally {
    vi.unstubAllEnvs()
  }
})

it('does not reuse one profile document for another profile or conditional requests', async () => {
  await app.inject({ url: '/', headers: { cookie: cookie('alice') } })
  const response = await app.inject({
    url: '/', headers: { cookie: cookie('bob'), 'if-none-match': '"previous-document"' }
  })
  expect(response.statusCode).toBe(200)
  expect(readBootstrap(response.body)).toEqual({ authenticated: true, profile_name: 'bob' })
  expect(response.body).not.toContain('alice')
})

it('leaves missing or rejected credentials signed out', async () => {
  for (const value of ['', cookie('unknown'), `${PROFILE_AUTH_COOKIE_NAME}=alice%3Awrong`]) {
    const response = await app.inject({ url: '/', headers: { cookie: value } })
    expect(readBootstrap(response.body)).toEqual({ authenticated: false, profile_name: null })
  }
})

it('supports configured local access but does not ignore an explicitly invalid credential', async () => {
  fixture.authEnabled = false
  const local = await app.inject('/')
  expect(readBootstrap(local.body)).toEqual({ authenticated: true, profile_name: LEON_PROFILE_NAME })
  const invalid = await app.inject({ url: '/', headers: { cookie: cookie('unknown') } })
  expect(readBootstrap(invalid.body)).toEqual({ authenticated: false, profile_name: null })
})

it('escapes HTML delimiters while preserving the JSON identity exactly', () => {
  const auth = { authenticated: true, profile_name: '</script><script>alert("name")</script>' }
  const document = renderWebAppDocument(DOCUMENT, auth)
  expect(document).not.toContain(auth.profile_name)
  expect(readBootstrap(document)).toEqual(auth)
})

it('keeps assets independent of identity and does not turn missing assets into HTML', async () => {
  const asset = await app.inject('/app.js')
  expect(asset.statusCode).toBe(200)
  expect(asset.body).toBe('export const ready = true')
  expect(asset.body).not.toContain(PROFILE_AUTH_BOOTSTRAP_ID)
  expect((await app.inject('/missing.js')).statusCode).toBe(404)
})

it('caches content-versioned artwork without making mutable assets or private documents immutable', async () => {
  const url = `/img/file-icons/${ICON_VERSION}/example.svg`
  const icon = await app.inject({ url, headers: { cookie: cookie('alice') } })
  expect(icon.statusCode).toBe(200)
  expect(icon.body).toBe(ICON)
  expect(icon.headers['cache-control']).toBe('public, max-age=31536000, immutable')
  expect(icon.headers['content-type']).toContain('image/svg+xml')
  const conditional = await app.inject({ url, headers: { 'if-none-match': icon.headers['etag'] as string } })
  expect(conditional.statusCode).toBe(304)
  expect(conditional.headers['cache-control']).toBe(icon.headers['cache-control'])

  for (const mutable of ['/img/file-icons/example.svg', '/img/file-icons/draft/example.svg', '/app.js']) {
    const response = await app.inject(mutable)
    expect(response.statusCode).toBe(200)
    expect(response.headers['cache-control']).not.toContain('immutable')
  }
  const missing = await app.inject(`/img/file-icons/${ICON_VERSION}/missing.svg`)
  expect(missing.statusCode).toBe(404)
  expect(missing.headers['cache-control'] ?? '').not.toContain('immutable')
  expect((await app.inject('/')).headers['cache-control']).toBe('private, no-store')
  expect(fixture.initialize).not.toHaveBeenCalled()
})

it('serves one installed vibes pack to profiles sharing the same selection', async () => {
  const winter = VIBE_PACKS.find((pack) => pack.season === 'winter')!
  const url = '/img/vibes/scenes/selected/winter/clear/night.webp'
  const origin = await app.listen({ host: '127.0.0.1', port: 0 })

  for (const pack of VIBE_PACKS) {
    const directory = path.join(fixture.root, 'cache', 'vibes', pack.sha256, 'clear')
    await fs.mkdir(directory, { recursive: true })
    await fs.writeFile(path.join(directory, 'night.webp'), pack.sha256)
  }

  expect((await app.inject(url)).statusCode).toBe(401)
  await fs.writeFile(path.join(fixture.root, 'bob', 'config.yml'), `vibes_view: ${winter.viewPath}\n`)
  CONFIG_MANAGER.reload('bob')
  for (const name of ['alice', 'bob']) {
    const scene = await fetch(`${origin}${url}`, { headers: { cookie: cookie(name) } })

    expect(scene.status).toBe(200)
    expect(await scene.text()).toBe(winter.sha256)
    expect(scene.headers.get('content-type')).toBe('image/webp')
    expect(scene.headers.get('cache-control')).toContain('private')
  }
})

it('resolves each profile’s selected view and falls back for an unavailable season', async () => {
  const winter = VIBE_PACKS.find((pack) => pack.season === 'winter')!
  const extra = { ...winter, viewPath: 'cn/shenzhen/lianhua-hill-summit' }
  const selected = '/img/vibes/scenes/selected'
  VIBE_PACKS.push(extra)

  try {
    await fs.writeFile(path.join(fixture.root, 'bob', 'config.yml'), `vibes_view: ${extra.viewPath}\n`)
    CONFIG_MANAGER.reload('bob')

    for (const [profile, season, expected] of [
      ['alice', 'winter', winter.viewPath],
      ['bob', 'winter', extra.viewPath],
      ['bob', 'summer', winter.viewPath]
    ] as const) {
      const url = `${selected}/${season}/clear/night.webp`
      const response = await app.inject({ url, headers: { cookie: cookie(profile) } })

      expect(response.statusCode).toBe(302)
      const target = new URL(String(response.headers.location), `http://localhost${url}`)
      expect(target.pathname).toBe(`/img/vibes/scenes/${expected}/${season}/clear/night.webp`)
    }
  } finally {
    VIBE_PACKS.pop()
  }
})
