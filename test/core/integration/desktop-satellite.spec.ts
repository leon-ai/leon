import { fork } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import Fastify from 'fastify'
import { Server } from 'socket.io'
import { expect, it } from 'vitest'

import { SATELLITE_EVENTS, type SatelliteInitPayload } from '@/core/satellite/types'
import {
  COMPUTER_USE_DEVICE_TOOL, DESKTOP_SATELLITE_ENV, DESKTOP_SATELLITE_READY
} from '@@/bridges/runtime/contracts/device-execution'

async function pairDesktop(io: Server, url: string): Promise<string> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'leon-desktop-satellite-'))
  const child = fork('server/src/satellite.ts', [], {
    execArgv: ['--import', '@oxc-node/core/register'],
    env: {
      ...process.env, LEON_HOME: home, LEON_PROFILE: 'fixture',
      LEON_SATELLITE_REMOTE_URL: url, [DESKTOP_SATELLITE_ENV]: '1'
    }
  })
  const exited = once(child, 'exit')
  const grant = { id: 'desktop-test', profile: 'fixture', credential: 'fixture:test', tools: [COMPUTER_USE_DEVICE_TOOL] }
  let transport = ''
  let manifest: SatelliteInitPayload | undefined
  io.once('connection', (socket) => {
    transport = socket.conn.transport.name
    socket.once(SATELLITE_EVENTS.init, (payload: SatelliteInitPayload) => {
      manifest = payload
      socket.emit(SATELLITE_EVENTS.ready)
    })
  })
  try {
    const ready = once(child, 'message', { signal: AbortSignal.timeout(10_000) })
    child.send(grant)
    expect((await Promise.race([ready, exited]))[0]).toBe(DESKTOP_SATELLITE_READY)
    expect(manifest?.deviceCredential).toBe(grant.credential)
    expect(manifest?.toolkits.map((toolkit) => toolkit.id)).toEqual(['computer_use'])
    return transport
  } finally {
    child.kill()
    await exited
    await fs.rm(home, { recursive: true, force: true })
  }
}

it('pairs Desktop on every localhost listener, including the one forwarding only upgrades', async () => {
  const app = Fastify()
  await app.listen({ host: 'localhost', port: 0 })
  const io = new Server(app.server)
  try {
    const addresses = app.addresses()
    expect(addresses.length).toBeGreaterThan(0)
    for (const { address, port } of addresses) {
      const host = address.includes(':') ? `[${address}]` : address
      expect(await pairDesktop(io, `http://${host}:${port}`)).toBe('websocket')
    }
  } finally {
    await io.close()
    await app.close()
  }
})

it('falls back to polling when the local server rejects WebSocket', async () => {
  const app = Fastify()
  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  const io = new Server(app.server, { transports: ['polling'] })
  try {
    expect(await pairDesktop(io, url)).toBe('polling')
  } finally {
    await io.close()
    await app.close()
  }
})
