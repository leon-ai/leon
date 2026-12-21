import { once } from 'node:events'
import { createServer } from 'node:net'

/**
 * Reserve both ports together so setup previews leave the owner's server alone.
 */
export async function setupPorts() {
  const servers = [createServer(), createServer()]
  try {
    return await Promise.all(servers.map(async (server) => {
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      return server.address().port
    }))
  } finally {
    for (const server of servers) {
      server.close()
    }
  }
}
