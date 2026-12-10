import type { FastifyPluginAsync, FastifySchema } from 'fastify'
import fs from 'node:fs/promises'
import path from 'node:path'
import { Type } from '@sinclair/typebox'
import type { Static } from '@sinclair/typebox'

import type { APIOptions } from '@/core/http-server/http-server'
import { CONVERSATION_SESSION_MANAGER } from '@/core/session-manager'
import { CONFIG_STATE } from '@/core/config-states/config-state'
import { CONVERSATION_REPOSITORY } from '@/core/session-manager/conversation-repository'
import { LogHelper } from '@/helpers/log-helper'
import { WEB_SESSION_RUNTIME } from '@/core/session-manager/web-session-runtime'
import { getSessionSelection } from './web-routes'
import { updateOwnerProfileFromMessage } from '@/core/context-manager/owner-profile-update'
import { getProfilePaths } from '@/core/profile-runtime/profile-paths'
import { searchConversationSessions } from '@/core/session-manager/session-search'
import { MAXIMUM_ARCHIVE_PAGE_CHARACTERS } from '@@/bridges/runtime/contracts/conversation-archive'
import type { MessageLog } from '@/types'
import { projectHistoricalContextWindow } from '@/core/llm-manager/model-context-windows'
import { readContextUsage } from '@/core/llm-manager/llm-usage/context-usage'
import { getActiveProfileName } from '@/core/profile-runtime/profile-context'
import { TOOL_EXECUTION_MANAGER, ToolExecutionState } from '@/core/tool-manager/tool-execution-manager'
import { PreparationStatus } from '@@/aurora/src/v2/contracts/preparation'
import { TOOLKIT_REGISTRY } from '@/core'
import { ConversationHistoryHelper } from '@/helpers/conversation-history-helper'
import { readArtifact } from '@/core/artifacts/artifact-store'
import { CORE_DEVICE_SELECTION } from '@@/bridges/runtime/contracts/device-execution'
import { WorkspaceResourceKind } from '@@/bridges/runtime/contracts/workspace'

const SESSION_ID_PARAM_NAME = 'session_id'
const MAX_FILE_MATCHES = 3

function containsFile(folder: string, entry: string): boolean {
  const relative = path.relative(folder, entry)

  return relative !== '' && relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

/**
 * Historical subscription replies may carry the API catalog window. Resolve
 * their display capacity from the saved connection and model, even if the
 * profile has since switched providers.
 */
function projectHistoricalSubscriptionWindow(record: MessageLog): MessageLog {
  if (record.who !== 'leon' || !record.inference) {
    return record
  }
  const trace = record.agentResponseTrace
  if ((!record.llmMetrics && !trace?.metrics) || [record.llmMetrics, trace?.metrics].some((metrics) =>
    metrics?.['sessionContextTokens'] !== undefined || metrics?.['codexDefaultContextWindowTokens'] !== undefined)) {
    return record
  }

  const target = record.llmMetrics?.contextTarget ?? readContextUsage(trace?.metrics)?.contextTarget
  return {
    ...record,
    ...(record.llmMetrics ? { llmMetrics: projectHistoricalContextWindow(record.llmMetrics, record.inference, target) } : {}),
    ...(trace?.metrics ? { agentResponseTrace: {
      ...trace, metrics: projectHistoricalContextWindow(trace.metrics, record.inference, target)
    } } : {})
  }
}

/**
 * Projects current display metadata and retained worker state without modifying
 * stored history. Reads only in-memory services, never starts a model or polls.
 */
function projectSessionMessage(sessionId: string, saved: MessageLog): MessageLog {
  let record = projectHistoricalSubscriptionWindow(saved)
  if (record.agentResponseTrace) {
    record = { ...record, agentResponseTrace: ConversationHistoryHelper.resolveAgentTraceToolDisplay(
      record.agentResponseTrace, (name) => {
        const [toolkitId, toolId] = name.split('.')
        if (!toolkitId || !toolId) {
          return null
        }

        const tool = TOOLKIT_REGISTRY.resolveToolById(toolId, toolkitId)
        const toolLogo = TOOLKIT_REGISTRY.getToolIconLogo(toolkitId, toolId)

        return tool || toolLogo
          ? {
              ...(tool ? { toolName: tool.toolName } : {}),
              ...(toolLogo ? { toolLogo } : {})
            }
          : null
      }
    ) }
  }
  if (!record.agentResponseTrace?.toolCalls.some((call) => call.preparation?.executionId && call.status === 'running')) {
    return record
  }

  return { ...record, agentResponseTrace: { ...record.agentResponseTrace,
    toolCalls: record.agentResponseTrace.toolCalls.map((call) => {
      if (!call.preparation?.executionId || call.status !== 'running') {
        return call
      }
      let state: ToolExecutionState | undefined
      try {
        state = TOOL_EXECUTION_MANAGER.read(getActiveProfileName(), sessionId, call.preparation.executionId).execution.state
      } catch {
        // Missing handles include interrupted hosts and expired retained work.
      }
      if (state === ToolExecutionState.Running) {
        return call
      }
      const ready = call.preparation.status === PreparationStatus.Ready || state === ToolExecutionState.Completed

      return { ...call, status: state === ToolExecutionState.Completed ? 'success' as const : 'error' as const,
        preparation: { ...call.preparation, status: ready ? PreparationStatus.Ready
          : state === ToolExecutionState.Canceled ? PreparationStatus.Cancelled : PreparationStatus.Failed,
        detail: ready ? 'The required files are ready.' : state === ToolExecutionState.Canceled
          ? 'The preparation was cancelled.' : 'This preparation is no longer active. You can ask me to try again.' } }
    }) } }
}

const sessionParamsSchema = Type.Object({
  [SESSION_ID_PARAM_NAME]: Type.String()
})

const ownerProfileUpdateSchema = Type.Object({
  evidence: Type.String({ minLength: 1 }),
  turnId: Type.Optional(Type.String({ minLength: 1 }))
}, { additionalProperties: false })

const pageQuerySchema = Type.Object({
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  cursor: Type.Optional(Type.String({ maxLength: 512 })),
  query: Type.Optional(Type.String({ maxLength: 256 })),
  workspace_id: Type.Optional(Type.String({ format: 'uuid' }))
})

const historyQuerySchema = Type.Object({
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  before: Type.Optional(Type.String({ maxLength: 32 })),
  after: Type.Optional(Type.String({ maxLength: 32 }))
})
const compactQuerySchema = Type.Object({ compact: Type.Optional(Type.Boolean()) })
const queryHistorySchema = Type.Object({
  limit: historyQuerySchema.properties.limit,
  before: historyQuerySchema.properties.before,
  characters: Type.Optional(Type.Integer({ minimum: 1 }))
})
const archiveSearchBodySchema = Type.Object({
  query: Type.String({ minLength: 1 }),
  role: Type.Optional(Type.Union([
    Type.Literal('owner'), Type.Literal('leon'), Type.Literal('both')
  ])),
  topK: Type.Optional(Type.Number()),
  contextWindow: Type.Optional(Type.Number()),
  includeCurrentSession: Type.Optional(Type.Boolean()),
  currentSessionId: Type.Optional(Type.String()),
  workspaceId: Type.Optional(Type.String({ format: 'uuid' }))
}, { additionalProperties: false })
const archiveFileSearchBodySchema = Type.Object({
  filename: Type.Optional(Type.String({ minLength: 1, maxLength: 255 })),
  currentSessionId: Type.Optional(Type.String())
}, { additionalProperties: false })
const archiveReadQuerySchema = Type.Object({
  offset: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER - 1 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAXIMUM_ARCHIVE_PAGE_CHARACTERS }))
}, { additionalProperties: false })
const archiveSessionQuerySchema = Type.Object({
  cursor: Type.Optional(Type.String({ maxLength: 512 })),
  limit: archiveReadQuerySchema.properties.limit,
  role: archiveSearchBodySchema.properties.role
}, { additionalProperties: false })
const createSessionBodySchema = Type.Object({
  id: Type.Optional(Type.String({ format: 'uuid' })),
  workspace_id: Type.Optional(Type.String({ format: 'uuid' }))
})

const updateSessionSchema = {
  params: sessionParamsSchema,
  body: Type.Object({
    title: Type.Optional(Type.String()),
    is_pinned: Type.Optional(Type.Boolean()),
    is_active: Type.Optional(Type.Boolean()),
    model_target: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    provider: Type.Optional(Type.String()),
    model: Type.Optional(Type.String())
  }, { additionalProperties: false })
} satisfies FastifySchema

const deleteSessionSchema = {
  params: sessionParamsSchema
} satisfies FastifySchema

interface UpdateSessionSchema {
  params: Static<typeof updateSessionSchema.params>
  body: Static<typeof updateSessionSchema.body>
}

function mutationPayload(query: { compact?: boolean }): Record<string, unknown> {
  return query.compact ? {} : toSessionsPayload()
}

interface DeleteSessionSchema {
  params: Static<typeof deleteSessionSchema.params>
}

function toSessionsPayload(): Record<string, unknown> {
  const modelState = CONFIG_STATE.getModelState()

  return {
    active_session_id: CONVERSATION_SESSION_MANAGER.getActiveSessionId(),
    sessions: CONVERSATION_SESSION_MANAGER.listSessions(),
    supported_providers: modelState.getSupportedProviders(),
    current_model_target: modelState.getConfiguredTargetDisplay()
  }
}

export const sessionsRoutes: FastifyPluginAsync<APIOptions> = async (
  fastify,
  options
) => {
  fastify.post<{
    Params: Static<typeof sessionParamsSchema>
    Body: Static<typeof ownerProfileUpdateSchema>
  }>(
    `/api/${options.apiVersion}/sessions/:session_id/owner-profile`,
    { schema: { params: sessionParamsSchema, body: ownerProfileUpdateSchema } },
    async (request) => updateOwnerProfileFromMessage(
      request.params.session_id, request.body.evidence, request.body.turnId, request.signal
    )
  )

  fastify.post<{ Body: Static<typeof archiveFileSearchBodySchema> }>(
    `/api/${options.apiVersion}/sessions/files/find`,
    { schema: { body: archiveFileSearchBodySchema } },
    async (request, reply) => {
      const { filename, currentSessionId } = request.body
      const session = currentSessionId ? CONVERSATION_REPOSITORY.readSession(currentSessionId) : null
      const workspaceId = session?.workspaceId ?? null
      const workspace = workspaceId ? CONVERSATION_REPOSITORY.workspaces.get(workspaceId) : null
      const candidates = CONVERSATION_REPOSITORY.findFileReferences(filename ?? null, workspaceId)
      const profile = getProfilePaths()
      const folders = [
        profile.files,
        ...workspace?.resources.filter((resource) => resource.kind === WorkspaceResourceKind.Folder &&
          (!resource.device || resource.device === CORE_DEVICE_SELECTION))
          .map((resource) => resource.location) ?? []
      ]
      const canonicalFolders = filename === undefined
        ? await Promise.all(folders.map((folder) => fs.realpath(folder).catch(() => folder)))
        : []
      const matches = []
      const seen = new Set<string>()
      if (filename && filename !== '.' && filename !== '..' &&
        path.posix.basename(filename) === filename && path.win32.basename(filename) === filename) {
        // Probe exact paths so an absent default folder does not lead to a scan.
        for (const folder of [profile.files, profile.root, ...folders.slice(1)]) {
          if (matches.length >= MAX_FILE_MATCHES) {
            break
          }

          const canonicalFolder = await fs.realpath(folder).catch(() => null)
          if (!canonicalFolder) {
            continue
          }

          const resolved = await fs.realpath(path.join(canonicalFolder, filename)).catch(() => null)
          if (resolved && !seen.has(resolved) && containsFile(canonicalFolder, resolved) &&
            (await fs.stat(resolved).catch(() => null))?.isFile()) {
            seen.add(resolved)
            matches.push({ path: resolved, filename })
          }
        }
      }

      for (const candidate of candidates) {
        if (matches.length >= MAX_FILE_MATCHES) {
          break
        }

        if (candidate.artifactId) {
          const result = await readArtifact(candidate.sessionId, candidate.artifactId).catch(() => null)
          if (result && !seen.has(result.path)) {
            seen.add(result.path)
            matches.push({ ...candidate, path: result.path, url: result.artifact.url })
          }
        } else if (candidate.path && path.isAbsolute(candidate.path) &&
          [...folders, ...canonicalFolders].some((folder) => containsFile(folder, candidate.path!))) {
          // Resolve the existing target before returning a path from old history.
          const resolved = await fs.realpath(candidate.path).catch(() => null)
          if (!resolved || seen.has(resolved)) {
            continue
          }

          if (canonicalFolders.some((folder) => containsFile(folder, resolved)) &&
            (await fs.stat(resolved).catch(() => null))?.isFile()) {
            seen.add(resolved)
            matches.push({ ...candidate, path: resolved, filename: path.basename(resolved) })
          }
        }
      }

      return reply.send({ success: true, data: { matches } })
    }
  )

  fastify.post<{ Body: Static<typeof archiveSearchBodySchema> }>(
    `/api/${options.apiVersion}/sessions/search`,
    { schema: { body: archiveSearchBodySchema } },
    async (request, reply) => {
      // Initializing the owning repository imports legacy history with stable message IDs.
      CONVERSATION_REPOSITORY.hasSessions()
      const data = await searchConversationSessions({
        ...request.body,
        sessionsPath: getProfilePaths().sessions
      })

      return reply.send({ success: true, data })
    }
  )

  fastify.get<{
    Params: { session_id: string, message_id: string }
    Querystring: Static<typeof archiveReadQuerySchema>
  }>(`/api/${options.apiVersion}/sessions/:session_id/messages/:message_id/text`, {
    schema: {
      params: Type.Object({ session_id: Type.String(), message_id: Type.String() }),
      querystring: archiveReadQuerySchema
    }
  }, async (request, reply) => {
    try {
      const data = CONVERSATION_REPOSITORY.readMessageText(
        request.params.session_id, request.params.message_id, request.query
      )

      return data
        ? reply.send({ success: true, data })
        : reply.code(404).send({ success: false, message: 'Visible message not found.' })
    } catch (error) {
      return reply.code(400).send({ success: false, message: String(error) })
    }
  })

  fastify.get<{ Querystring: Static<typeof pageQuerySchema> }>(
    `/api/${options.apiVersion}/sessions/page`,
    { schema: { querystring: pageQuerySchema } },
    async (request, reply) => {
      if (!CONVERSATION_REPOSITORY.hasSessions()) {
        CONVERSATION_SESSION_MANAGER.ensureReady()
      }
      try {
        const page = CONVERSATION_REPOSITORY.listSessions({ ...request.query,
          ...(request.query.workspace_id ? { workspaceId: request.query.workspace_id } : {}) })

        return reply.send({
          success: true,
          sessions: page.items.map((session) => ({
            ...session,
            status: WEB_SESSION_RUNTIME.isRunning(session.id) ? 'wip' : 'idle'
          })),
          next_cursor: page.nextCursor,
          ...(page.searchMatches ? { search_matches: page.searchMatches } : {}),
          event_cursor: CONVERSATION_REPOSITORY.getReplayBounds().latest
        })
      } catch (error) {
        return reply.code(400).send({ success: false, message: String(error) })
      }
    }
  )

  fastify.get<{
    Params: Static<typeof sessionParamsSchema>
    Querystring: Static<typeof archiveSessionQuerySchema>
  }>(`/api/${options.apiVersion}/sessions/:${SESSION_ID_PARAM_NAME}/text`, {
    schema: { params: sessionParamsSchema, querystring: archiveSessionQuerySchema }
  }, async (request, reply) => {
    try {
      const data = CONVERSATION_REPOSITORY.readSessionText(
        request.params.session_id, request.query
      )

      return data
        ? reply.send({ success: true, data })
        : reply.code(404).send({ success: false, message: 'Conversation not found.' })
    } catch (error) {
      return reply.code(400).send({ success: false, message: String(error) })
    }
  })

  fastify.get<{
    Params: Static<typeof sessionParamsSchema>
    Querystring: Static<typeof historyQuerySchema>
  }>(`/api/${options.apiVersion}/sessions/:${SESSION_ID_PARAM_NAME}`, {
    schema: { params: sessionParamsSchema, querystring: historyQuerySchema }
  }, async (request, reply) => {
    const sessionId = request.params[SESSION_ID_PARAM_NAME]
    const session = CONVERSATION_REPOSITORY.readSession(sessionId)
    if (!session) {
      return reply.code(404).send({ success: false, message: 'Session not found.' })
    }

    try {
      const snapshot = CONVERSATION_REPOSITORY.readSnapshot(sessionId, request.query)

      return reply.send({
        success: true,
        session,
        messages: snapshot.messages.items.map((record) => projectSessionMessage(sessionId, record)),
        next_cursor: snapshot.messages.nextCursor,
        newer_cursor: snapshot.messages.previousCursor ?? null,
        is_running: WEB_SESSION_RUNTIME.isRunning(sessionId),
        event_cursor: snapshot.eventCursor,
        command: snapshot.command,
        selection: getSessionSelection(session)
      })
    } catch (error) {
      return reply.code(400).send({ success: false, message: String(error) })
    }
  })

  fastify.get<{
    Params: Static<typeof sessionParamsSchema>
    Querystring: Static<typeof queryHistorySchema>
  }>(`/api/${options.apiVersion}/sessions/:${SESSION_ID_PARAM_NAME}/queries`, {
    schema: { params: sessionParamsSchema, querystring: queryHistorySchema }
  }, async (request, reply) => {
    const sessionId = request.params[SESSION_ID_PARAM_NAME]
    if (!CONVERSATION_REPOSITORY.readSession(sessionId)) {
      return reply.code(404).send({ success: false, message: 'Session not found.' })
    }

    try {
      const page = CONVERSATION_REPOSITORY.readQueryHistory(sessionId, request.query)

      return reply.send({ queries: page.items, next_cursor: page.nextCursor })
    } catch (error) {
      return reply.code(400).send({ success: false, message: String(error) })
    }
  })

  fastify.get<{ Params: { session_id: string, message_id: string } }>(
    `/api/${options.apiVersion}/sessions/:session_id/messages/:message_id`,
    { schema: { params: Type.Object({ session_id: Type.String(), message_id: Type.String() }) } },
    async (request, reply) => {
      const sessionId = request.params.session_id
      if (!CONVERSATION_REPOSITORY.readSession(sessionId)) {
        return reply.code(404).send({ success: false, message: 'Session not found.' })
      }

      const message = CONVERSATION_REPOSITORY.readMessage(sessionId, request.params.message_id)

      return message
        ? reply.send({ success: true, message: projectSessionMessage(sessionId, message) })
        : reply.code(404).send({ success: false, message: 'Message not found.' })
    }
  )

  fastify.get<{ Params: { session_id: string, message_id: string } }>(
    `/api/${options.apiVersion}/sessions/:session_id/messages/:message_id/previous-context`,
    { schema: { params: Type.Object({ session_id: Type.String(), message_id: Type.String() }) } },
    async (request, reply) => {
      const { session_id: sessionId, message_id: messageId } = request.params
      return reply.send({ previous: CONVERSATION_REPOSITORY.readPreviousTurnContext(sessionId, messageId) })
    }
  )

  fastify.get<{
    Params: { session_id: string, message_id: string, tool_id: string }
    Querystring: { complete?: boolean }
  }>(`/api/${options.apiVersion}/sessions/:session_id/messages/:message_id/tools/:tool_id`, {
    schema: {
      params: Type.Object({ session_id: Type.String(), message_id: Type.String(), tool_id: Type.String() }),
      querystring: Type.Object({ complete: Type.Optional(Type.Boolean()) })
    }
  }, async (request, reply) => {
    const { session_id: sessionId, message_id: messageId, tool_id: toolId } = request.params
    if (!CONVERSATION_REPOSITORY.readSession(sessionId)) {
      return reply.code(404).send({ message: 'Session not found.' })
    }

    const contents = CONVERSATION_REPOSITORY.readToolContents(sessionId, messageId, toolId, request.query.complete)

    return contents ? reply.send(contents) : reply.code(404).send({ message: 'Tool call not found.' })
  })

  fastify.route({
    method: 'GET',
    url: `/api/${options.apiVersion}/sessions`,
    handler: async (_request, reply) => {
      LogHelper.title('GET /sessions')
      LogHelper.success('Sessions fetched.')

      return reply.send({
        success: true,
        status: 200,
        code: 'sessions_fetched',
        message: 'Sessions fetched.',
        ...toSessionsPayload()
      })
    }
  })

  fastify.route<{
    Querystring: Static<typeof compactQuerySchema>
    Body: Static<typeof createSessionBodySchema> | undefined
  }>({
    method: 'POST',
    url: `/api/${options.apiVersion}/sessions`,
    schema: { querystring: compactQuerySchema, body: Type.Optional(createSessionBodySchema) },
    handler: async (request, reply) => {
      if (request.body?.workspace_id && !CONVERSATION_REPOSITORY.workspaces.get(request.body.workspace_id)) {
        return reply.code(404).send({ message: 'Workspace not found.' })
      }
      const existing = request.body?.id ? CONVERSATION_REPOSITORY.readSession(request.body.id) : null
      if (existing && existing.workspaceId !== request.body?.workspace_id) {
        return reply.code(409).send({ message: 'This session already belongs to another workspace. Start a new session in the desired workspace.' })
      }
      const session = CONVERSATION_SESSION_MANAGER.createSession(request.body?.id, request.body?.workspace_id)

      LogHelper.title('POST /sessions')
      LogHelper.success('Session created.')

      return reply.send({
        success: true,
        status: 200,
        code: 'session_created',
        message: 'Session created.',
        session,
        ...mutationPayload(request.query)
      })
    }
  })

  fastify.route<{
    Params: UpdateSessionSchema['params']
    Body: UpdateSessionSchema['body']
    Querystring: Static<typeof compactQuerySchema>
  }>({
    method: 'PATCH',
    url: `/api/${options.apiVersion}/sessions/:${SESSION_ID_PARAM_NAME}`,
    schema: { ...updateSessionSchema, querystring: compactQuerySchema },
    handler: async (request, reply) => {
      const sessionId = request.params[SESSION_ID_PARAM_NAME]

      if (request.body.is_active === true) {
        CONVERSATION_SESSION_MANAGER.setActiveSession(sessionId)
      }

      let session = CONVERSATION_SESSION_MANAGER.updateSession(sessionId, {
        ...(typeof request.body.title === 'string'
          ? { title: request.body.title }
          : {}),
        ...(typeof request.body.is_pinned === 'boolean'
          ? { isPinned: request.body.is_pinned }
          : {}),
        ...('model_target' in request.body
          ? { modelTarget: request.body.model_target || null }
          : {})
      })

      if (request.body.provider && request.body.model) {
        session = await CONVERSATION_SESSION_MANAGER.setSessionModelFromProvider(
          sessionId,
          request.body.provider,
          request.body.model
        )
      }

      LogHelper.title('PATCH /sessions')
      LogHelper.success('Session updated.')

      return reply.send({
        success: true,
        status: 200,
        code: 'session_updated',
        message: 'Session updated.',
        session,
        ...mutationPayload(request.query)
      })
    }
  })

  fastify.route<{
    Params: DeleteSessionSchema['params']
    Querystring: Static<typeof compactQuerySchema>
  }>({
    method: 'DELETE',
    url: `/api/${options.apiVersion}/sessions/:${SESSION_ID_PARAM_NAME}`,
    schema: { ...deleteSessionSchema, querystring: compactQuerySchema },
    handler: async (request, reply) => {
      await WEB_SESSION_RUNTIME.stop(request.params[SESSION_ID_PARAM_NAME])
      const session = CONVERSATION_SESSION_MANAGER.deleteSession(
        request.params[SESSION_ID_PARAM_NAME]
      )

      LogHelper.title('DELETE /sessions')
      LogHelper.success('Session deleted.')

      return reply.send({
        success: true,
        status: 200,
        code: 'session_deleted',
        message: 'Session deleted.',
        session,
        ...mutationPayload(request.query)
      })
    }
  })
}
