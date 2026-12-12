import { mediaGenerationPlugin } from '@/core/http-server/api/media-generation'
import { toolExecutionsPlugin } from '@/core/http-server/api/tool-executions'
import { artifactsPlugin } from '@/core/http-server/api/artifacts'
import fs from 'node:fs'
import path, { join } from 'node:path'
import { spawn } from 'node:child_process'

import Fastify from 'fastify'
import fastifyStatic from '@fastify/static'

import { getOAuthCompletionPath } from '@@/bridges/runtime/contracts/oauth-popup'

import {
  CODEBASE_PATH,
  API_VERSION,
  HTTP_LISTEN_HOST,
  LEON_VERSION,
  LEON_NODE_ENV,
  OWNER_ATTACHMENT_BODY_LIMIT,
  TMP_PATH
} from '@/constants'
import { LogHelper } from '@/helpers/log-helper'
import { DateHelper } from '@/helpers/date-helper'
import { corsMidd } from '@/core/http-server/plugins/cors'
import { otherMidd } from '@/core/http-server/plugins/other'
import { insightsPlugin } from '@/core/http-server/api/insights'
import { infoPlugin } from '@/core/http-server/api/info'
import { inferencePlugin } from '@/core/http-server/api/inference'
import { runActionPlugin } from '@/core/http-server/api/run-action'
import { fetchWidgetPlugin } from '@/core/http-server/api/fetch-widget'
import { conversationHistoryPlugin } from '@/core/http-server/api/conversation-history'
import { commandPlugin } from '@/core/http-server/api/command'
import { systemWidgetsPlugin } from '@/core/http-server/api/system-widgets'
import { sessionsPlugin } from '@/core/http-server/api/sessions'
import { openPathPlugin } from '@/core/http-server/api/open-path'
import { fileSystemListPlugin } from '@/core/http-server/api/file-system-list'
import { extensionFilesPlugin } from '@/core/http-server/api/extension-files'
import { connectionsPlugin } from '@/core/http-server/api/connections'
import { toolsPlugin } from '@/core/http-server/api/tools'
import { devicesPlugin } from '@/core/http-server/api/devices'
import { skillsPlugin } from '@/core/http-server/api/skills'
import { ambientPlugin } from '@/core/http-server/api/ambient'
import { faviconsPlugin } from '@/core/http-server/api/favicons'
import { updatesPlugin } from '@/core/http-server/api/updates'
import {
  authenticateProfileHTTPRequest,
  profileAuthRoutes
} from '@/core/http-server/profile-auth-routes'
import { registerHTTPPlugins } from '@/core/http-server/http-plugins/manager'
import { PERSONA } from '@/core'
import { SystemHelper } from '@/helpers/system-helper'
import { getRoutingModeLLMDisplay } from '@/core/llm-manager/llm-routing'
import { CONFIG_STATE } from '@/core/config-states/config-state'
import { webAppPlugin } from '@/core/http-server/web-app'

const LEON_OPEN_BROWSER_GUARD_PREFIX = 'open-browser'

export interface APIOptions {
  apiVersion: string
}

export default class HTTPServer {
  private static instance: HTTPServer

  private fastify = Fastify({ bodyLimit: OWNER_ATTACHMENT_BODY_LIMIT })

  public httpServer = this.fastify.server

  constructor(
    public readonly host: string,
    public readonly port: number
  ) {
    if (!HTTPServer.instance) {
      LogHelper.title('HTTP Server')
      LogHelper.success('New instance')

      HTTPServer.instance = this
    }

    this.host = host
    this.port = port
  }

  /**
   * Open Leon in the default browser once per runtime launcher.
   */
  private async openBrowserOnStartup(): Promise<void> {
    if (
      process.env['IS_DOCKER'] === 'true' ||
      process.env['CI'] === 'true' ||
      process.env['LEON_OPEN_BROWSER'] !== 'true'
    ) {
      return
    }

    const guardPath = path.join(
      TMP_PATH,
      `${LEON_OPEN_BROWSER_GUARD_PREFIX}-${process.ppid}`
    )

    await fs.promises.mkdir(TMP_PATH, { recursive: true })

    try {
      const fileHandle = await fs.promises.open(guardPath, 'wx')

      await fileHandle.close()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        return
      }

      throw error
    }

    const leonURL = `${this.host}:${this.port}`
    const browserCommand = SystemHelper.isWindows()
      ? {
          command: 'cmd.exe',
          args: ['/c', 'start', '""', leonURL]
        }
      : SystemHelper.isMacOS()
        ? {
            command: 'open',
            args: [leonURL]
          }
        : {
            command: 'xdg-open',
            args: [leonURL]
          }

    await new Promise<void>((resolve, reject) => {
      const child = spawn(browserCommand.command, browserCommand.args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: true
      })

      child.once('error', reject)
      child.once('spawn', () => {
        child.unref()
        resolve()
      })
    })
  }

  /**
   * Server entry point
   */
  public async init(): Promise<void> {
    this.fastify.addHook('onRequest', corsMidd)
    this.fastify.addHook('preValidation', otherMidd)

    LogHelper.title('Initialization')
    LogHelper.info(`Environment: ${LEON_NODE_ENV}`)
    LogHelper.info(`Version: ${LEON_VERSION}`)
    LogHelper.info(`Time zone: ${DateHelper.getTimeZone()}`)
    const routingMode = CONFIG_STATE.getRoutingModeState().getRoutingMode()
    const modelState = CONFIG_STATE.getModelState()
    const llmDisplay = getRoutingModeLLMDisplay(
      routingMode,
      modelState.getWorkflowTarget(),
      modelState.getAgentTarget()
    )
    LogHelper.info(`Routing mode: ${routingMode}`)
    LogHelper.info(`${llmDisplay.heading}: ${llmDisplay.value}`)
    LogHelper.info(`Mood: ${PERSONA.mood.type}`)

    await this.bootstrap()

    // Native hardware inspection can load GPU libraries before it returns.
    // The client only needs the HTTP listener to check server readiness.
    void this.logHardwareInformation().catch((error: Error) => {
      LogHelper.warning(`Could not log hardware information: ${error.message}`)
    })
  }

  /**
   * Reports the hardware snapshot without delaying HTTP startup.
   */
  private async logHardwareInformation(): Promise<void> {
    const [devices, api, vram] = await Promise.all([
      SystemHelper.getGPUDeviceNames(),
      SystemHelper.getGraphicsComputeAPI(),
      SystemHelper.getTotalVRAM()
    ])

    LogHelper.info(`GPU: ${devices[0] || 'unknown'}`)
    LogHelper.info(`Graphics compute API: ${api}`)
    LogHelper.info(`Total VRAM: ${vram} GB`)
  }

  /**
   * Bootstrap API
   */
  private async bootstrap(): Promise<void> {
    const legacyWebAppDistPath = join(CODEBASE_PATH, 'apps', 'web-legacy', 'dist')
    const webAppDistPath = join(CODEBASE_PATH, 'apps', 'web', 'dist')

    // Render the web app
    this.fastify.register(fastifyStatic, {
      root: legacyWebAppDistPath,
      prefix: '/'
    })
    this.fastify.get('/', (_request, reply) => {
      reply.sendFile('index.html')
    })
    this.fastify.get('/web-app', (_request, reply) => {
      return reply.redirect('/web-app/')
    })

    // Keep the in-progress 2.0 app isolated until it replaces the legacy app.
    this.fastify.register(webAppPlugin, { prefix: '/web-app', root: webAppDistPath })

    this.fastify.register(profileAuthRoutes, { apiVersion: API_VERSION })
    this.fastify.addHook('onRequest', async (request, reply) => {
      const requestPath = request.url.split('?')[0] || ''
      const authPath = `/api/${API_VERSION}/profile-auth`
      const connectionOAuthCallbackPath = `/api/${API_VERSION}/connections/oauth/callback`
      const connectionCompletePath = getOAuthCompletionPath(API_VERSION)

      if (
        !requestPath.startsWith(`/api/${API_VERSION}/`) ||
        requestPath === authPath ||
        requestPath === connectionCompletePath ||
        requestPath === `/api/${API_VERSION}/tools/oauth/callback` ||
        requestPath === connectionOAuthCallbackPath
      ) {
        return
      }

      const sessionsPath = `/api/${API_VERSION}/sessions`
      const isConversationMetadata = requestPath === sessionsPath ||
        requestPath.startsWith(`${sessionsPath}/`) ||
        requestPath === `/api/${API_VERSION}/conversation-history`
      const isToolManagement = ['tools', 'connections', 'skills', 'updates', 'insights', 'devices'].some((resource) =>
        requestPath === `/api/${API_VERSION}/${resource}` || requestPath.startsWith(`/api/${API_VERSION}/${resource}/`))

      // Session browsing must remain usable while a model is booting or offline.
      await authenticateProfileHTTPRequest(request, reply, {
        initializeRuntime: !isConversationMetadata && requestPath !== `/api/${API_VERSION}/favicons` &&
          !isToolManagement
      })
    })

    this.fastify.register(runActionPlugin, { apiVersion: API_VERSION })
    this.fastify.register(fetchWidgetPlugin, { apiVersion: API_VERSION })
    this.fastify.register(conversationHistoryPlugin, {
      apiVersion: API_VERSION
    })
    this.fastify.register(systemWidgetsPlugin, { apiVersion: API_VERSION })
    this.fastify.register(sessionsPlugin, { apiVersion: API_VERSION })
    this.fastify.register(insightsPlugin, { apiVersion: API_VERSION })
    this.fastify.register(infoPlugin, { apiVersion: API_VERSION })
    this.fastify.register(commandPlugin, { apiVersion: API_VERSION })
    this.fastify.register(mediaGenerationPlugin, { apiVersion: API_VERSION })
    this.fastify.register(toolExecutionsPlugin, { apiVersion: API_VERSION })
    this.fastify.register(artifactsPlugin, { apiVersion: API_VERSION })
    this.fastify.register(inferencePlugin, { apiVersion: API_VERSION })
    this.fastify.register(openPathPlugin, { apiVersion: API_VERSION })
    this.fastify.register(fileSystemListPlugin, { apiVersion: API_VERSION })
    this.fastify.register(extensionFilesPlugin, { apiVersion: API_VERSION })
    this.fastify.register(connectionsPlugin, { apiVersion: API_VERSION })
    this.fastify.register(toolsPlugin, { apiVersion: API_VERSION })
    this.fastify.register(devicesPlugin, { apiVersion: API_VERSION })
    this.fastify.register(skillsPlugin, { apiVersion: API_VERSION })
    this.fastify.register(ambientPlugin, { apiVersion: API_VERSION })
    this.fastify.register(faviconsPlugin, { apiVersion: API_VERSION })
    this.fastify.register(updatesPlugin, { apiVersion: API_VERSION })
    await registerHTTPPlugins(this.fastify, { apiVersion: API_VERSION })

    await this.listen()
  }

  /**
   * Keep the shared HTTP and Socket.IO listener separate from the client URL.
   */
  private async listen(): Promise<void> {
    await this.fastify.listen({ port: this.port, host: HTTP_LISTEN_HOST })

    LogHelper.title('Initialization')
    LogHelper.success(`Server is available at ${this.host}:${this.port}`)

    void this.openBrowserOnStartup().catch((error: Error) => {
      LogHelper.warning(
        `Could not open Leon in the browser automatically: ${error.message}`
      )
    })
  }
}
