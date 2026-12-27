import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import contract from '../runtime/bootstrap-contract.mjs'
import type { AppUpdater } from 'electron-updater'
import type { AppUpdaterEvents } from 'electron-updater/out/AppUpdater'
import { UpdatePhase, type DesktopUpdateSnapshot, type InstalledRelease, type UpdateState } from '../../../bridges/runtime/contracts/updates'
import {
  isMainVersion, parseReleaseNotes, requiredUpdateReason, verifyDesktopFeed, semver, writeRuntimeJSON,
  UPDATE_CHECK_INTERVAL_MS, UPDATE_CHECK_JITTER_MS
} from '../runtime/bootstrap-runtime.mjs'
import { streamState } from './state-stream.js'
import type { HostAPI } from './types.js'

export interface DesktopUpdater {
  state: DesktopUpdateSnapshot
  events: EventEmitter
  check: () => Promise<DesktopUpdateSnapshot>
  download: (version: string) => Promise<DesktopUpdateSnapshot>
  install: (version: string) => Promise<void>
  preparedVersion: string | null
  supportsPreparedServer: (version: string, protocol: number) => boolean
  restore: () => Promise<boolean>
  start: () => void
  close: () => void
}

interface DesktopReceipt {
  readyAt?: number
  from: string
  stage: 'ready' | 'installing'
  release: InstalledRelease
}

function readReceipt(file: string | undefined): DesktopReceipt | undefined {
  if (!file) {
    return
  }
  try {
    const receipt = JSON.parse(readFileSync(file, 'utf8')) as DesktopReceipt
    if (semver.gt(receipt.release.version, receipt.from) && typeof receipt.release.title === 'string' &&
      typeof receipt.release.highlights === 'string') {
      return receipt
    }
  } catch {
    // An absent or interrupted receipt never authorizes installation.
  }
  return
}

const RESTORE_TIMEOUT_MS = 5_000
const INITIAL_CHECK_DELAY_MS = 10_000
const PUBLISH_INTERVAL_MS = 200
const MAXIMUM_RELEASE_NOTES = 100_000

/**
 * Owns native update state independently of the server, exposing only bounded metadata.
 * The packaged updater verifies checksums/signatures and installs its own files.
 */
export function createDesktopUpdater({ engine, currentVersion, beforeInstall, onInstallFailure, reason, receiptFile, publicKey }: {
  publicKey?: string
  receiptFile?: string
  engine?: AppUpdater | undefined
  currentVersion: string
  beforeInstall?: () => Promise<void>
  onInstallFailure?: (error: unknown) => void
  reason?: string | null
}): DesktopUpdater {
  const events = new EventEmitter()
  const state: DesktopUpdateSnapshot = { supported: Boolean(engine), currentVersion, phase: 'idle', version: null,
    releaseNotes: '', progress: null, error: null, reason: reason ?? null }
  const previous = readReceipt(receiptFile)
  if (previous?.stage === 'installing' && previous.release.version === currentVersion) {
    // The previous Desktop wrote the full Markdown into the receipt before restarting.
    const { release } = previous
    state.installed = release.changelog ? release : { ...release, ...parseReleaseNotes(release.highlights) }
  }
  let targetProtocol: number | undefined
  let transferred = false
  let release: InstalledRelease | undefined
  let saved = Promise.resolve()
  const save = (stage: DesktopReceipt['stage']): Promise<void> => {
    if (receiptFile && release) {
      const receipt: DesktopReceipt = {
        stage, from: currentVersion, release,
        ...(state.readyAt && { readyAt: state.readyAt })
      }
      saved = saved.catch(() => undefined).then(() => writeRuntimeJSON(receiptFile, receipt))
    }
    return saved
  }
  const listeners: (() => void)[] = []
  let timer: NodeJS.Timeout | undefined
  let publishTimer: NodeJS.Timeout | undefined
  let pending: Promise<DesktopUpdateSnapshot> | undefined
  let closed = false
  const publish = (value: Partial<DesktopUpdateSnapshot>): void => {
    Object.assign(state, value)
    if (!closed && !publishTimer) {
      publishTimer = setTimeout(() => {
        publishTimer = undefined
        events.emit('change', state)
      }, PUBLISH_INTERVAL_MS)
      publishTimer.unref()
    }
  }
  const fail = (error: unknown): void => publish({ phase: 'failed', error: error instanceof Error ? error.message : String(error), progress: null })
  const listen = <Name extends keyof AppUpdaterEvents>(name: Name, handler: AppUpdaterEvents[Name]): void => {
    engine!.on(name, handler)
    listeners.push(() => engine!.off(name, handler))
  }
  if (engine) {
    // Electron uses latest*.yml throughout the release cycle. Keep its OS compatibility check.
    const verify = (info: Parameters<AppUpdater['isUpdateSupported']>[0]): ReturnType<typeof verifyDesktopFeed> =>
      verifyDesktopFeed(contract.repository, info, undefined, publicKey)
    const supportsUpdate = engine.isUpdateSupported
    engine.isUpdateSupported = (info): boolean | Promise<boolean> => {
      if (!isMainVersion(info.version)) {
        return false
      }
      verify(info)
      return supportsUpdate(info)
    }
    engine.channel = 'latest'
    engine.allowPrerelease = true
    engine.autoDownload = true
    engine.autoInstallOnAppQuit = false
    engine.allowDowngrade = false
    listen('checking-for-update', () => publish({ phase: 'checking', error: null }))
    listen('update-not-available', () => publish({ phase: 'idle', version: null, error: null }))
    listen('update-available', (info) => {
      release = undefined
      try {
        const signed = verify(info)
        targetProtocol = signed.manifest['desktopProtocolVersion']
        release = { version: info.version, title: signed.release.title,
          date: signed.release.date, highlights: signed.release.notes.slice(0, MAXIMUM_RELEASE_NOTES) }
        publish({ phase: 'downloading', version: info.version, releaseNotes: release.highlights,
          requiredReason: requiredUpdateReason(signed.release, info.version, 'desktop', currentVersion), error: null })
      } catch (error) {
        fail(error)
      }
    })
    listen('download-progress', (progress) => {
      if (release) {
        transferred = true
        publish({ phase: 'downloading', progress: { downloadedBytes: progress.transferred, totalBytes: progress.total } })
      }
    })
    listen('update-downloaded', (info) => {
      if (!release || info.version !== state.version || state.phase === 'failed') {
        fail(new Error('My prepared desktop version changed. Check for updates again.'))
        return
      }
      // Revalidating a cached package should preserve the owner's reminder date.
      const cached = !transferred && previous?.stage === 'ready' &&
        previous.from === currentVersion && previous.release.version === info.version
      const readyAt = cached && previous.readyAt ? previous.readyAt : Date.now()

      publish({ phase: 'ready', readyAt, progress: null, error: null })
      void save('ready').catch(fail)
    })
    listen('error', fail)
  }
  const run = (operation: () => Promise<DesktopUpdateSnapshot>): Promise<DesktopUpdateSnapshot> => {
    if (!engine) {
      throw new Error(state.reason ?? 'This desktop installation does not support automatic updates.')
    }
    pending ??= Promise.resolve().then(operation).catch((error) => {
      fail(error)
      throw error
    }).finally(() => {
      pending = undefined
    })
    return pending
  }
  const controller: DesktopUpdater = {
    state, events,
    supportsPreparedServer(version, protocol) {
      return state.phase === 'ready' && state.version === version && targetProtocol === protocol
    },
    preparedVersion: engine && previous?.stage === 'ready' && previous.from === currentVersion
      ? previous.release.version : null,
    async restore() {
      if (!controller.preparedVersion) {
        return false
      }
      // A receipt is only a hint. Electron must revalidate its cached package.
      return new Promise<boolean>((resolve) => {
        const finish = (ready: boolean): void => {
          clearTimeout(timeout)
          events.off('change', observe)
          resolve(ready)
        }
        const observe = (): void => {
          if (state.phase !== 'checking' && state.phase !== 'downloading') {
            finish(!transferred && state.phase === 'ready' && state.version === controller.preparedVersion && !state.requiredReason)
          }
        }
        const timeout = setTimeout(() => finish(false), RESTORE_TIMEOUT_MS)
        events.on('change', observe)
        void controller.check().then(observe, () => finish(false))
      })
    },
    check() {
      // Keep a verified prepared package pinned until the owner installs it.
      if (['ready', 'installing', 'downloading'].includes(state.phase)) {
        return Promise.resolve(state)
      }
      return run(async () => {
        const result = await engine!.checkForUpdates()
        void result?.downloadPromise?.catch(fail)
        await saved
        return state
      })
    },
    download(version) {
      if (state.phase !== 'available' || state.version !== version) {
        throw new Error('Check my desktop update again before downloading.')
      }
      publish({ phase: 'downloading', error: null })
      return run(async () => {
        await engine!.downloadUpdate()
        return state
      })
    },
    async install(version) {
      if (state.phase !== 'ready' || state.version !== version) {
        throw new Error('My verified desktop update is not ready to install.')
      }
      try {
        publish({ phase: 'installing' })
        await save('installing')
        await beforeInstall?.()
        // Squirrel can reject the replacement after the gateway has closed.
        // The running binary is still the old one and can safely reopen.
        if (onInstallFailure) {
          engine!.once('error', onInstallFailure)
        }
        try {
          engine!.quitAndInstall(false, true)
        } catch (error) {
          if (onInstallFailure) {
            engine!.off('error', onInstallFailure)
            onInstallFailure(error)
          }
          throw error
        }
      } catch (error) {
        fail(error)
        throw error
      }
    },
    start() {
      if (!engine || timer) {
        return
      }
      const check = async (): Promise<void> => {
        await controller.check().catch(() => undefined)
        if (!closed) {
          timer = setTimeout(check, UPDATE_CHECK_INTERVAL_MS + Math.floor(Math.random() * UPDATE_CHECK_JITTER_MS))
          timer.unref()
        }
      }
      timer = setTimeout(check, INITIAL_CHECK_DELAY_MS)
      timer.unref()
    },
    close() {
      closed = true
      clearTimeout(timer)
      clearTimeout(publishTimer)
      for (const remove of listeners) {
        remove()
      }
      events.removeAllListeners()
    }
  }
  return controller
}

/**
 * Restricts update commands to the authenticated local gateway. Neither package
 * URLs nor filesystem paths can be supplied by page content.
 */
export function desktopUpdatesAPI(controller: DesktopUpdater, coreStatus: () => Promise<UpdateState | null>,
  relaunch?: () => void): HostAPI {
  let restarting = false
  return async (request, response, url, readBody) => {
    const action = url.pathname.split('/').at(-1)
    if (request.method === 'GET' && action === 'core') {
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(await coreStatus()))
      return
    }
    if (request.method === 'GET' && action === 'events') {
      streamState(response, controller)
      return
    }
    if (request.method === 'GET' && action === 'state') {
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(controller.state))
      return
    }
    if (request.method !== 'POST') {
      response.writeHead(405).end()
      return
    }
    const body = JSON.parse((await readBody(request, 4_096)).toString() || '{}')
    if (action === 'relaunch' && relaunch && typeof body.id === 'string') {
      // Only a completed local server update may trigger a Desktop relaunch.
      const receipt = await coreStatus()
      if (restarting || !receipt || receipt.id !== body.id || receipt.phase !== UpdatePhase.Completed) {
        throw Object.assign(new Error('My server update is not complete.'), { status: 409 })
      }
      restarting = true
      response.once('finish', relaunch)
    } else if (action === 'check') {
      await controller.check()
    } else if (action === 'download' && typeof body.version === 'string') {
      // Acknowledge before a potentially long download. Events carry progress.
      void controller.download(body.version).catch(() => undefined)
    } else if (action === 'install' && typeof body.version === 'string') {
      if (controller.state.phase !== 'ready' || controller.state.version !== body.version) {
        throw Object.assign(new Error('My desktop update is not ready.'), { status: 409 })
      }
      response.once('finish', () => {
        void controller.install(body.version).catch(console.error)
      })
    } else {
      response.writeHead(404).end()
      return
    }
    response.writeHead(202, { 'content-type': 'application/json' }).end(JSON.stringify(controller.state))
  }
}
