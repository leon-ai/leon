import fs from 'node:fs/promises'
import path from 'node:path'

import type { FastifyPluginAsync, FastifyRequest, FastifyReply } from 'fastify'
import fastifyStatic from '@fastify/static'

import { isWebAppPath, PREVIOUS_WEB_APP_PATH, webAppRedirect } from '@@/bridges/runtime/contracts/web-app-paths'
import { CONFIG_MANAGER } from '@/config'
import { PROFILE_VIBE_VIEW, VIBE_SCENES_PATH, VIBE_SOLAR_PHASES, VIBE_WEATHER_CONDITIONS } from '@/core/ambient/vibe-catalog'
import { prepareVibeView, selectVibePack, VIBE_PACKS } from '@/core/ambient/vibe-packs'

import { readProfileAuthentication } from './profile-auth-routes'
import { renderWebAppDocument } from './web-app-document'

const sceneFiles = new Set<string>(VIBE_SOLAR_PHASES.flatMap((phase) => [
  `${phase}.webp`, `${phase}.light.webp`
]))
const sceneWeather = new Set<string>(VIBE_WEATHER_CONDITIONS)
const FILE_ICON_VERSION_PATTERN = /^[a-f0-9]{64}$/
const IMMUTABLE_CACHE_MAXIMUM_AGE_SECONDS = 31_536_000

/**
 * Serves cacheable static assets separately from private, request-specific HTML.
 * Identity validation does not start models or other profile runtime services.
 */
export const webAppPlugin: FastifyPluginAsync<{ root: string }> = async (app, { root }) => {
  async function sendDocument(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const auth = readProfileAuthentication(request, { includeOnboarding: true })
    const html = await fs.readFile(path.join(root, 'index.html'), 'utf8')
    await reply
      .header('Cache-Control', 'private, no-store')
      .header('Vary', 'Cookie, Authorization, X-Leon-Profile-Token')
      .type('text/html')
      .send(renderWebAppDocument(html, auth))
  }

  interface SceneParams {
    country?: string
    locality?: string
    view?: string
    season: string
    weather: string
    file: string
  }

  async function sendScene(
    request: FastifyRequest<{ Params: SceneParams }>,
    reply: FastifyReply
  ): Promise<void> {
    const { country, locality, view, season, weather, file } = request.params
    if (!sceneWeather.has(weather) || !sceneFiles.has(file)) {
      return await reply.code(404).send()
    }

    const { profile_name: profileName } = readProfileAuthentication(request)
    reply.header('Vary', 'Cookie, Authorization, X-Leon-Profile-Token')
    if (!profileName) {
      return await reply.code(401).send()
    }

    const viewPath = [country, locality, view].join('/')
    const pack = view === undefined
      ? selectVibePack(CONFIG_MANAGER.getConfig(profileName).vibes_view, season)
      : VIBE_PACKS.find((candidate) => candidate.viewPath === viewPath && candidate.season === season)

    if (!pack) {
      return await reply.code(404).send()
    }

    // Use a canonical URL for cache validation when different profiles select different views.
    if (view === undefined) {
      return await reply.header('Cache-Control', 'private, no-store').redirect(
        `../../../${pack.viewPath}/${season}/${weather}/${file}`
      )
    }

    try {
      const directory = await prepareVibeView(pack)

      return await reply.header('Cache-Control', 'private, no-cache')
        .sendFile(`${weather}/${file}`, directory, { cacheControl: false })
    } catch {
      return await reply.header('Cache-Control', 'no-store').code(503).send()
    }
  }

  app.get(`/${VIBE_SCENES_PATH}/${PROFILE_VIBE_VIEW}/:season/:weather/:file`, sendScene)
  app.get(`/${VIBE_SCENES_PATH}/:country/:locality/:view/:season/:weather/:file`, sendScene)

  await app.register(fastifyStatic, {
    root, index: false,
    setHeaders(reply, filePath): void {
      const directory = path.dirname(filePath)
      // Only content-versioned artwork is immutable. Ordinary public files
      // and profile-specific documents must retain their existing cache policy.
      if (path.dirname(directory) === path.join(root, 'img/file-icons') &&
        FILE_ICON_VERSION_PATTERN.test(path.basename(directory)) && path.extname(filePath) === '.svg') {
        reply.header('Cache-Control', `public, max-age=${IMMUTABLE_CACHE_MAXIMUM_AGE_SECONDS}, immutable`)
      }
    }
  })
  for (const route of [PREVIOUS_WEB_APP_PATH, `${PREVIOUS_WEB_APP_PATH}/*`]) {
    app.get(route, (request, reply) => {
      return reply.redirect(webAppRedirect(request.url) ?? '/')
    })
  }
  app.get('/', sendDocument)
  app.get('/index.html', sendDocument)
  // Conversation and turn identifiers can contain periods, just like asset names.
  app.get('/insights/sessions/:session', sendDocument)
  app.get('/insights/sessions/:session/turns/:turn', sendDocument)
  app.setNotFoundHandler((request, reply) => {
    const requestPath = request.url.split('?')[0] || ''
    if (request.method === 'GET' && isWebAppPath(requestPath) && path.extname(requestPath) === '') {
      return sendDocument(request, reply)
    }

    return reply.code(404).send()
  })
}
