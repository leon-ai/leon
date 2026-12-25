import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

import { io } from 'socket.io-client'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import SocketServer from '@/core/socket-server'

const leon = vi.hoisted(() => ({
  httpServer: undefined as unknown,
  allowedOrigins: [] as string[]
}))

vi.mock('@/core', () => ({
  HTTP_SERVER: {
    get httpServer(): unknown {
      return leon.httpServer
    }
  }
}))

vi.mock('@/constants', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/constants')>()),
  CLIENT_INTERFACE_ALLOWED_ORIGINS: leon.allowedOrigins
}))

const server = createServer()
let serverURL = ''

beforeAll(async () => {
  leon.httpServer = server
  await new SocketServer().init()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  serverURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

beforeEach(() => {
  leon.allowedOrigins.length = 0
})

afterAll(() => {
  server.closeAllConnections()
  server.close()
})

async function canConnect(transport: string, origin?: string): Promise<boolean> {
  const socket = io(serverURL, {
    transports: [transport],
    reconnection: false,
    forceNew: true,
    ...(origin ? { extraHeaders: { origin } } : {})
  })

  try {
    return await new Promise((resolve) => {
      socket.once('connect', () => resolve(true))
      socket.once('connect_error', () => resolve(false))
    })
  } finally {
    socket.close()
  }
}

describe.each(['polling', 'websocket'])('Socket.IO handshake over %s', (transport) => {
  it('accepts clients that are not a web page', async () => {
    expect(await canConnect(transport)).toBe(true)
  })

  it('accepts pages of the server itself', async () => {
    expect(await canConnect(transport, serverURL)).toBe(true)
  })

  it('accepts pages of other origins only when they are configured', async () => {
    const origin = 'http://localhost:1420'

    expect(await canConnect(transport, origin)).toBe(false)

    leon.allowedOrigins.push(origin)

    expect(await canConnect(transport, origin)).toBe(true)
    expect(await canConnect(transport, 'http://attacker.example')).toBe(false)
    expect(await canConnect(transport, 'null')).toBe(false)
  })
})
