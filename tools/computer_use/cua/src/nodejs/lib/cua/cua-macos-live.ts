import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { execa } from 'execa'
import { ReadBuffer, serializeMessage, type JSONRPCMessage, type Transport } from '@modelcontextprotocol/client'

import { macDriverBundle } from './cua-desktop-setup'

/**
 * LaunchServices makes the signed app responsible for its own capture grants.
 * The app opens named pipes instead of inheriting the worker's stdio. Keep
 * normal MCP framing and the same per-process authorization as on other OSes.
 */
export class MacLiveTransport implements Transport {
  public onmessage?: Transport['onmessage']
  public onerror?: Transport['onerror']
  public onclose?: Transport['onclose']
  private input?: fs.WriteStream
  private output?: fs.ReadStream
  private readonly guards: number[] = []
  private directory: string | undefined

  public constructor(
    private readonly binary: string,
    private readonly args: string[],
    private readonly env: Record<string, string>,
    private readonly maxBufferSize: number
  ) {}

  /** Only the new app instance and this worker share the private pipes. */
  public async start(): Promise<void> {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'leon-cua-'))
    const input = path.join(directory, 'input')
    const output = path.join(directory, 'output')
    const buffer = new ReadBuffer({ maxBufferSize: this.maxBufferSize })
    const fail = (error: Error): void => {
      this.onerror?.(error)
      void this.close()
    }

    this.directory = directory
    try {
      await execa('/usr/bin/mkfifo', [input, output], { extendEnv: false })
      // Hold both ends open during launch. Once connected, use one-way
      // descriptors so an app exit interrupts both reads and writes.
      for (const pipe of [input, output]) {
        this.guards.push(fs.openSync(pipe, fs.constants.O_RDWR))
      }
      this.input = fs.createWriteStream(input, { fd: fs.openSync(input, fs.constants.O_WRONLY) })
      this.output = fs.createReadStream(output, { fd: fs.openSync(output, fs.constants.O_RDONLY) })
      this.input.on('error', fail)
      this.output.on('error', fail).on('end', () => void this.close())
      this.output.on('data', (chunk) => {
        try {
          this.releasePipes()
          buffer.append(chunk as Buffer)
          for (let message = buffer.readMessage(); message; message = buffer.readMessage()) {
            this.onmessage?.(message)
          }
        } catch (error) {
          fail(error as Error)
        }
      })
      await execa('/usr/bin/open', [
        '-n', '-g', '--stdin', input, '--stdout', output,
        ...Object.entries(this.env).flatMap(([key, value]) => ['--env', `${key}=${value}`]),
        macDriverBundle(this.binary), '--args', ...this.args
      ], { extendEnv: false })
    } catch (error) {
      await this.close()
      throw error
    }
  }

  /** Send one framed request and propagate write failures to the caller. */
  public async send(message: JSONRPCMessage): Promise<void> {
    const input = this.input
    if (!input || input.destroyed) {
      throw new Error('The Cua Live session has closed.')
    }

    await new Promise<void>((resolve, reject) => {
      input.write(serializeMessage(message), (error) => error ? reject(error) : resolve())
    })
  }

  private releasePipes(): void {
    for (const fd of this.guards.splice(0)) {
      fs.closeSync(fd)
    }
    if (this.directory) {
      fs.rmSync(this.directory, { recursive: true, force: true })
      this.directory = undefined
    }
  }

  /** Closing the input sends EOF to this instance without stopping other drivers. */
  public async close(): Promise<void> {
    this.input?.destroy()
    this.releasePipes()
    this.output?.destroy()
    const notify = this.onclose
    this.onclose = undefined
    notify?.()
  }
}
