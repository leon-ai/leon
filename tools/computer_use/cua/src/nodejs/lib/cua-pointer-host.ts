import { spawn, type ChildProcess } from 'node:child_process'
import { access, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { CODEBASE_PATH } from '@/leon-roots'
import { installedElectron } from '@@/bridges/runtime/nodejs/installed-electron.js'
import { POINTER_ID_BYTES, POINTER_TIMEOUT_MS } from '@@/bridges/runtime/nodejs/desktop-pointer'

const DESKTOP = path.join(CODEBASE_PATH, 'apps', 'desktop')
const HOST = path.join(DESKTOP, '.generated', 'src', 'pointer-host.mjs')

/**
 * Run the standalone Aurora surface only when Desktop isn't serving this
 * profile. Its private pipe lives no longer than the idle Cua tool worker.
 */
export class PointerHost {
  private child?: ChildProcess
  private profile?: string
  private id?: string
  private cleanup?: Promise<void>

  /** Reuse the local Electron install without running its download hook. */
  public async start(profile: string): Promise<string | undefined> {
    if (this.child && this.profile === profile) {
      return this.id
    }
    await this.close()
    const [binary] = await Promise.all([
      installedElectron(DESKTOP), access(HOST), access(path.join(path.dirname(HOST), 'pointer.html'))
    ])

    const storage = await mkdtemp(path.join(tmpdir(), 'leon-pointer-'))
    // Keep the worker's settings, credentials and Node options out of Electron.
    const { HOME, PATH, TMPDIR, TEMP, TMP, USERPROFILE, SystemRoot, LOCALAPPDATA, APPDATA,
      DISPLAY, XAUTHORITY, XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS } = process.env
    const child = spawn(binary, [HOST, `--user-data-dir=${storage}`], {
      env: { HOME, PATH, TMPDIR, TEMP, TMP, USERPROFILE, SystemRoot, LOCALAPPDATA, APPDATA,
        DISPLAY, XAUTHORITY, XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS },
      windowsHide: true, stdio: ['pipe', 'pipe', 'ignore']
    })
    this.child = child
    this.profile = profile
    this.cleanup = new Promise<void>((resolve) => {
      child.once('close', () => {
        if (this.child === child) {
          this.child = undefined
        }
        resolve()
      })
    }).then(() => rm(storage, { recursive: true, force: true })).catch(() => undefined)

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.kill()
        resolve(undefined)
      }, POINTER_TIMEOUT_MS)
      const unavailable = (): void => {
        clearTimeout(timer)
        resolve(undefined)
      }
      child.once('error', unavailable)
      child.once('exit', unavailable)
      let id = ''
      child.stdout.on('data', (chunk) => {
        id += chunk
        if (id.length >= POINTER_ID_BYTES * 4) {
          clearTimeout(timer)
          if (id.length === POINTER_ID_BYTES * 4 && this.child === child) {
            this.id = id
            resolve(id)
          } else {
            child.kill()
            resolve(undefined)
          }
        }
      })
    })
  }

  /** End the private session without touching an open Desktop instance. */
  public async close(): Promise<void> {
    const child = this.child
    this.child = undefined
    this.id = undefined
    if (child) {
      child.stdin?.end()
      const timer = setTimeout(() => child.kill(), POINTER_TIMEOUT_MS)
      await this.cleanup
      clearTimeout(timer)
    }
  }
}
