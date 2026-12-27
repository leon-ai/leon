import type { FastifyPluginAsync, FastifyRequest } from 'fastify'
import { Type } from '@sinclair/typebox'
import type { Static } from '@sinclair/typebox'

import type { APIOptions } from '@/core/http-server/http-server'
import { NetworkHelper } from '@/helpers/network-helper'
import { ProfileHelper } from '@/helpers/profile-helper'
import { refreshActiveProfileLLMRuntime } from '@/core/profile-runtime/initialize-profile-runtime'
import { CONTEXT_MANAGER, LLM_PROVIDER } from '@/core'
import { getLlamaCPPHost, getLlamaCPPSettings } from '@/core/llm-manager/llamacpp-settings'
import { llamaCPPSettingsSchema, type LlamaCPPSettings } from '@/schemas/llamacpp-settings'
import { CONFIG_MANAGER } from '@/config'
import { CONNECTION_KEY_ENV_NAME, ConnectionStatus } from '@/core/connections/connection-store'
import { MODEL_ACCOUNT_STORE, unlinkModelAccount } from '@/core/llm-manager/llm-accounts'
import { CONFIG_STATE } from '@/core/config-states/config-state'
import { OPENROUTER_SIGN_IN_LABEL } from '@/core/llm-manager/llm-provider-account-configs'
import { LLMProviders } from '@/core/llm-manager/types'
import { getPublicModelCatalog } from '@/core/llm-manager/public-model-catalog'
import { LLM_MODEL_REASONING_VALUES, LLM_MODEL_SPEED_VALUES } from '@/core/llm-manager/llm-model-catalog'
import { subscribeAgentEvents } from '@/core/http-server/http-plugins/leon-services/agent-event-channel'
import { CONVERSATION_SESSION_MANAGER } from '@/core/session-manager'
import { CONVERSATION_REPOSITORY } from '@/core/session-manager/conversation-repository'
import type { ConversationSession } from '@/core/session-manager'
import { createSessionLogArchive, listSessionLogTurns } from '@/core/session-manager/session-logs'
import { WEB_SESSION_RUNTIME } from '@/core/session-manager/web-session-runtime'
import { runWithConversationSession } from '@/core/session-manager/session-context'
import type { LLMModelSettings } from '@/core/config-states/model-settings-state'
import { LLM_DIR_PATH } from '@/constants'
import { getLocalLLMModelIdentifier, listInstalledLLMFiles } from '@/core/llm-manager/llm-routing'
import { resolveOwnerAttachments } from '@/core/owner-attachments/stored-owner-attachments'
import { OWNER_ATTACHMENT_MAX_COUNT } from '@/core/owner-attachments/owner-attachment-contract'
import {
  TurnClientType, TURN_CLIENT_ACCENT_HEADER, TURN_CLIENT_COLOR_SCHEME_HEADER, TURN_CLIENT_OS_HEADER, TURN_CLIENT_TYPE_HEADER
} from '@@/bridges/runtime/contracts/turn-client'
import { hasLocalDesktop } from '@/core/http-server/local-desktop'
import { CORE_DEVICE_SELECTION, DEVICE_CREDENTIAL_HEADER, DEVICE_SELECTION_HEADER } from '@@/bridges/runtime/contracts/device-execution'
import { runWithTurnClient } from '@/core/leon-interface/turn-client'
import { readDeviceSelection, runWithSelectedDevice } from '@/core/satellite/device-context'
import { suggestSessionMessages } from '@/core/session-manager/session-starters'
import { preconnectAgentDraft } from '@/core/llm-manager/preconnect-agent-draft'

const HEARTBEAT_INTERVAL_MS = 15_000
const MAXIMUM_STREAM_BACKLOG_BYTES = 1_024 * 1_024
const sessionParams = Type.Object({ session_id: Type.String() })
const exportLogsBody = Type.Object({
  turnIds: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, uniqueItems: true })
}, { additionalProperties: false })
const starterQuery = Type.Object({
  workspace_id: Type.Optional(Type.String({ format: 'uuid' })),
  onboarding: Type.Optional(Type.Boolean())
})
const draftSessionParams = Type.Object({ session_id: Type.String({ format: 'uuid' }) })
const draftModelBody = Type.Object({
  provider: Type.String({ maxLength: 64 }),
  model: Type.String({ maxLength: 512 })
}, { additionalProperties: false })
const sendBody = Type.Object({
  id: Type.String({ format: 'uuid' }),
  query: Type.String({ maxLength: 100_000 }),
  attachments: Type.Optional(Type.Array(Type.String({ format: 'uuid' }), { maxItems: OWNER_ATTACHMENT_MAX_COUNT, uniqueItems: true }))
})
const modelBody = Type.Object({
  provider: Type.String(),
  model: Type.String(),
  reasoning: Type.Optional(Type.Union(LLM_MODEL_REASONING_VALUES.map((value) => Type.Literal(value)))),
  speed: Type.Optional(Type.Union(LLM_MODEL_SPEED_VALUES.map((value) => Type.Literal(value))))
})
const streamQuery = Type.Object({
  session_id: Type.Optional(Type.String()),
  after: Type.Optional(Type.Integer({ minimum: 0 }))
})
const messageParams = Type.Object({ session_id: Type.String(), message_id: Type.String() })
const uiBody = Type.Object({
  id: Type.String({ format: 'uuid' }),
  surfaceId: Type.String({ minLength: 1, maxLength: 80 }),
  nodeId: Type.String({ minLength: 1, maxLength: 80 }),
  revision: Type.Integer({ minimum: 1 }),
  values: Type.Union([Type.Boolean(), Type.Array(Type.String({ maxLength: 80 }), { maxItems: 24 }),
    Type.Record(Type.String(), Type.String({ maxLength: 4_096 }), { maxProperties: 24 })])
}, { additionalProperties: false })

/**
 * Desktop explicitly selects the local server after checking the profile's
 * device preference. A credential always takes precedence over that request.
 */
function webCommandDevice(request: FastifyRequest): string | undefined {
  const { headers } = request
  const client = headers[TURN_CLIENT_TYPE_HEADER]
  const direct = client === TurnClientType.Desktop &&
    headers[DEVICE_SELECTION_HEADER] === CORE_DEVICE_SELECTION && headers[DEVICE_CREDENTIAL_HEADER] === undefined
  if (!direct) {
    const selected = readDeviceSelection(headers)
    if (selected || client !== TurnClientType.Web) {
      return selected
    }
  }

  return headers.origin === `${request.protocol}://${request.host}` && hasLocalDesktop(request)
    ? CORE_DEVICE_SELECTION : undefined
}

/**
 * Resolves the same session/profile/catalog precedence used at turn dispatch.
 */
export function getSessionSelection(session?: ConversationSession, targetValue?: string): {
  provider: string | null
  model: string
  target: string
  settings: LLMModelSettings
} {
  return runWithConversationSession({
    sessionId: session?.id ?? '',
    modelTarget: targetValue ?? session?.modelTarget ?? null
  }, () => {
    const target = CONFIG_STATE.getModelState().getAgentTarget()

    return {
      provider: target.provider,
      model: target.isLocal ? getLocalLLMModelIdentifier(target.model, LLM_DIR_PATH) : target.model,
      target: target.label,
      settings: {
        ...CONFIG_STATE.getModelSettingsState().getSettings(target),
        ...session?.modelSettings?.[target.label]
      }
    }
  })
}

/**
 * Keep both defaults usable when resetting a provider.
 */
function isDefaultProvider(provider: string): boolean {
  const state = CONFIG_STATE.getModelState()

  return state.getAgentProvider() === provider || state.getWorkflowProvider() === provider
}

// Manually configured endpoints may contain credentials. Keep those URLs out of the editor.
function getEditableLlamaCPPURL(value: string): URL | null {
  const url = URL.canParse(value) ? new URL(value) : null

  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.search || url.hash || url.port === '0') {
    return null
  }

  return url
}

/**
 * Project only connection state. A saved binding takes precedence over an
 * environment key, including when that binding needs to be repaired.
 */
async function profileProviders(): Promise<Array<ReturnType<typeof getPublicModelCatalog>[number] & {
  connected: boolean
  subscription: boolean
  environment: boolean
  managed: boolean
  inUse: boolean
  modelDirectory?: string
}>> {
  const state = CONFIG_STATE.getModelState()
  const [local, accounts] = await Promise.all([listInstalledLLMFiles(LLM_DIR_PATH), MODEL_ACCOUNT_STORE.list()])

  return getPublicModelCatalog(local, true).map((provider) => {
    const id = provider.id
    const binding = CONFIG_MANAGER.getProviderConfig(id)?.account
    const account = accounts.find((entry) => entry.provider === binding)
    const environment = Boolean(CONFIG_MANAGER.getProviderAPIKey(id).trim())
    const connected = binding ? account?.status === ConnectionStatus.Connected
      : state.isLocalProvider(id) ? provider.models.length > 0 : state.hasProviderAPIKey(id)

    return {
      ...provider, connected, environment, managed: Boolean(binding),
      ...(id === LLMProviders.LlamaCPP && { modelDirectory: LLM_DIR_PATH }),
      subscription: account?.auth_type === 'oauth' || account?.account_label === OPENROUTER_SIGN_IN_LABEL,
      inUse: isDefaultProvider(id)
    }
  }).sort((left, right) => Number(right.connected) - Number(left.connected))
}

function validateModel(body: Static<typeof modelBody>, providers: ReturnType<typeof getPublicModelCatalog>): string {
  const state = CONFIG_STATE.getModelState()
  if (!state.isSupportedProvider(body.provider)) {
    throw new Error('Unsupported model provider.')
  }
  const model = providers.find((provider) => provider.id === body.provider)
    ?.models.find((candidate) => candidate.model === body.model)
  if ((body.reasoning !== undefined && !model?.reasoning.includes(body.reasoning)) ||
    (body.speed !== undefined && !model?.speed.includes(body.speed))) {
    throw new Error('This setting is not supported by the selected model.')
  }

  return state.createConfiguredTargetValue(body.provider, body.model)
}

/**
 * Keeps browser browsing and subscriptions independent of model initialization.
 * Accepted commands initialize the agent runtime. Drafts can open a provider socket.
 */
export const webSessionRoutes: FastifyPluginAsync<APIOptions> = async (fastify, options) => {
  const base = `/api/${options.apiVersion}/sessions`

  fastify.post<{ Querystring: Static<typeof starterQuery> }>(
    `${base}/starters`, { schema: { querystring: starterQuery } },
    async (request) => {
      const { workspace_id, onboarding } = request.query
      const firstVisit = onboarding && !workspace_id
      const local = firstVisit && NetworkHelper.isLoopbackAddress(request.raw.socket.remoteAddress ?? '')
      return suggestSessionMessages(request.signal, workspace_id, firstVisit ? {
        apps: local ? CONTEXT_MANAGER.getObservedApplications() : []
      } : undefined)
    }
  )

  fastify.post<{ Params: Static<typeof draftSessionParams>, Body: Static<typeof draftModelBody> | undefined }>(
    `${base}/:session_id/preconnect`, { schema: { params: draftSessionParams, body: Type.Optional(draftModelBody) } },
    async (request, reply) => {
      const sessionId = request.params.session_id
      if (!CONVERSATION_REPOSITORY.readSession(sessionId)) {
        // This is optional work. The normal turn owns all user-facing failures.
        const state = CONFIG_STATE.getModelState()
        const selection = request.body
        if (!selection || state.isSupportedProvider(selection.provider)) {
          const modelTarget = selection ? `${selection.provider}/${selection.model}` : null
          void runWithConversationSession({ sessionId, modelTarget }, async () => {
            await preconnectAgentDraft(state.getAgentTarget(), sessionId)
          }).catch(() => {})
        }
      }

      return reply.code(202).send({ accepted: true })
    }
  )

  fastify.post<{ Params: Static<typeof messageParams> }>(
    `${base}/:session_id/messages/:message_id/branch`,
    { schema: { params: messageParams } },
    async (request, reply) => {
      const session = await CONVERSATION_SESSION_MANAGER.startSessionFromAnswer(
        request.params.session_id, request.params.message_id
      )
      if (!session) {
        return reply.code(404).send({ message: 'I couldn’t find that saved answer.' })
      }

      return reply.send({ session })
    }
  )

  fastify.post<{ Params: Static<typeof messageParams>, Body: Static<typeof uiBody> }>(
    `${base}/:session_id/messages/:message_id/ui`, { schema: { params: messageParams, body: uiBody } },
    async (request, reply) => {
      if (!CONVERSATION_REPOSITORY.readSession(request.params.session_id)) {
        return reply.code(404).send({ message: 'Session not found.' })
      }

      try {
        return reply.code(202).send(runWithTurnClient(
          request.headers[TURN_CLIENT_TYPE_HEADER],
          request.headers[TURN_CLIENT_OS_HEADER],
          () => runWithSelectedDevice(webCommandDevice(request), () =>
            WEB_SESSION_RUNTIME.submitUI(request.params.session_id, request.params.message_id, request.body)
          ),
          {
            accentColor: request.headers[TURN_CLIENT_ACCENT_HEADER],
            colorScheme: request.headers[TURN_CLIENT_COLOR_SCHEME_HEADER]
          }
        ))
      } catch (error) {
        return reply.code(409).send({ message: error instanceof Error ? error.message : 'I could not save this answer. Please try again.' })
      }
    }
  )

  fastify.get(`${base}/models`, async () => {
    const providers = await profileProviders()

    return {
      providers,
      selection: getSessionSelection(),
      defaults: Object.fromEntries(providers.flatMap((provider) => provider.models.map((model) => {
        const target = `${provider.id}/${model.model}`

        return [target, getSessionSelection(undefined, target).settings]
      })))
    }
  })

  fastify.patch<{ Body: Static<typeof modelBody> }>(
    `${base}/models`, { schema: { body: modelBody } }, async (request, reply) => {
      const body = request.body
      const providers = await profileProviders()
      const provider = providers.find((entry) => entry.id === body.provider)
      if (!provider?.connected || !provider.models.some((entry) => entry.model === body.model)) {
        return reply.code(409).send({ message: 'Connect the provider and choose an available model first.' })
      }

      let target: string
      try {
        target = validateModel(body, providers)
      } catch {
        return reply.code(400).send({ message: 'I can’t use those settings with this model.' })
      }

      const state = CONFIG_STATE.getModelState()
      const settings = CONFIG_STATE.getModelSettingsState()
      // Editing reasoning alone must preserve independently configured workflow targets.
      const current = getSessionSelection()
      const changed = current.provider !== body.provider || current.model !== body.model
      if (changed) {
        await state.setUnifiedTarget(target)
      }
      if (body.reasoning !== undefined) {
        await settings.setReasoning(state.getAgentTarget(), body.reasoning)
      }
      if (body.speed !== undefined) {
        await settings.setSpeed(state.getAgentTarget(), body.speed)
      }

      if (changed) {
        await refreshActiveProfileLLMRuntime({ reuseLocal: true })
      }

      return { selection: getSessionSelection() }
    }
  )

  const localSettings = `/api/${options.apiVersion}/model-providers/${LLMProviders.LlamaCPP}`

  fastify.get(localSettings, async () => {
    const settings = getLlamaCPPSettings()

    if (!getEditableLlamaCPPURL(settings.base_url)) {
      settings.base_url = ''
    }
    return settings
  })

  fastify.put<{ Body: LlamaCPPSettings }>(
    localSettings, { schema: { body: llamaCPPSettingsSchema } }, async (request, reply) => {
      const settings = request.body
      const url = getEditableLlamaCPPURL(settings.base_url)

      if (!url) {
        return reply.code(400).send({ message: 'Use an HTTP or HTTPS base URL without credentials, a query or a fragment.' })
      }
      // This host also determines where the native listener binds and receives the profile key.
      if (settings.base_url !== getLlamaCPPSettings().base_url && url.hostname !== 'localhost' &&
          !NetworkHelper.isLoopbackAddress(getLlamaCPPHost(url))) {
        return reply.code(400).send({ message: 'Choose a local address for the llama.cpp server.' })
      }

      await CONFIG_MANAGER.setLlamaCPPSettings(settings)
      return getLlamaCPPSettings()
    }
  )

  fastify.delete<{ Params: { provider: string } }>(
    `/api/${options.apiVersion}/model-providers/:provider`, async (request, reply) => {
      const { provider } = request.params
      const state = CONFIG_STATE.getModelState()
      if (!state.isSupportedProvider(provider) || state.isLocalProvider(provider)) {
        return reply.code(404).send({ message: 'I couldn’t find that remote provider.' })
      }
      if (isDefaultProvider(provider)) {
        return reply.code(409).send({ message: 'Choose a different default provider first.' })
      }

      const account = CONFIG_MANAGER.getProviderConfig(provider)?.account
      const key = CONFIG_MANAGER.getProviderAPIKeyEnv(provider)
      const config = CONFIG_MANAGER.getConfig()
      if (key && CONFIG_MANAGER.getProviderAPIKey(provider).trim() && (
        key === CONNECTION_KEY_ENV_NAME || config.client_interface.auth.token.env === key ||
        Object.entries(config.llm.providers).some(([id, entry]) => id !== provider && entry.api_key.env === key)
      )) {
        return reply.code(409).send({ message: 'This API key is shared. Assign it a separate environment variable before resetting it.' })
      }

      // Clear the fallback first so unlinking cannot activate another credential.
      await ProfileHelper.resetProviderAPIKey(provider)
      if (account) {
        await unlinkModelAccount(account)
      }
      LLM_PROVIDER.retireSessionProviders(provider)
      return {}
    }
  )

  fastify.patch<{ Params: Static<typeof sessionParams>, Body: Static<typeof modelBody> }>(
    `${base}/:session_id/model`, { schema: { params: sessionParams, body: modelBody } },
    async (request, reply) => {
      const session = CONVERSATION_SESSION_MANAGER.getSession(request.params.session_id)
      if (!session) {
        return reply.code(404).send({ message: 'Session not found.' })
      }

      try {
        const body = request.body
        const target = validateModel(body, getPublicModelCatalog(await listInstalledLLMFiles(LLM_DIR_PATH)))
        const selection = getSessionSelection(session, target)
        const updated = CONVERSATION_SESSION_MANAGER.updateSession(session.id, {
          modelTarget: target,
          modelSettings: {
            ...session.modelSettings,
            [selection.target]: {
              ...session.modelSettings?.[selection.target],
              ...(body.reasoning === undefined ? {} : { reasoning: body.reasoning }),
              ...(body.speed === undefined ? {} : { speed: body.speed })
            }
          }
        })

        return { session: updated, selection: getSessionSelection(updated) }
      } catch (error) {
        return reply.code(400).send({ message: String(error) })
      }
    }
  )

  fastify.post<{ Params: Static<typeof sessionParams>, Body: Static<typeof sendBody> }>(
    `${base}/:session_id/messages`, { schema: { params: sessionParams, body: sendBody } },
    async (request, reply) => {
      const sessionId = request.params.session_id
      if (!CONVERSATION_SESSION_MANAGER.getSession(sessionId)) {
        return reply.code(404).send({ message: 'Session not found.' })
      }
      const query = request.body.query.trim()
      if (!query && !request.body.attachments?.length) {
        return reply.code(400).send({ message: 'A message is required.' })
      }

      try {
        const attachments = await resolveOwnerAttachments(sessionId, request.body.attachments ?? [])

        const command = runWithTurnClient(
          request.headers[TURN_CLIENT_TYPE_HEADER],
          request.headers[TURN_CLIENT_OS_HEADER],
          () => runWithSelectedDevice(webCommandDevice(request), () =>
            WEB_SESSION_RUNTIME.submit(sessionId, request.body.id, query, attachments)
          ),
          {
            accentColor: request.headers[TURN_CLIENT_ACCENT_HEADER],
            colorScheme: request.headers[TURN_CLIENT_COLOR_SCHEME_HEADER]
          }
        )

        return reply.code(202).send({ command })
      } catch (error) {
        return reply.code(409).send({ message: String(error) })
      }
    }
  )

  fastify.get<{ Params: Static<typeof sessionParams> }>(
    `${base}/:session_id/logs`, { schema: { params: sessionParams } }, async (request, reply) => {
      const session = CONVERSATION_REPOSITORY.readSession(request.params.session_id)
      if (!session) {
        return reply.code(404).send({ message: 'Session not found.' })
      }

      reply.header('Cache-Control', 'no-store')
      return listSessionLogTurns(session, request.signal)
    }
  )

  fastify.post<{ Params: Static<typeof sessionParams>, Body: Static<typeof exportLogsBody> }>(
    `${base}/:session_id/logs`, { schema: { params: sessionParams, body: exportLogsBody } }, async (request, reply) => {
      const session = CONVERSATION_REPOSITORY.readSession(request.params.session_id)
      if (!session) {
        return reply.code(404).send({ message: 'Session not found.' })
      }

      const archive = await createSessionLogArchive(session, request.body.turnIds, request.signal)
      if (!archive) {
        return reply.code(404).send({ message: 'I couldn’t find all the selected logs. Reopen the dialog and try again.' })
      }

      return reply.header('Cache-Control', 'no-store')
        .header('Content-Disposition', 'attachment; filename="session-logs.tar.gz"')
        .type('application/gzip').send(archive)
    }
  )

  fastify.post<{ Params: Static<typeof sessionParams> }>(
    `${base}/:session_id/stop`, { schema: { params: sessionParams } }, async (request, reply) => {
      if (!CONVERSATION_SESSION_MANAGER.getSession(request.params.session_id)) {
        return reply.code(404).send({ message: 'Session not found.' })
      }
      await WEB_SESSION_RUNTIME.stop(request.params.session_id)

      return { success: true }
    }
  )

  fastify.get<{ Querystring: Static<typeof streamQuery> }>(
    `${base}/events`, { schema: { querystring: streamQuery } }, async (request, reply) => {
      const sessionId = request.query.session_id
      if (sessionId && !CONVERSATION_REPOSITORY.readSession(sessionId)) {
        return reply.code(404).send({ message: 'Session not found.' })
      }
      const after = Number(request.headers['last-event-id'] ?? request.query.after ?? 0)
      if (!Number.isSafeInteger(after) || after < 0) {
        return reply.code(400).send({ message: 'Invalid replay cursor.' })
      }

      reply.hijack()
      const response = reply.raw
      for (const [name, value] of Object.entries(reply.getHeaders())) {
        if (value !== undefined) {
          response.setHeader(name, value)
        }
      }
      response.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no'
      })
      response.write(': connected\n\n')
      let unsubscribe: (() => void) | undefined
      let closed = false
      const sessionEvents = CONVERSATION_SESSION_MANAGER.events
      const cleanup = (): void => {
        closed = true
        clearInterval(heartbeat)
        unsubscribe?.()
        sessionEvents.off('updated', onSessionsChanged)
      }
      const write = (value: unknown, sequence?: number): void => {
        if (closed) {
          return
        }
        // Drop a slow connection rather than accumulate an unbounded output queue.
        // Its single browser-managed reconnect resumes from the durable cursor.
        if (response.writableLength > MAXIMUM_STREAM_BACKLOG_BYTES) {
          response.destroy()
          return
        }
        response.write(`${sequence === undefined ? '' : `id: ${sequence}\n`}data: ${JSON.stringify(value)}\n\n`)
      }
      const onSessionsChanged = (): void => write({ type: 'sessions_changed' })
      const heartbeat = setInterval(() => {
        if (response.writableLength > MAXIMUM_STREAM_BACKLOG_BYTES) {
          response.destroy()
        } else {
          response.write(': keepalive\n\n')
        }
      }, HEARTBEAT_INTERVAL_MS)
      heartbeat.unref()
      response.once('close', cleanup)
      sessionEvents.on('updated', onSessionsChanged)
      try {
        unsubscribe = await subscribeAgentEvents({ after_sequence: after }, (event) => {
          if (event.type === 'turn_status' || event.type === 'session_changed' ||
            event.type === 'error' && event.data['code'] === 'replay_snapshot_required' ||
            event.session_id === sessionId) {
            // Browser timelines fetch large invocation bodies only on disclosure.
            if (event.type === 'tool_call') {
              const call = { ...(event.data['tool_call'] as Record<string, unknown>) }
              delete call['input']
              delete call['output']
              delete call['command_output']
              delete call['native_skill_path']
              write({ ...event, data: { tool_call: call } }, event.sequence)
            } else if (event.type === 'final_answer') {
              const data = { ...event.data }
              delete data['response_trace']
              write({ ...event, data }, event.sequence)
            } else {
              write(event, event.sequence)
            }
          }
        })
        if (closed) {
          unsubscribe()
        }
      } catch {
        cleanup()
        response.end()
      }
    }
  )
}
