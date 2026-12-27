import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'


import { CODEBASE_PATH, LEON_HOME_PATH, GITHUB_URL } from '@/constants'
import { FileHelper } from '@/helpers/file-helper'
import { FileDownloader } from '@@/bridges/runtime/nodejs/file-downloader'
import { RuntimeHelper } from '@/helpers/runtime-helper'
import { getActiveProfileName } from '@/core/profile-runtime/profile-context'
import { serverBusy } from '@/core/server-lifecycle'
import { isMainVersion, requiredUpdateReason } from '@@/scripts/distribution/release-version.js'
import { currentRuntime, readRuntimeFeed, selectRuntimeAsset, installRuntimeArchive, runtimeEnvironment } from '@@/scripts/distribution/runtime.js'
import { runSetupProcess } from '@@/scripts/update/setup-process.js'
import { getUpdateStatePath } from '@@/scripts/update/paths.js'
import { parseReleaseNotes } from './release-notes'
import { createReleaseSource } from './release-source'
import { recordUpdateProgress, finishUpdateProgress } from '@@/scripts/update/progress.js'
import { publicUpdateState, UpdatePhase, type UpdateCheck, type UpdateJob, type UpdateSnapshot, type RuntimeUpdateJob } from '@@/bridges/runtime/contracts/updates'

const execute = promisify(execFile)
const semver = createRequire(import.meta.url)('semver') as {
  valid: (value: string) => string | null
  gt: (left: string, right: string) => boolean
  eq: (left: string, right: string) => boolean
}
const REQUEST_TIMEOUT_MS = 15_000
const MAXIMUM_RELEASE_NOTES = 100_000

interface PublishedRelease {
  tag_name: string
  name: string | null
  published_at: string
  body: string | null
  html_url: string
  draft: boolean
  policy?: Parameters<typeof requiredUpdateReason>[0]
  runtime?: { manifest: unknown, baseURL: string }
}

interface UpdateServiceOptions {
  root?: string
  home?: string
  managed?: boolean
  repository?: string
  releases?: () => Promise<PublishedRelease[]>
  runtimeHome?: string
  runtimeAssets?: (tag: string) => Promise<{ manifest: unknown, baseURL: string }>
}

/**
 * Owns one host-wide update decision; profiles authenticate requests but never
 * choose command text, paths, remotes or revisions to execute.
 */
export class UpdateService {
  private readonly root: string
  private readonly statePath: string
  private readonly repository: string
  private readonly managed: boolean
  private readonly releases: () => Promise<PublishedRelease[]>
  private checking: Promise<UpdateCheck> | null = null
  private latest: UpdateCheck | null = null
  private applying = false
  private startingDownload: Promise<void> | null = null
  private preparation: Promise<void> | null = null
  private readonly runtimeHome: string | undefined
  private readonly runtimeAssets: UpdateServiceOptions['runtimeAssets']
  private runtimeAsset: RuntimeUpdateJob['asset'] | null = null

  public constructor(options: UpdateServiceOptions = {}) {
    this.root = path.resolve(options.root ?? CODEBASE_PATH)
    this.runtimeHome = options.runtimeHome ?? process.env['LEON_RUNTIME_HOME']
    this.statePath = getUpdateStatePath(options.home ?? LEON_HOME_PATH, this.root, this.runtimeHome)
    this.repository = options.repository ?? `${GITHUB_URL}.git`
    this.managed = options.managed ?? process.env['LEON_MANAGED_LAUNCHER'] === 'true'
    this.runtimeAssets = options.runtimeAssets
    const read = createReleaseSource(path.dirname(this.statePath))
    this.releases = options.releases ?? (async (): Promise<PublishedRelease[]> => {
      const runtime = await readRuntimeFeed(GITHUB_URL, read)
      const { tag, release } = runtime

      return [{
        tag_name: tag, name: release.title, body: release.notes, published_at: release.date,
        html_url: `${GITHUB_URL}/releases/tag/${tag}`, draft: false, runtime, policy: release
      }]
    })
  }

  private async git(...args: string[]): Promise<string> {
    return (await execute('git', args, {
      cwd: this.root, timeout: REQUEST_TIMEOUT_MS, maxBuffer: 1_048_576, windowsHide: true
    })).stdout.trim()
  }

  private async version(): Promise<string> {
    return (JSON.parse(await fs.readFile(path.join(this.root, 'package.json'), 'utf8')) as { version: string }).version
  }

  private async job(): Promise<UpdateJob | null> {
    try {
      return JSON.parse(await fs.readFile(this.statePath, 'utf8')) as UpdateJob
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return null
      }
      throw error
    }
  }

  /**
   * Exposes public status without publishing local paths or setup environment.
   */
  public async snapshot(): Promise<UpdateSnapshot> {
    const job = await this.job()
    const installed = job && (job.phase === UpdatePhase.Completed || job.phase === UpdatePhase.Restarting) &&
      job.version === await this.version()
    if (job?.phase === UpdatePhase.Restarting && !('kind' in job)) {
      job.phase = installed ? UpdatePhase.Completed : UpdatePhase.Failed
      if (!installed) {
        job.error = 'My installed version does not match the requested update.'
      }
      finishUpdateProgress(job)
      await FileHelper.writeAtomicJSON(this.statePath, job)
      this.latest = null
    }

    return {
      check: this.latest, busy: serverBusy(), state: publicUpdateState(job),
      ...(installed && job.phase === UpdatePhase.Completed && job.release?.version === job.version && { installed: job.release })
    }
  }

  /**
   * Coalesces manual and scheduled checks against published release metadata.
   */
  public check(): Promise<UpdateCheck> {
    this.checking ??= this.findRelease().finally(() => {
      this.checking = null
    })

    return this.checking
  }

  private async findRelease(): Promise<UpdateCheck> {
    const currentVersion = await this.version()
    if (!semver.valid(currentVersion)) {
      throw new Error('I could not determine my installed version.')
    }
    const candidates = (await this.releases()).filter((release) => !release.draft
      && isMainVersion(release.tag_name)
      && semver.gt(release.tag_name, currentVersion))
      .sort((left, right) => semver.gt(left.tag_name, right.tag_name) ? -1 : 1)
    const release = candidates[0]
    if (release && !Number.isFinite(Date.parse(release.published_at))) {
      throw new Error('The published release information is incomplete. Please try again later.')
    }
    let reason = this.managed ? null : 'I need to be started with pnpm start before I can install updates.'
    this.runtimeAsset = null
    if (this.runtimeHome) {
      try {
        const current = await currentRuntime(this.runtimeHome)
        if (await fs.realpath(current.root) !== await fs.realpath(this.root)) {
          reason = 'I can update only my active managed runtime.'
        }
        if (release) {
          const payload = release.runtime ?? await this.runtimeAssets?.(release.tag_name)
          if (!payload) {
            throw new Error('The server update is missing its verified manifest.')
          }
          this.runtimeAsset = selectRuntimeAsset(payload.manifest, release.tag_name.startsWith('v') ? release.tag_name.slice(1) : release.tag_name, undefined, payload.baseURL)
        }
      } catch (error) {
        reason = error instanceof Error ? error.message : 'I could not verify the runtime release.'
      }
    } else {
      try {
        const top = await fs.realpath(await this.git('rev-parse', '--show-toplevel'))
        if (top !== await fs.realpath(this.root)) {
          reason = 'I can only update an installation at its Git repository root.'
        }
        if (await this.git('status', '--porcelain')) {
          reason = 'I need your local changes committed or moved aside before I can update this checkout.'
        }
      } catch {
        reason = 'I can install updates in Git-clone installations.'
      }
    }
    const requiredReason = release?.policy && requiredUpdateReason(release.policy, release.tag_name, 'server', currentVersion)
    this.latest = {
      currentVersion, channel: 'main',
      canInstall: reason === null, reason,
      release: release ? {
        ...(requiredReason && { requiredReason }),
        tag: release.tag_name, version: semver.valid(release.tag_name)!,
        title: release.name || release.tag_name, publishedAt: release.published_at,
        markdown: (release.body ?? '').slice(0, MAXIMUM_RELEASE_NOTES), url: release.html_url,
        ...parseReleaseNotes((release.body ?? '').slice(0, MAXIMUM_RELEASE_NOTES))
      } : null
    }

    return this.latest
  }

  /**
   * Only packaged installations download in the background. Leave Git checkouts
   * untouched and keep a verified candidate pinned until the owner restarts.
   */
  public async downloadAvailable(check: UpdateCheck): Promise<void> {
    if (!this.runtimeHome || !check.canInstall || !check.release) {
      return
    }
    // Startup and manual checks must see the same job before either returns.
    this.startingDownload ??= this.startDownload(check.release.tag).finally(() => {
      this.startingDownload = null
    })

    return this.startingDownload
  }

  private async startDownload(tag: string): Promise<void> {
    const job = await this.job()
    if (this.applying || (job && job.phase !== UpdatePhase.Completed && job.phase !== UpdatePhase.Failed)) {
      return
    }
    // Return as soon as staging starts so manual checks can show live progress.
    await this.prepare(tag)
  }

  /** Waits for the archive and its dependencies without stopping the server. */
  public async waitUntilPrepared(): Promise<void> {
    await this.preparation
  }

  /**
   * Authorize exactly the prepared update shown by the client. Older clients
   * send only a reviewed tag and explicitly request installation in one call.
   */
  public async schedule(tag: string, id?: string, beforeRestart?: () => void): Promise<UpdateSnapshot> {
    if (!id) {
      const previous = await this.job()
      if (previous?.tag !== tag || (previous.phase !== UpdatePhase.Ready && previous.phase !== UpdatePhase.Preparing)) {
        await this.prepare(tag)
      }
      await this.waitUntilPrepared()
    }
    if (!this.managed || this.applying) {
      throw new Error('I’m not ready to restart for this update.')
    }
    this.applying = true
    try {
      const job = await this.job()
      if (job?.phase !== UpdatePhase.Ready || job.tag !== tag || (id && id !== job.id) || job.root !== this.root) {
        throw new Error('My prepared update changed. Please check again.')
      }
      if ('kind' in job) {
        if (job.installation !== this.runtimeHome || job.expectedVersion !== await this.version()) {
          throw new Error('My installed version changed. Please check again.')
        }
      } else if (await this.git('rev-parse', 'HEAD') !== job.expectedHead || await this.git('status', '--porcelain')) {
        throw new Error('I need an unchanged, clean checkout before applying this update.')
      }
      if (serverBusy()) {
        throw new Error('Let me finish my current work before I restart.')
      }
      beforeRestart?.()
      job.profile = getActiveProfileName()
      job.phase = UpdatePhase.Scheduled
      await FileHelper.writeAtomicJSON(this.statePath, job)
      return this.snapshot()
    } finally {
      this.applying = false
    }
  }

  /**
   * Stage a verified release while the current server keeps serving clients.
   * Only a separate install request may schedule a shutdown.
   */
  public async prepare(tag: string): Promise<UpdateSnapshot> {
    if (this.applying) {
      throw new Error('I’m already preparing an update.')
    }
    this.applying = true
    try {
      const previous = await this.job()
      if (previous && [UpdatePhase.Preparing, UpdatePhase.Ready, UpdatePhase.Scheduled, UpdatePhase.Installing, UpdatePhase.Restarting].some((phase) => phase === previous.phase)) {
        throw new Error('I’m already updating.')
      }
      const release = this.latest?.release
      if (!release || release.tag !== tag) {
        throw new Error('Check for updates again before installing this release.')
      }
      const reviewedAsset = this.runtimeAsset
      const check = await this.check()
      if (!check.canInstall || check.release?.tag !== tag) {
        throw new Error(check.reason ?? 'The available release changed. Check for updates again.')
      }
      // Retain the reviewed notes even if the feed advances while Leon restarts.
      const { title, version, date, highlights, changelog, requiredReason } = check.release
      const receipt = { release: { title, version, ...(date && { date }), highlights, changelog },
        ...(requiredReason && { requiredReason }) }
      if (this.runtimeHome) {
        const installation = this.runtimeHome
        const asset = this.runtimeAsset
        if (!asset || !reviewedAsset || asset.sha256 !== reviewedAsset.sha256 || asset.bytes !== reviewedAsset.bytes ||
          asset.url !== reviewedAsset.url) {
          throw new Error('The runtime payload changed. Check for updates again before installing.')
        }
        const job: UpdateJob = {
          ...receipt,
          id: randomUUID(), tag, kind: 'runtime', phase: UpdatePhase.Preparing, version: asset.version, error: null,
          root: this.root, installation: this.runtimeHome, expectedVersion: check.currentVersion,
          asset, profile: getActiveProfileName()
        }
        recordUpdateProgress(job, 'downloading')
        await FileHelper.writeAtomicJSON(this.statePath, job)
        // Acknowledgement is independent of download duration. The server stays
        // available until the accepted job finishes staging and clients can
        // observe failures through the ordinary status endpoint.
        const accepted = await this.snapshot()
        this.preparation = (async (): Promise<void> => {
          let lastProgress = 0
          let writing = Promise.resolve()
          let writeError: unknown
          // Progress callbacks cannot await disk writes. Persist their snapshots
          // in order so a late progress event cannot overwrite the ready state.
          const queueProgress = (): void => {
            const snapshot = structuredClone(job)
            writing = writing.then(() => FileHelper.writeAtomicJSON(this.statePath, snapshot)).catch((error: unknown) => {
              writeError = error
            })
          }

          try {
            const runtime = await installRuntimeArchive({ installation, asset,
              download: FileDownloader.downloadFile.bind(FileDownloader),
              onStage: async (stage): Promise<void> => {
                await writing
                recordUpdateProgress(job, stage)
                await FileHelper.writeAtomicJSON(this.statePath, job)
              },
              onProgress: (progress): void => {
                if (Date.now() - lastProgress < 250 && progress.downloadedBytes !== progress.totalBytes) {
                  return
                }
                lastProgress = Date.now()
                recordUpdateProgress(job, 'downloading', progress)
                queueProgress()
              }
            })
            await writing
            if (writeError) {
              throw writeError
            }
            // Resolve version-local packages before offering a restart. Profile
            // settings, owner extensions and migrations wait for the server to stop.
            const environment = runtimeEnvironment(runtime, installation, { ...process.env, LEON_PROFILE: job.profile })
            recordUpdateProgress(job, 'preparing')
            await FileHelper.writeAtomicJSON(this.statePath, job)
            await runSetupProcess(runtime, runtime.dependencies, environment, (detail: string) => {
              recordUpdateProgress(job, 'preparing', { detail })
              queueProgress()
            })
            await writing
            if (writeError) {
              throw writeError
            }
            job.desktopProtocolVersion = runtime.manifest.desktopProtocolVersion
            job.readyAt = Date.now()
            job.phase = UpdatePhase.Ready
            finishUpdateProgress(job)
            await FileHelper.writeAtomicJSON(this.statePath, job)
          } catch (error) {
            await writing
            job.phase = UpdatePhase.Failed
            finishUpdateProgress(job)
            job.error = error instanceof Error ? error.message : String(error)
            await FileHelper.writeAtomicJSON(this.statePath, job)
            throw error
          }
        })().finally(() => {
          this.applying = false
        })
        // HTTP delivery can fail before a caller awaits preparation; retain the
        // rejection for the host without creating an unhandled promise.
        void this.preparation.catch(() => undefined)
        return accepted
      }
      await this.git('check-ref-format', `refs/tags/${tag}`)
      const expectedHead = await this.git('rev-parse', 'HEAD')
      await this.git('fetch', '--no-tags', this.repository, `refs/tags/${tag}`)
      const revision = await this.git('rev-parse', 'FETCH_HEAD^{commit}')
      try {
        await this.git('merge-base', '--is-ancestor', expectedHead, revision)
      } catch {
        throw new Error('This release cannot fast-forward your checkout. I have kept your local commits.')
      }
      const target = JSON.parse(await this.git('show', `${revision}:package.json`)) as { version: string }
      if (!semver.valid(target.version) || !semver.eq(target.version, release.version)) {
        throw new Error('The release version does not match its source. I have not changed your checkout.')
      }
      const job: UpdateJob = {
        ...receipt, id: randomUUID(), tag, phase: UpdatePhase.Ready, readyAt: Date.now(),
        version: release.version, error: null,
        root: this.root, expectedHead, revision, pnpm: RuntimeHelper.getPNPMBinPath(), profile: getActiveProfileName()
      }
      await FileHelper.writeAtomicJSON(this.statePath, job)

      this.applying = false
      return this.snapshot()
    } catch (error) {
      this.applying = false
      throw error
    }
  }
}

export const UPDATE_SERVICE = new UpdateService()
