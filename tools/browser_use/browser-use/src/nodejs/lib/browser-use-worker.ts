import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import path from 'node:path'

import { RuntimeHelper } from '@/helpers/runtime-helper'

export interface BrowserCommandResult {
  exitCode?: number | undefined
  timedOut: boolean
  stdout: string
  stderr: string
}

/** The bridge serializes browser commands and retires this process on idle. */
export class BrowserUseWorker {
  private child?: ChildProcessWithoutNullStreams
  private binding = ''

  /** End only the command interpreter. The owner's browser and daemon stay alive. */
  public async dispose(): Promise<void> {
    const child = this.child
    if (!child) return
    delete this.child
    await new Promise<void>((resolve) => {
      child.once('close', () => resolve())
      child.kill('SIGKILL')
    })
  }

  /** Never retry a broken pipe. Input may have reached the browser already. */
  public async execute(options: {
    source: string
    env: NodeJS.ProcessEnv
    cwd: string
    name: string
    parameters: Record<string, unknown>
    journals: Record<string, string>
    timeout: number
    maxBuffer: number
  }): Promise<BrowserCommandResult> {
    const { source, env, cwd, name, parameters, journals, timeout, maxBuffer } = options
    const binding = JSON.stringify([cwd, env['BH_RUNTIME_DIR'], env['BH_OWNER'], env['BU_CDP_URL'], env['BU_CDP_WS']])
    if (binding !== this.binding) void this.dispose()
    if (!this.child) {
      this.binding = binding
      const child = spawn(RuntimeHelper.resolveProjectPythonBinPath(source), [
        '-I', '-X', 'utf8', '-u', path.join(source, 'lib', 'browser-use-worker.py')
      ], { cwd, env: { ...process.env, ...RuntimeHelper.getManagedNodeEnvironment(), ...env }, windowsHide: true })
      this.child = child
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      // A write can fail after cancellation has already removed the response listeners.
      child.stdin.on('error', () => child.kill('SIGKILL'))
      child.once('close', () => {
        if (this.child === child) delete this.child
      })
    }
    const child = this.child
    return new Promise((resolve, reject) => {
      let frame = ''
      let diagnostic = ''
      let bytes = 0
      const cleanup = (): void => {
        clearTimeout(timer)
        child.stdout.off('data', read)
        child.stderr.off('data', log)
        child.off('close', closed)
        child.off('error', fail)
      }
      const fail = (error: Error): void => {
        cleanup()
        void this.dispose()
        reject(error)
      }
      const log = (chunk: string): void => { diagnostic = (diagnostic + chunk).slice(-maxBuffer) }
      const closed = (): void => fail(new Error(diagnostic || 'Browser worker stopped. Inspect before retrying.'))
      const read = (chunk: string): void => {
        bytes += Buffer.byteLength(chunk)
        if (bytes > maxBuffer) return fail(new Error('Browser worker response exceeded the output limit.'))
        frame += chunk
        if (!frame.endsWith('\n')) return
        try {
          const result = JSON.parse(frame) as BrowserCommandResult
          cleanup()
          resolve({ ...result, stderr: diagnostic + result.stderr, timedOut: false })
        } catch {
          fail(new Error('Invalid browser worker response. Inspect before retrying.'))
        }
      }
      const timer = timeout ? setTimeout(() => {
        cleanup()
        void this.dispose()
        resolve({ timedOut: true, stdout: '', stderr: diagnostic })
      }, timeout) : undefined
      child.once('error', fail)
      child.once('close', closed)
      child.stdout.on('data', read)
      child.stderr.on('data', log)
      child.stdin.write(JSON.stringify({ name, parameters, journals }) + '\n')
    })
  }
}
