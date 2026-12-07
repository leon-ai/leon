import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { ServerResponse } from 'node:http'

import { build, preview, type PreviewServer } from 'vite'
import { renderWebAppDocument } from '../../../server/src/core/http-server/web-app-document'

const testHome = await fs.mkdtemp(path.join(os.tmpdir(), 'leon-ui-e2e-'))
const profileName = 'ui-tests'
const profilePath = path.join(testHome, 'profiles', profileName)
const port = Number(process.env['WEB_APP_TEST_PORT'])
let server: PreviewServer | undefined
let closing = false
const streams = new Map<string, ServerResponse>()
const uploads = new Map<string, { received: number, complete?: () => void }>()
const MAXIMUM_TEST_EVENT_CHARACTERS = 1_048_576
const MAXIMUM_TEST_UPLOAD_BYTES = 2 * 1_024 * 1_024
const MAXIMUM_STARTUP_JAVASCRIPT_BYTES = 600_000

async function cleanup(): Promise<void> {
  if (closing) {
    return
  }
  closing = true
  if (server && 'closeAllConnections' in server.httpServer) {
    server.httpServer.closeAllConnections()
  }
  await server?.close()
  streams.clear()
  uploads.clear()
  // Only the directory returned by mkdtemp belongs to this test process.
  await fs.rm(testHome, { recursive: true, force: true })
}

process.once('SIGTERM', () => {
  void cleanup().finally(() => process.exit(0))
})
process.once('SIGINT', () => {
  void cleanup().finally(() => process.exit(0))
})

try {
  // Establish isolation before Vite evaluates Leon's environment-derived paths.
  process.env['LEON_HOME'] = testHome
  process.env['LEON_PROFILE'] = profileName
  await fs.mkdir(profilePath, { recursive: true })
  await fs.writeFile(path.join(profilePath, 'config.yml'), 'server:\n  host: http://127.0.0.1\n  port: 1\n')
  const configFile = 'apps/web/vite.config.ts'
  const outDir = path.join(testHome, 'web-dist')
  let chunkSizeLimit = 0
  await build({
    configFile, build: { outDir }, plugins: [{
      name: 'verify-ui-bundle-boundaries',
      configResolved(config): void {
        chunkSizeLimit = config.build.chunkSizeWarningLimit * 1_000
      },
      generateBundle(_options, bundle): void {
        const outputs = Object.values(bundle)
        const chunks = outputs.filter((entry) => entry.type === 'chunk')
        const byName = new Map(chunks.map((chunk) => [chunk.fileName, chunk]))
        const initial = new Set<string>()
        const pending = chunks.filter((chunk) => chunk.isEntry).map((chunk) => chunk.fileName)
        while (pending.length) {
          const fileName = pending.pop()!
          if (initial.has(fileName)) {
            continue
          }
          initial.add(fileName)
          pending.push(...(byName.get(fileName)?.imports ?? []))
        }
        const startupBytes = chunks.reduce((total, chunk) =>
          total + (initial.has(chunk.fileName) ? Buffer.byteLength(chunk.code) : 0), 0)
        if (startupBytes > MAXIMUM_STARTUP_JAVASCRIPT_BYTES) {
          this.error(`Startup JavaScript exceeds its budget: ${startupBytes} bytes`)
        }
        for (const output of outputs) {
          const source = output.type === 'chunk' ? output.code : output.source
          if (output.fileName.endsWith('.js') && Buffer.byteLength(source) > chunkSizeLimit) {
            this.error(`JavaScript chunk exceeds the configured budget: ${output.fileName}`)
          }
        }
        for (const chunk of chunks) {
          if (initial.has(chunk.fileName) && chunk.moduleIds.some((id) =>
            id.endsWith('/search-sessions-dialog/search-sessions-dialog.tsx') ||
            id.endsWith('/weather-layer/weather-layer.tsx') ||
            id.endsWith('/icon/rare-icon-morphs.ts'))) {
            this.error(`Optional interaction code must stay outside startup: ${chunk.fileName}`)
          }
          if (chunk.moduleIds.some((id) => id.includes('/test/web-app/previews/'))) {
            this.error(`Design previews must stay outside the production build: ${chunk.fileName}`)
          }
          if (initial.has(chunk.fileName) && chunk.moduleIds.some((id) =>
            id.includes('/@pierre/') || id.includes('/@shikijs/') || id.includes('/shiki/') ||
            id.includes('/pele/') || id.includes('/dompurify/') || id.includes('/katex/') ||
            id.includes('/streamdown/') || id.includes('/marked/') || id.includes('/unified/') ||
            id.includes('/@json-render/') || id.includes('virtual:aurora-') ||
            id.includes('/components/aurora-answer/generated/'))) {
            this.error(`Rendering engines must stay outside the startup graph: ${chunk.fileName}`)
          }
        }
      }
    }]
  })
  server = await preview({
    configFile,
    base: '/web-app/',
    build: { outDir },
    preview: { host: '127.0.0.1', port, strictPort: true },
    plugins: [{
      name: 'isolated-ui-test-transport',
      configurePreviewServer: (previewServer): void => {
        previewServer.middlewares.use((request, response, next) => {
          const requestPath = request.url?.split('?')[0] ?? ''
          // Browser fixtures serve a local image for installed scenes in each theme.
          if (requestPath.startsWith('/web-app/img/vibes/scenes/') && requestPath.endsWith('.webp')) {
            const fallback = requestPath.endsWith('.light.webp') ? 'fallback.light.webp' : 'fallback.webp'
            request.url = `/web-app/img/vibes/${fallback}`
            next()
            return
          }
          const bootstrap = request.headers['x-ui-bootstrap']
          if (bootstrap && requestPath.startsWith('/web-app/') &&
            (!path.extname(requestPath) || requestPath.endsWith('/index.html'))) {
            // Controlled fixture identity exercises the production HTML serializer.
            const authenticated = bootstrap === 'authenticated'
            void fs.readFile(path.join(outDir, 'index.html'), 'utf8').then((html) => {
              response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'private, no-store' })
              response.end(renderWebAppDocument(html, {
                authenticated, profile_name: authenticated ? profileName : null
              }))
            }, next)
            return
          }
          if (request.url?.startsWith('/api/v1/sessions/events')) {
            // Keep the native EventSource alive without replacing browser APIs.
            response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
            response.write(': connected\n\n')
            const streamId = new URL(request.url, 'http://localhost').searchParams.get('ui_stream')
            if (streamId) {
              streams.set(streamId, response)
              response.once('close', () => {
                if (streams.get(streamId) === response) {
                  streams.delete(streamId)
                }
              })
            }
            return
          }
          if (request.method === 'POST' && requestPath.startsWith('/__ui/events/')) {
            const target = streams.get(requestPath.split('/').at(-1) ?? '')
            if (!target) {
              response.writeHead(409).end()
              return
            }
            let body = ''
            request.on('data', (chunk: Buffer) => {
              body += chunk.toString()
              if (body.length > MAXIMUM_TEST_EVENT_CHARACTERS) {
                request.destroy()
              }
            })
            request.on('end', () => {
              for (const event of JSON.parse(body) as unknown[]) {
                target.write(`data: ${JSON.stringify(event)}\n\n`)
              }
              response.writeHead(204).end()
            })
            return
          }
          if (requestPath.startsWith('/__ui/uploads/')) {
            const id = requestPath.split('/')[3]!
            if (request.method === 'GET') {
              response.writeHead(200, { 'Content-Type': 'application/json' })
              response.end(JSON.stringify({ received: uploads.get(id)?.received ?? 0, ready: Boolean(uploads.get(id)?.complete) }))
              return
            }
            if (requestPath.endsWith('/complete')) {
              const upload = uploads.get(id)
              if (!upload?.complete) {
                response.writeHead(409).end()
                return
              }
              upload.complete()
              response.writeHead(204).end()
              return
            }
            // A real HTTP sink keeps native browser upload events observable.
            // Tests explicitly release validation acknowledgement after transfer.
            const state: { received: number, complete?: () => void } = { received: 0 }
            uploads.set(id, state)
            response.once('close', () => uploads.delete(id))
            request.on('data', (chunk: Buffer) => {
              state.received += chunk.length
              if (state.received > MAXIMUM_TEST_UPLOAD_BYTES) {
                request.destroy()
              }
            })
            request.on('end', () => {
              state.complete = (): void => {
                const params = new URL(request.url!, 'http://localhost').searchParams
                const sessionId = params.get('session_id')!
                response.writeHead(201, { 'Content-Type': 'application/json' })
                response.end(JSON.stringify({ attachment: {
                  id, session_id: sessionId, filename: params.get('filename'), mime_type: params.get('media_type'),
                  size_bytes: state.received, created_at: Date.now(), source: 'owner-attachment',
                  url: `/api/v1/artifacts/${sessionId}/${id}`
                } }))
              }
            })
            return
          }
          if (request.url?.startsWith('/api/')) {
            // Unhandled test requests must never reach an owner's server.
            response.writeHead(500, { 'Content-Type': 'application/json' })
            response.end(JSON.stringify({ message: 'No UI fixture handles this request.' }))
            return
          }
          next()
        })
      }
    }]
  })
} catch (error) {
  await cleanup()
  throw error
}
