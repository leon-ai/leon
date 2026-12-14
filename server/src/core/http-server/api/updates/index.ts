import { Type } from '@sinclair/typebox'
import type { FastifyPluginAsync } from 'fastify'

import type { APIOptions } from '@/core/http-server/http-server'
import { UPDATE_SERVICE, type UpdateService } from '@/core/ota/update-service'
import { LEON_UPDATE_EXIT_CODE } from '@@/bridges/runtime/contracts/updates'
import { requestShutdown, reserveUpdateRestart } from '@/core/server-lifecycle'

/**
 * Uses the normal profile authentication boundary for host update actions.
 */
export const updatesPlugin: FastifyPluginAsync<APIOptions & { service?: UpdateService }> = async (fastify, options) => {
  const service = options.service ?? UPDATE_SERVICE
  const base = `/api/${options.apiVersion}/updates`
  fastify.get(base, async () => service.snapshot())
  fastify.post(`${base}/check`, async () => {
    const check = await service.check()
    await service.downloadAvailable(check)

    return service.snapshot()
  })
  const tag = Type.String({ minLength: 1, maxLength: 256 })
  fastify.post<{ Body: { tag: string } }>(`${base}/prepare`, {
    schema: { body: Type.Object({ tag }, { additionalProperties: false }) }
  }, async (request, reply) => {
    try {
      return reply.code(202).send(await service.prepare(request.body.tag))
    } catch (error) {
      return reply.code(409).send({ message: error instanceof Error ? error.message : String(error) })
    }
  })
  fastify.post<{ Body: { tag: string, id?: string } }>(`${base}/apply`, {
    schema: { body: Type.Object({ tag, id: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })) }, { additionalProperties: false }) }
  }, async (request, reply) => {
    let release: (() => void) | undefined
    try {
      const snapshot = await service.schedule(request.body.tag, request.body.id, () => {
        release = reserveUpdateRestart()
      })
      // Finish the accepted response before the launcher takes over.
      const delivered = new Promise<void>((resolve) => {
        reply.raw.once('finish', resolve)
        reply.raw.once('close', resolve)
      })
      void delivered.then(() => requestShutdown(LEON_UPDATE_EXIT_CODE))
      return reply.code(202).send(snapshot)
    } catch (error) {
      release?.()
      return reply.code(409).send({ message: error instanceof Error ? error.message : String(error) })
    }
  })
}
