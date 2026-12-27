import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createReadStream } from 'node:fs'
import { readFile, rename, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { once } from 'node:events'
import { Readable } from 'node:stream'

import { isLoopbackBackend, requestBackend, readBackendJSON } from './backend.js'
import { createFileStore } from './files.js'
import { assertCoreUpdateCompatibility, type PreparedUpdate } from './compatibility.js'
import contract from '../runtime/desktop-contract.mjs'
import { DESKTOP_BOOTSTRAP_META_NAME, DESKTOP_BOOTSTRAP_PATH, DESKTOP_BROWSER_USE_PATH, DESKTOP_COMPUTER_USE_PATH, DESKTOP_NOTIFICATION_PATH, DESKTOP_PERSONALIZATION_PATH, DESKTOP_PRIVACY_SETTINGS_PATH, DESKTOP_SIGN_IN_RETURN_PATH, DesktopComputerUseApproval, type DesktopComputerUseSetup } from '../../../bridges/runtime/contracts/desktop-client'
import { DESKTOP_SIGN_IN_HEADER } from '../../../bridges/runtime/contracts/desktop-sign-in.js'
import { MacComputerPermission } from '../../../bridges/runtime/contracts/device-execution'
import { TURN_CLIENT_OS_HEADER, TURN_CLIENT_TYPE_HEADER, TurnClientOS, TurnClientType } from '../../../bridges/runtime/contracts/turn-client'
import { isWebAppPath, webAppRedirect } from '../../../bridges/runtime/contracts/web-app-paths'
import { DESKTOP_LOOPBACK_HOST, DESKTOP_OAUTH_META_NAME, DESKTOP_OAUTH_PATH, isDesktopOAuthReturn } from '../../../bridges/runtime/contracts/oauth-popup'
import { createDesktopOAuth } from './oauth.js'
import { VIBE_SCENES_PATH } from '../../../server/src/core/ambient/vibe-catalog'
import type { Session } from 'electron'
import type { HostAPI, HostError, FileGrants } from './types.js'
import type { createDesktopState } from './state.js'

interface GatewayOptions {
  startupFrontend?: () => string | undefined
  frontend: string | (() => Promise<string>)
  backendOrigin?: string
  backendSession?: Session
  reportPath?: string | undefined
  onDiagnosticPaste?: (() => Promise<void>) | undefined
  onDiagnosticWindow?: ((action: 'status' | 'close' | 'activate' | 'quit' | 'resize' | 'hide' | 'hide-popup') => object) | undefined
  state?: Awaited<ReturnType<typeof createDesktopState>>
  bootstrap?: HostAPI
  desktopUpdates?: HostAPI
  preparedUpdate?: (id: string) => Promise<PreparedUpdate>
  bootstrapPhase?: () => string
  onPersonalization?: () => void
  onSignInReturn?: () => void
  signInScheme?: () => string | undefined
  notifications?: HostAPI
  openOAuthURL?: (url: string) => Promise<void>
  openPrivacySettings?: (url: string) => Promise<void>
  computerUse?: {
    turnHeaders: () => Promise<Record<string, string>>
    setup: () => Promise<DesktopComputerUseSetup | null>
    enable: (confirm: boolean) => Promise<boolean>
    enableBrowserAccess: (deviceId: string) => Promise<void>
  }
}
export interface Gateway {
  origin: string
  entry: string
  grantFiles: (paths: string[]) => Promise<FileGrants>
  close: () => void
}

const MAXIMUM_REQUEST_BYTES = 8 * 1_024 * 1_024
const SESSION_COOKIE = 'leon-desktop-session'
const FRONTEND_INDEX = 'index.html'
const MODEL_SIGN_IN_PATHS = new Set(['/api/v1/onboarding', '/api/v1/model-providers'])
const OWNER_TURN_PATH = /^\/api\/v1\/sessions\/[^/]+\/messages(?:\/[^/]+\/ui)?$/
const CLIENT_OS_BY_PLATFORM: Readonly<Partial<Record<NodeJS.Platform, TurnClientOS>>> = {
  darwin: TurnClientOS.MacOS,
  linux: TurnClientOS.Linux,
  win32: TurnClientOS.Windows
}
// Aurora's opaque Blob frames inherit this policy and additionally restrict
// their own resources. Only trusted bootstrap scripts receive the page nonce.
const CONTENT_SECURITY_POLICY = 'default-src \'self\'; script-src \'self\' blob: \'wasm-unsafe-eval\'; style-src \'self\' \'unsafe-inline\'; img-src \'self\' data: blob:; font-src \'self\' data:; media-src \'self\' blob:; worker-src \'self\' blob:; connect-src \'self\'; frame-src blob:; frame-ancestors \'none\'; object-src \'none\'; base-uri \'self\'; form-action \'self\''
const REQUEST_HEADERS = ['accept', 'content-type', 'range', 'if-none-match', 'if-modified-since', 'if-range', 'last-event-id']
const RESPONSE_HEADERS = ['content-security-policy', 'referrer-policy', 'x-frame-options', 'location', 'content-type', 'cache-control', 'content-disposition', 'etag', 'content-range', 'accept-ranges', 'last-modified']
const MIME_TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.wasm': 'application/wasm', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf',
  '.mp3': 'audio/mpeg', '.mp4': 'video/mp4' }

/**
 * Chromium needs a partial response even for bytes=0- to enable media seeking.
 * Return inclusive stream bounds only when the response needs a body.
 */
function prepareFileResponse(
  request: IncomingMessage,
  response: ServerResponse,
  size: number,
  headers: Record<string, string>
): { start: number, end: number } | undefined {
  const range = request.headers.range
  let start = 0
  let end = size - 1

  if (range !== undefined) {
    const parts = range.startsWith('bytes=') ? range.slice(6).split('-') : []
    const [first = '', last = ''] = parts
    const numeric = (value: string): boolean => {
      return [...value].every((character) => character >= '0' && character <= '9')
    }

    // A missing start requests the final bytes. A missing end reads to EOF.
    start = first ? Number(first) : Math.max(0, size - Number(last))
    end = first && last ? Math.min(Number(last), size - 1) : size - 1

    if (
      parts.length !== 2 || !numeric(first) || !numeric(last) ||
      !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end
    ) {
      response.writeHead(416, { 'content-range': `bytes */${size}` }).end()
      return
    }
  }

  response.writeHead(range ? 206 : 200, {
    ...headers,
    'content-length': end - start + 1,
    'accept-ranges': 'bytes',
    ...(range ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
  })

  if (request.method === 'HEAD' || !size) {
    response.end()
    return
  }

  return { start, end }
}

/**
 * Collects bounded upload bodies while leaving response streams unbuffered.
 */
async function readBody(request: IncomingMessage, maximumBytes = MAXIMUM_REQUEST_BYTES): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > maximumBytes) {
      throw Object.assign(new Error('Request body too large'), { status: 413 })
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

/**
 * Owns one loopback origin, private backend cookies and streamed API responses.
 */
export async function createGateway({ frontend, startupFrontend, backendOrigin, backendSession, reportPath, onDiagnosticPaste, onDiagnosticWindow, state, bootstrap, desktopUpdates, preparedUpdate,
  bootstrapPhase, onPersonalization, onSignInReturn, signInScheme, notifications, openOAuthURL, openPrivacySettings, computerUse }: GatewayOptions): Promise<Gateway> {
  if (typeof frontend !== 'function') {
    frontend = path.resolve(frontend)
  }
  const backend = new URL(backendOrigin ?? 'http://127.0.0.1')
  const vibeScenes = new URL(`/${VIBE_SCENES_PATH}/`, backend)
  if (!(backend.protocol === 'https:' || backend.protocol === 'http:' && isLoopbackBackend(backend)) ||
    backend.username || backend.password || backend.pathname !== '/' || backend.search || backend.hash) {
    throw new Error('LEON_DESKTOP_SERVER must be an HTTPS origin or loopback HTTP origin')
  }
  const windowActions = new Map([
    [DESKTOP_PERSONALIZATION_PATH, onPersonalization],
    [DESKTOP_SIGN_IN_RETURN_PATH, onSignInReturn]
  ])
  const token = randomUUID()
  const files = createFileStore()
  const oauth = openOAuthURL ? createDesktopOAuth(openOAuthURL) : undefined
  let documentFrontend: { root: string, phase: string | undefined } | undefined

  function cancellation(request: IncomingMessage, response: ServerResponse): { signal: AbortSignal, dispose: () => void } {
    const controller = new AbortController()
    const abort = (): void => controller.abort()
    request.once('aborted', abort)
    response.once('close', abort)

    return { signal: controller.signal, dispose(): void {
      request.off('aborted', abort)
      response.off('close', abort)
    } }
  }

  async function proxy(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    publicCompletion: boolean,
    redirectWithin?: URL
  ): Promise<void> {
    const target = new URL(backend)
    target.pathname = url.pathname
    target.search = url.search
    const headers: Record<string, string | string[]> = {}
    for (const name of REQUEST_HEADERS) {
      if (request.headers[name] !== undefined) {
        headers[name] = request.headers[name]
      }
    }
    if (request.method === 'POST' && OWNER_TURN_PATH.test(url.pathname)) {
      // The server may be remote, so label the turn using the native client's platform.
      headers[TURN_CLIENT_TYPE_HEADER] = TurnClientType.Desktop
      headers[TURN_CLIENT_OS_HEADER] = CLIENT_OS_BY_PLATFORM[process.platform] ?? TurnClientOS.Other
      Object.assign(headers, await computerUse?.turnHeaders())
    }
    if (request.method === 'POST' && MODEL_SIGN_IN_PATHS.has(url.pathname)) {
      const scheme = signInScheme?.()
      if (scheme) {
        headers[DESKTOP_SIGN_IN_HEADER] = scheme
      }
    }
    if (request.headers.origin) {
      headers['origin'] = backend.origin
    }
    const upload = request.method === 'POST' && url.pathname.endsWith('/attachments')
    const hasBody = Number(request.headers['content-length']) > 0 || request.headers['transfer-encoding'] !== undefined
    // Chromium's chunked upload mode needs a body. Commands such as stopping
    // a turn still need to reach the server when their POST has no payload.
    let body: Readable | undefined = hasBody && request.method !== 'GET' && request.method !== 'HEAD'
      ? request : undefined
    if (request.method === 'POST' && ['/api/v1/updates/prepare', '/api/v1/updates/apply'].includes(url.pathname)) {
      const bytes = await readBody(request, 4_096)
      const input = JSON.parse(bytes.toString())
      if (typeof input.tag !== 'string') {
        throw Object.assign(new Error('Invalid server update release'), { status: 400 })
      }
      try {
        const prepared = url.pathname === '/api/v1/updates/apply' && typeof input.id === 'string'
          ? await preparedUpdate?.(input.id) : undefined
        await assertCoreUpdateCompatibility(input.tag, prepared)
      } catch (error) {
        throw Object.assign(new Error(error instanceof Error ? error.message : 'I could not verify that the server is compatible.'), { status: 409 })
      }
      body = Readable.from([bytes])
    }
    const format = contract.formats.find((item) => item.mediaType === url.searchParams.get('media_type'))
    const maximumBytes = upload ? format?.maximumBytes ?? contract.maximumBytes : MAXIMUM_REQUEST_BYTES
    if (Number(request.headers['content-length']) > maximumBytes) {
      throw Object.assign(new Error('This file exceeds its attachment size limit.'), { status: 413 })
    }
    const active = cancellation(request, response)
    const upstream = requestBackend({ session: backendSession!, url: target,
      method: request.method ?? 'GET', headers, maximumBytes, signal: active.signal,
      ...(redirectWithin ? { redirectWithin } : {}),
      ...(publicCompletion ? { cookie: '' } : {}),
      ...(body ? { body } : {}) })
    try {
      const incoming = await upstream.response
      response.statusCode = incoming.statusCode
      for (const name of RESPONSE_HEADERS) {
        if (incoming.headers[name] !== undefined) {
          const value = incoming.headers[name]
          if (name === 'location') {
            const redirect = new URL(Array.isArray(value) ? value[0]! : value!, backend)
            response.setHeader(name, redirect.origin === backend.origin ? redirect.pathname + redirect.search + redirect.hash : value)
          } else {
            response.setHeader(name, value)
          }
        }
      }
      response.setHeader('x-content-type-options', 'nosniff')
      response.flushHeaders()
      await pipeline(incoming, response, { signal: active.signal })
    } finally {
      upstream.abort()
      active.dispose()
    }
  }

  async function nativeFile(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    const segments = url.pathname.slice(contract.filesPath.length).split('/')
    const id = segments[0]
    if (!id || segments.length > 2) {
      response.writeHead(404).end()
      return
    }
    if (request.method === 'DELETE' && segments.length === 1) {
      files.remove(id)
      response.writeHead(204).end()
      return
    }
    if (request.method === 'POST' && segments[1] === 'upload') {
      const input = JSON.parse((await readBody(request, 65_536)).toString())
      if (typeof input.sessionId !== 'string' || typeof input.profile !== 'string' ||
        input.uploadId !== id) {
        throw Object.assign(new Error('Invalid upload context'), { status: 400 })
      }
      const cookies = await backendSession!.cookies.get({ url: backend.href })
      const cookie = cookies.map((item) => `${item.name}=${item.value}`).join('; ')
      const authRequest = requestBackend({ session: backendSession!,
        url: new URL('/api/v1/profile-auth', backend), cookie })
      const auth = await readBackendJSON(await authRequest.response)
      if (!auth['authenticated'] || auth['profile_name'] !== input.profile) {
        throw Object.assign(new Error('This attachment belongs to another profile.'), { status: 409 })
      }
      const file = await files.open(id)
      const active = cancellation(request, response)
      const target = new URL(`/api/v1/sessions/${encodeURIComponent(input.sessionId)}/attachments`, backend)
      target.search = new URLSearchParams({ filename: file.name, media_type: file.mediaType, upload_id: id }).toString()
      response.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store',
        'x-content-type-options': 'nosniff' })
      response.flushHeaders()
      let nextProgress = 0
      let blocked = false
      response.on('drain', () => {
 blocked = false 
})
      const upstream = requestBackend({ session: backendSession!, url: target, method: 'POST', cookie,
        body: file.stream(), maximumBytes: file.size, signal: active.signal,
        headers: { 'content-type': 'application/octet-stream', origin: backend.origin },
        onProgress(loaded) {
          if (!blocked && (loaded === file.size || Date.now() >= nextProgress)) {
            nextProgress = Date.now() + 100
            blocked = !response.write(JSON.stringify({ type: 'progress', loaded }) + '\n')
          }
        } })
      try {
        const incoming = await upstream.response
        const result = await readBackendJSON(incoming)
        if (incoming.statusCode < 200 || incoming.statusCode >= 300 || !result['attachment']) {
          throw new Error(typeof result['message'] === 'string' ? result['message'] : 'I could not upload this file.')
        }
        await upstream.finished
        if (blocked) {
          await once(response, 'drain', { signal: active.signal })
        }
        response.end(JSON.stringify({ type: 'complete', attachment: result['attachment'] }) + '\n')
      } catch (error) {
        if (!response.destroyed) {
          response.end(JSON.stringify({ type: 'error', message: (error instanceof Error ? error.message : String(error)) }) + '\n')
        }
      } finally {
        upstream.abort()
        active.dispose()
      }
      return
    }
    if (!['GET', 'HEAD'].includes(request.method ?? 'GET') || segments.length !== 1) {
      response.writeHead(405).end()
      return
    }
    const file = await files.open(id)
    const range = prepareFileResponse(request, response, file.size, {
      'content-type': file.mediaType,
      'content-security-policy': 'sandbox; default-src \'none\'',
      'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(file.name)}`
    })

    if (!range) {
      await file.handle.close()
      return
    }

    await pipeline(file.stream(range), response)
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.headers.host !== origin.slice('http://'.length) ||
      request.headers.origin && request.headers.origin !== origin) {
      response.writeHead(403).end()
      return
    }
    const url = new URL(request.url ?? '/', origin)
    if (request.method === 'GET' && url.pathname === `/__desktop/${token}`) {
      response.writeHead(303, { location: '/',
        'set-cookie': `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict`,
        'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }).end()
      return
    }
    // A provider redirect may arrive without the Strict session cookie. The
    // completion page only sends a refresh signal and needs no backend session.
    const publicCompletion = request.method === 'GET' && url.origin === origin &&
      isDesktopOAuthReturn(url, 'v1', true)
    if (publicCompletion && oauth?.complete(url, response)) {
      return
    }
    if (!publicCompletion && !request.headers.cookie?.split(';').some((value) => value.trim() === `${SESSION_COOKIE}=${token}`)) {
      response.writeHead(401).end()
      return
    }
    if (reportPath && request.method === 'POST' && url.pathname === '/__desktop/test/paste') {
      await onDiagnosticPaste?.()
      response.writeHead(204).end()
      return
    }
    if (reportPath && onDiagnosticWindow && request.method === 'POST' && url.pathname === '/__desktop/test/window') {
      const { action } = JSON.parse((await readBody(request, 4_096)).toString())
      if (!['status', 'close', 'activate', 'quit', 'resize', 'hide', 'hide-popup'].includes(action)) {
        throw Object.assign(new Error('Invalid diagnostic window action'), { status: 400 })
      }
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      response.end(JSON.stringify(onDiagnosticWindow(action)))
      return
    }
    if (reportPath && request.method === 'POST' && url.pathname === '/__desktop/report') {
      const bytes = await readBody(request)
      JSON.parse(bytes.toString())
      const pending = `${reportPath}.pending`
      await writeFile(pending, bytes)
      await rename(pending, reportPath)
      response.writeHead(204).end()
      return
    }
    if (state && request.method === 'POST' && url.pathname === '/__desktop/preferences') {
      await state.update(JSON.parse((await readBody(request, 65_536)).toString()))
      response.writeHead(204).end()
      return
    }
    if (url.pathname.startsWith(contract.filesPath)) {
      await nativeFile(request, response, url)
      return
    }
    if (bootstrap && url.pathname.startsWith(DESKTOP_BOOTSTRAP_PATH)) {
      await bootstrap(request, response, url, readBody)
      return
    }
    if (url.pathname === DESKTOP_PRIVACY_SETTINGS_PATH) {
      if (!openPrivacySettings || request.method !== 'POST' || request.headers.origin !== origin) {
        response.writeHead(403).end()
        return
      }
      // Never pass a URL from a tool or the renderer to the system shell.
      const { permission } = JSON.parse((await readBody(request, 256)).toString())
      if (permission !== MacComputerPermission.Accessibility && permission !== MacComputerPermission.ScreenRecording) {
        response.writeHead(400).end()
        return
      }
      const pane = permission === MacComputerPermission.Accessibility ? 'Privacy_Accessibility' : 'Privacy_ScreenCapture'
      await openPrivacySettings('x-apple.systempreferences:com.apple.preference.security?' + pane)
      response.writeHead(204).end()
      return
    }
    if (computerUse && url.pathname === DESKTOP_BROWSER_USE_PATH) {
      if (request.method !== 'POST' || request.headers.origin !== origin) {
        response.writeHead(403).end()
        return
      }
      const { deviceId } = JSON.parse((await readBody(request, 256)).toString())
      if (typeof deviceId !== 'string' || !deviceId) {
        response.writeHead(400).end()
        return
      }
      await computerUse.enableBrowserAccess(deviceId)
      response.writeHead(204, { 'cache-control': 'no-store' }).end()
      return
    }
    if (computerUse && url.pathname === DESKTOP_COMPUTER_USE_PATH) {
      if (request.method === 'GET') {
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          .end(JSON.stringify(await computerUse.setup()))
        return
      }
      if (request.method !== 'POST' || request.headers.origin !== origin) {
        response.writeHead(403).end()
        return
      }
      const { approval } = JSON.parse((await readBody(request, 256)).toString())
      if (approval !== DesktopComputerUseApproval.Confirm &&
        (approval !== DesktopComputerUseApproval.Setup || !await computerUse.setup())) {
        response.writeHead(400).end()
        return
      }
      const enabled = await computerUse.enable(approval === DesktopComputerUseApproval.Confirm)
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        .end(JSON.stringify({ enabled }))
      return
    }
    if (desktopUpdates && url.pathname.startsWith(contract.updatesPath)) {
      await desktopUpdates(request, response, url, readBody)
      return
    }
    const windowAction = windowActions.get(url.pathname)
    if (windowAction) {
      if (request.method !== 'POST' || request.headers.origin !== origin) {
        response.writeHead(403).end()
        return
      }
      windowAction()
      response.writeHead(204).end()
      return
    }
    if (notifications && url.pathname === DESKTOP_NOTIFICATION_PATH) {
      await notifications(request, response, url, readBody)
      return
    }
    if (oauth && url.pathname === DESKTOP_OAUTH_PATH) {
      await oauth.authorize(request, response, url, readBody)
      return
    }
    // Seasonal packs live on the Leon server alongside the active profile.
    const isVibeScene = (request.method === 'GET' || request.method === 'HEAD') &&
      url.pathname.startsWith(vibeScenes.pathname)

    if (url.pathname.startsWith('/api/') || isVibeScene) {
      if (!backendOrigin || bootstrapPhase && bootstrapPhase() !== 'complete') {
        response.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify({ message: 'I’m preparing my server. Please wait for it to be ready.' }))
        return
      }
      await proxy(request, response, url, publicCompletion, isVibeScene ? vibeScenes : undefined)
      return
    }
    if (!['GET', 'HEAD'].includes(request.method ?? 'GET')) {
      response.writeHead(405).end()
      return
    }
    const redirect = webAppRedirect(url.pathname + url.search)
    if (redirect) {
      response.writeHead(302, { location: redirect }).end()
      return
    }
    if (!isWebAppPath(url.pathname)) {
      response.writeHead(404).end()
      return
    }
    const relative = decodeURIComponent(url.pathname.slice(1))
    const acceptsHTML = request.headers.accept?.includes('text/html')
    const destination = request.headers['sec-fetch-dest']
    const navigation = request.method === 'GET' && (
      destination === 'document' ||
      (destination === undefined && (!relative || relative === FRONTEND_INDEX || acceptsHTML))
    )

    // Keep serving the current page's assets until it navigates to the ready frontend.
    // A fast server may be ready before the startup window makes its first request.
    // Only the main window should load the selected server's web app.
    const startup = startupFrontend?.()
    const selected = !navigation && documentFrontend ? documentFrontend : {
      phase: startup ? 'startup' : bootstrapPhase?.(),
      root: path.resolve(startup ?? (typeof frontend === 'function' ? await frontend() : frontend))
    }
    const frontendRoot = selected.root
    let file = path.resolve(frontendRoot, relative || FRONTEND_INDEX)
    if (!file.startsWith(`${frontendRoot}${path.sep}`)) {
      response.writeHead(403).end()
      return
    }
    let info = await stat(file).catch(() => null)
    if (!info?.isFile() && acceptsHTML) {
      file = path.join(frontendRoot, FRONTEND_INDEX)
      info = await stat(file)
    }
    if (!info?.isFile()) {
      response.writeHead(404).end()
      return
    }
    if (path.basename(file) === FRONTEND_INDEX) {
      const phase = selected.phase === 'complete' ? 'complete' : 'pending'
      const startupAttribute = selected.phase === 'startup' ? ' data-startup' : ''
      const nonce = randomUUID()
      const policy = CONTENT_SECURITY_POLICY.replace('script-src ', `script-src 'nonce-${nonce}' `)
      const html = (await readFile(file, 'utf8')).replaceAll('<script ', `<script nonce="${nonce}" `)
        .replace('<head>', '<head>' + (state?.bootstrap(nonce) ?? '<meta name="leon-desktop" content="true">') +
        (oauth ? `<meta name="${DESKTOP_OAUTH_META_NAME}" content="true">` : '') +
        (desktopUpdates ? `<meta name="${contract.updatesMetaName}" content="true">` : '') +
        (selected.phase !== undefined ? `<meta name="${DESKTOP_BOOTSTRAP_META_NAME}" content="${phase}"${startupAttribute}>` : ''))
      if (navigation && !response.destroyed) {
        documentFrontend = selected
      }
      response.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store',
        'content-security-policy': policy, 'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer' }).end(request.method === 'HEAD' ? undefined : html)
      return
    }
    const range = prepareFileResponse(request, response, info.size, {
      'content-type': MIME_TYPES[path.extname(file)] ?? 'application/octet-stream',
      'content-security-policy': CONTENT_SECURITY_POLICY,
      'referrer-policy': 'no-referrer'
    })

    if (range) {
      await pipeline(createReadStream(file, range), response)
    }
  }

  const server = createServer((request, response) => {
    void handle(request, response).catch((error) => {
      if (!response.headersSent) {
        response.writeHead((error as HostError).status ?? 502, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ message: (error as HostError).status ? (error instanceof Error ? error.message : String(error)) : 'I could not complete the desktop request.' }))
      } else {
        response.destroy()
      }
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, DESKTOP_LOOPBACK_HOST, resolve)
  })
  const origin = `http://${DESKTOP_LOOPBACK_HOST}:${(server.address() as import('node:net').AddressInfo).port}`
  return { origin, grantFiles: (paths) => files.grant(paths), entry: `${origin}/__desktop/${token}`, close(): void {
    server.closeAllConnections()
    server.close()
  } }
}
