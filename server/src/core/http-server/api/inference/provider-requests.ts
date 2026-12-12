import type { FastifyPluginAsync } from 'fastify'
import { Type } from '@sinclair/typebox'

import type { APIOptions } from '@/core/http-server/http-server'
import { CONFIG_STATE } from '@/core/config-states/config-state'
import { CONVERSATION_SESSION_MANAGER } from '@/core/session-manager'
import { runWithConversationSession } from '@/core/session-manager/session-context'
import type { ResolvedLLMTarget } from '@/core/llm-manager/llm-routing'
import type { HostedWebOptions } from '@/core/llm-manager/llm-providers/native-web-tools'
import { requestProvider } from '@/core/llm-manager/provider-requests'
import { LLMProviders, WebSearchDepth } from '@/core/llm-manager/types'
import { DateHelper } from '@/helpers/date-helper'
import { formatPromptErrorForLog } from '@/core/llm-manager/llm-provider/llm-provider-errors'

interface ProviderRequestBody {
  session_id?: string
  provider: LLMProviders
  endpoint: string
  payload: Record<string, unknown>
  headers?: Record<string, string>
  anthropicCompatibility?: boolean
}

/**
 * Resolve the model in the requesting session, including workflow mode.
 */
function getInferenceTarget(): ResolvedLLMTarget {
  const models = CONFIG_STATE.getModelState()

  return CONFIG_STATE.getRoutingModeState().getRoutingMode() === 'agent'
    ? models.getAgentTarget()
    : models.getWorkflowTarget()
}

/**
 * Lets ordinary tools use profile-owned provider connections without receiving secrets.
 */
export const providerRequestsPlugin: FastifyPluginAsync<APIOptions> = async (
  fastify,
  options
) => {
  const root = `/api/${options.apiVersion}/inference`
  fastify.get<{ Querystring: { session_id?: string } }>(
    `${root}/target`,
    { schema: { querystring: Type.Object({ session_id: Type.Optional(Type.String()) }) } },
    async (request) => {
      const sessionId = request.query.session_id
      const session = sessionId
        ? CONVERSATION_SESSION_MANAGER.getSession(sessionId)
        : null
      if (sessionId && !session) {
        throw new Error('Conversation session does not exist.')
      }
      const target = runWithConversationSession(
        {
          sessionId: sessionId || '',
          ...(session?.modelTarget ? { modelTarget: session.modelTarget } : {})
        },
        getInferenceTarget
      )

      return {
        provider: target.provider,
        model: target.model,
        currentDateTime: DateHelper.getDateTime()
      }
    }
  )
  // Stream activity back to the tool worker without passing profile credentials
  // or provider-specific request payloads across the tool boundary.
  fastify.post<{ Body: {
    session_id?: string
    operation: 'search' | 'fetch'
    input: string
    options?: HostedWebOptions
  } }>(
    `${root}/hosted-web`,
    {
      schema: {
        body: Type.Object({
          session_id: Type.Optional(Type.String({ minLength: 1 })),
          operation: Type.Union([Type.Literal('search'), Type.Literal('fetch')]),
          input: Type.String({ minLength: 1 }),
          options: Type.Optional(Type.Object({
            provider: Type.Optional(Type.Union([Type.Literal('auto'), Type.Enum(LLMProviders)])),
            model: Type.Optional(Type.String()),
            depth: Type.Optional(Type.Enum(WebSearchDepth)),
            max_output_tokens: Type.Optional(Type.Number()),
            temperature: Type.Optional(Type.Number()),
            max_chars: Type.Optional(Type.Integer())
          }, { additionalProperties: false }))
        }, { additionalProperties: false })
      }
    },
    async (request, reply) => {
      const { session_id: sessionId, operation, input, options } = request.body
      const session = sessionId ? CONVERSATION_SESSION_MANAGER.getSession(sessionId) : null
      if (sessionId && !session) {
        throw new Error('Conversation session does not exist.')
      }

      const { runHostedWeb } = await import('@/core/llm-manager/llm-providers/native-web-tools')
      const controller = new AbortController()
      const { signal } = controller
      const stream = new ReadableStream<Uint8Array>({
        async start(writer): Promise<void> {
          const encoder = new TextEncoder()
          const send = (event: unknown): void => {
            if (!signal.aborted) {
              writer.enqueue(encoder.encode(JSON.stringify(event) + '\n'))
            }
          }

          try {
            const result = await runWithConversationSession({
              sessionId: sessionId || '',
              ...(session?.modelTarget ? { modelTarget: session.modelTarget } : {})
            }, () => runHostedWeb(
              getInferenceTarget(), operation, input, options ?? {}, signal, send
            ))
            send({ result })
          } catch (error) {
            send({ error: formatPromptErrorForLog(error) })
          } finally {
            if (!signal.aborted) {
              writer.close()
            }
          }
        },
        cancel(): void {
          controller.abort()
        }
      })

      return reply.type('application/x-ndjson').header('cache-control', 'no-store').send(stream)
    }
  )

  fastify.post<{ Body: ProviderRequestBody }>(
    `${root}/provider-request`,
    {
      schema: {
        body: Type.Object({
          session_id: Type.Optional(Type.String({ minLength: 1 })),
          provider: Type.Enum(LLMProviders),
          endpoint: Type.String({ minLength: 1 }),
          payload: Type.Record(Type.String(), Type.Unknown()),
          headers: Type.Optional(Type.Record(Type.String(), Type.String())),
          anthropicCompatibility: Type.Optional(Type.Boolean())
        }, { additionalProperties: false })
      }
    },
    async (request, reply) => {
      const sessionId = request.body.session_id
      const session = sessionId
        ? CONVERSATION_SESSION_MANAGER.getSession(sessionId)
        : null

      if (sessionId && !session) {
        throw new Error('Conversation session does not exist.')
      }

      const controller = new AbortController()
      const abort = (): void => {
        if (!reply.raw.writableEnded) {
          controller.abort()
        }
      }
      reply.raw.once('close', abort)
      reply.raw.once('finish', () => {
        reply.raw.removeListener('close', abort)
      })

      try {
        const response = await runWithConversationSession({
          sessionId: sessionId || '',
          ...(session?.modelTarget ? { modelTarget: session.modelTarget } : {})
        }, () => requestProvider(
          request.body.provider,
          request.body.endpoint,
          request.body.payload,
          {
            signal: controller.signal,
            ...(request.body.headers ? { headers: request.body.headers } : {}),
            ...(request.body.anthropicCompatibility
              ? { anthropicCompatibility: true }
              : {})
          }
        ))

        if (response.headers.get('content-type')?.includes('text/event-stream')) {
          // Fastify forwards the body with backpressure and cancels on disconnect.
          return reply
            .type('text/event-stream')
            .header('cache-control', 'no-cache')
            .send(response.body)
        }

        reply.raw.removeListener('close', abort)
        return await response.json()
      } catch (error) {
        reply.raw.removeListener('close', abort)
        // HTTP errors expose their message to ordinary tools. Keep the shared
        // diagnosis available to the agent when custom Error fields are lost.
        if (error instanceof Error && 'failureSummary' in error &&
          typeof error.failureSummary === 'string') {
          error.message = formatPromptErrorForLog(error)
        }
        throw error
      }
    }
  )
}
