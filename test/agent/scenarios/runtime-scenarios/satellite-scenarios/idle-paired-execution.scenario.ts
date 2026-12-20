import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import psList from 'ps-list'
import { Server, type Socket } from 'socket.io'

import { SATELLITE_EVENTS, type SatelliteToolResultPayload } from '@/core/satellite/types'
import { COMPUTER_USE_DEVICE_TOOL, DESKTOP_SATELLITE_ENV, DESKTOP_SATELLITE_READY } from '@@/bridges/runtime/contracts/device-execution'
import type { RealAgentScenario } from '../../../e2e/run-agent-provider-scenario'

const START_TIMEOUT_MS = 20_000
const RETIRE_TIMEOUT_MS = 75_000

const scenario: RealAgentScenario = {
  async run() {
    const server = createServer()
    const io = new Server(server)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    assert(address && typeof address !== 'string')
    const transport = Promise.withResolvers<Socket>()
    let connections = 0
    io.on('connection', (socket) => {
      connections += 1
      socket.once(SATELLITE_EVENTS.init, () => {
        socket.emit(SATELLITE_EVENTS.ready)
        transport.resolve(socket)
      })
    })
    const satellite = fork(path.resolve('server/src/satellite.ts'), [], {
      execArgv: ['--import', '@oxc-node/core/register'],
      env: { ...process.env, [DESKTOP_SATELLITE_ENV]: '1', LEON_SATELLITE_REMOTE_URL: `http://127.0.0.1:${address.port}` }
    })
    const exited = once(satellite, 'exit')

    async function children(): Promise<number[]> {
      const processes = await psList({ all: false })

      return processes.filter(({ ppid }) => ppid === satellite.pid).map(({ pid }) => pid)
    }

    try {
      const ready = once(satellite, 'message', { signal: AbortSignal.timeout(START_TIMEOUT_MS) })
      satellite.send({ id: 'paired-desktop', profile: 'fixture', credential: 'fixture:test', tools: [COMPUTER_USE_DEVICE_TOOL] })
      assert.equal((await Promise.race([ready, exited]))[0], DESKTOP_SATELLITE_READY)
      const socket = await transport.promise
      assert.deepEqual(await children(), [])

      async function deliver(id: string): Promise<void> {
        const response = once(socket, SATELLITE_EVENTS.toolResult, { signal: AbortSignal.timeout(START_TIMEOUT_MS) })
        // The connected server may try to invoke an unavailable function. The
        // child must enforce the original grant even after it has been retired.
        socket.emit(SATELLITE_EVENTS.invokeTool, {
          invocationId: id,
          input: { toolkitId: 'computer_use', toolId: 'cua', functionName: 'unadvertised_function' }
        })
        const [result] = await response as [SatelliteToolResultPayload]
        assert.equal(result.invocationId, id)
        assert.equal(result.result.status, 'error')
        assert.match(result.result.message, /outside the device grant/)
      }

      await deliver('first')
      const first = await children()
      assert.equal(first.length, 1)
      const idle = AbortSignal.timeout(RETIRE_TIMEOUT_MS)
      while ((await children()).length > 0) {
        await delay(250, undefined, { signal: idle })
      }
      assert(socket.connected)
      await deliver('second')
      const second = await children()
      assert.equal(second.length, 1)
      assert.notEqual(second[0], first[0])
      assert.equal(connections, 1)

      return { connections, executionProcesses: [first[0], second[0]], fixture: 'Loopback paired device with no native actions.' }
    } finally {
      if (satellite.connected) {
        satellite.disconnect()
      }
      const cleanup = setTimeout(() => satellite.kill('SIGKILL'), START_TIMEOUT_MS).unref()
      const [status] = await exited
      clearTimeout(cleanup)
      await io.close()
      assert.equal(status, 0, 'The paired runtime must shut down with Desktop.')
    }
  }
}

export default scenario
