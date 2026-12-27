import { getLinuxDistribution, getMachineKind } from '../../../bridges/runtime/nodejs/machine'
import type { WriteStream } from 'node:fs'
import { finished } from 'node:stream/promises'
import { mkdir, open, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { LEON_HOME_PATH, LEON_PROFILE_NAME, getProfilePaths, YAML, dotenv,
  FileDownloader, INSTALLATION_HELP, startSetupReporting, classifySetupFailure, isOnboardingFailure,
  readRuntimeFeed, listRuntimeReleases, readRuntimeMetadata, readRuntimeManifest, installRuntimeArchive,
  currentRuntime, activateRuntime, runtimeEnvironment, acquireRuntimeLock, getUpdateStatePath,
  semver, writeRuntimeJSON, UPDATE_STAGE_LABELS } from '../runtime/bootstrap-runtime.mjs'
import contract from '../runtime/bootstrap-contract.mjs'
import { createProgressStore, SetupPhase, type ProgressStore } from './progress.js'
import { installOnLaunch } from './launch-updates.js'
import type { DesktopUpdater } from './updates.js'
import { runCommand } from './process.js'
import { controlCore, createCoreService, isRunnerAlive, stopCoreAndWait, type CoreService } from './service.js'
import { assertCoreCompatibility, CoreCompatibilityError, resolveCoreAsset, supportsCore } from './compatibility.js'
import { SHARE_METRICS_FLAG } from '../../../bridges/runtime/contracts/desktop-setup'
import { DESKTOP_CORE_PROTOCOL_VERSION } from '../../../bridges/runtime/contracts/desktop-client'
import type { CoreRuntime, RuntimeAsset, InstallStep, OnboardingFailure } from '../runtime/bootstrap-runtime.mjs'
import type { DesktopDeviceRuntime, HostError, ServiceConfiguration } from './types.js'
import { publicUpdateState, UpdatePhase, UpdateStage, type RuntimeUpdateJob, type UpdateState, type UpdateJob } from '../../../bridges/runtime/contracts/updates'

interface BootstrapDependencies {
  confirmServerSwitch?: (toSource: boolean) => Promise<boolean>
  initialPort?: number
  probe?: typeof coreReady
  command?: typeof runCommand
  service?: typeof createCoreService
  asset?: (signal: AbortSignal) => Promise<RuntimeAsset>
}
interface InstallationSettings {
  codebase?: string
  runtimeHome?: string
  startAtLogin?: boolean
}
export interface BootstrapController {
  readonly configuring: boolean
  store: ProgressStore
  desktopInstall?: string
  start: (options?: { restart?: boolean }) => Promise<void>
  cancel: () => void
  setStartup: (enabled: boolean) => Promise<void>
  stop: () => Promise<void>
  updateState: () => Promise<UpdateState | null>
  frontend: () => Promise<string | undefined>
  deviceRuntime: (signal: AbortSignal) => Promise<DesktopDeviceRuntime>
  deviceOwnerCredential: (backend: string) => Promise<string | undefined>
  readonly log: string | undefined
  close: () => Promise<void>
}

const SERVER_EXIT_MESSAGE = 'My server exited during startup. Open server logs for details, then retry.'
const STARTUP_TIMEOUT_MS = 120_000
const READY_INTERVAL_MS = 500
const MAXIMUM_READINESS_BYTES = 16_384

const STAGE_FAILURE: Partial<Record<InstallStep, OnboardingFailure>> = {
  download: 'download',
  extracting: 'archive_extraction',
  provisioning: 'runtime_provisioning',
  start: 'server_startup'
}

/**
 * Reads the shared receipt used by the detached server supervisor.
 */
async function readUpdateJob(statePath: string): Promise<UpdateJob | null> {
  return readFile(statePath, 'utf8').then(JSON.parse).catch((error) => {
    if ((error as HostError).code === 'ENOENT') {
      return null
    }
    throw error
  })
}

/**
 * Uses the small public authentication endpoint without loading profile content.
 */
export async function coreReady(origin: string | undefined, signal?: AbortSignal): Promise<boolean> {
  if (!origin) {
    return false
  }
  try {
    const response = await fetch(new URL('/api/v1/profile-auth', origin), {
      signal: AbortSignal.any([signal ?? new AbortController().signal, AbortSignal.timeout(2_000)]), redirect: 'error'
    })
    if (!response.ok || !response.body) {
      return false
    }
    let size = 0
    const chunks = []
    for await (const chunk of response.body) {
      size += chunk.length
      if (size > MAXIMUM_READINESS_BYTES) {
        return false
      }
      chunks.push(chunk)
    }
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (typeof value.authenticated !== 'boolean' || !(value.profile_name === null || typeof value.profile_name === 'string')) {
      return false
    }
    assertCoreCompatibility(value)
    return true
  } catch (error) {
    if (error instanceof CoreCompatibilityError) {
      throw error
    }
    return false
  }
}

/**
 * Resolves the same profile port for the gateway and its managed server process.
 */
export async function profileOrigin(initialPort = contract.defaultPort): Promise<string> {
  const config = await readFile(getProfilePaths().config, 'utf8').then(YAML.parse).catch((error) => {
    if ((error as HostError).code === 'ENOENT') {
      return {}
    }
    throw error
  })
  const port = config?.server?.port ?? initialPort
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('My profile server port is invalid')
  }
  return `http://127.0.0.1:${port}`
}

/**
 * Installs built server releases into a shared version store, independent of the
 * desktop bundle and owner profiles. Host-only adapters support local fixtures.
 */
export async function createBootstrap({ dependencies = {}, origin, updater, diagnostics = false }: {
  diagnostics?: boolean
  updater?: DesktopUpdater
  dependencies?: BootstrapDependencies
  origin?: string | undefined
} = {}): Promise<BootstrapController> {
  const launchedAt = Date.now()
  let firstLaunch = true
  let reporting: ReturnType<typeof startSetupReporting> | undefined
  let installStep: InstallStep = 'setup'
  let preparationFailure: OnboardingFailure | undefined

  function advance(next: InstallStep): void {
    if (installStep !== next) {
      installStep = next
      preparationFailure = undefined
      reporting?.(installStep, 'started')
    }
  }

  const home = LEON_HOME_PATH
  const directory = path.join(home, 'desktop')
  const installation = path.join(home, 'runtimes', 'core')
  const setupLogPath = path.join(directory, 'setup.log')
  const settingsPath = path.join(directory, 'installation.json')
  // Only an explicit source launch may select a checkout. Older versions saved
  // that path alongside release settings in the same Leon home.
  const checkout = process.env['LEON_CODEBASE_PATH']?.trim()
  const lockPath = path.join(directory, 'install.lock')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const saved: InstallationSettings = await readFile(settingsPath, 'utf8').then(JSON.parse).catch((error) => {
    if ((error as HostError).code === 'ENOENT') {
      return {}
    }
    throw error
  })
  const store = createProgressStore()
  if (!saved.runtimeHome) {
    delete saved.codebase
  }
  // First installs use the full configuration view. Existing profiles keep the compact launcher.
  if (!origin && !checkout && !saved.codebase &&
      !await stat(getProfilePaths().config).catch((error: HostError) => {
        if (error.code !== 'ENOENT') {
          throw error
        }
        return null
      })) {
    const distribution = getLinuxDistribution()
    const shareMetrics = !diagnostics && process.env['CI'] !== 'true'
    store.update({ firstRun: { machine: 'computer', distribution, shareMetrics } })
    void getMachineKind().then((machine) => {
      if (store.state.firstRun) {
        store.update({ firstRun: { ...store.state.firstRun, machine } })
      }
    })
  }
  store.addSecrets(await readFile(getProfilePaths().dotEnv, 'utf8').then(dotenv.parse).catch((error) => {
    if ((error as HostError).code === 'ENOENT') {
      return {}
    }
    throw error
  }))
  store.update({ installation: checkout || saved.codebase || null, service: saved.startAtLogin === true })
  const probe = dependencies.probe ?? coreReady
  const command = dependencies.command ?? runCommand
  const createService = dependencies.service ?? createCoreService
  const persist = (): Promise<void> => writeFile(settingsPath, JSON.stringify(saved, null, 2) + '\n', { mode: 0o600 })
  let setupOutput: WriteStream | undefined
  let setupLog: string | undefined
  let operation: AbortController | undefined
  let pending: Promise<void> | undefined
  let service: CoreService | undefined
  let server: string | undefined
  let activeRuntime: CoreRuntime | null = null

  // Keep one local transcript per setup attempt. Ordinary launches leave it intact.
  async function beginSetupLog(): Promise<void> {
    try {
      const file = await open(setupLogPath, 'w', 0o600)
      setupOutput = file.createWriteStream()
      setupOutput.on('error', (error) => {
        console.warn('Could not write setup log', error)
      })
      setupLog = setupLogPath
      store.update({ logAvailable: true })
    } catch (error) {
      console.warn('Could not open setup log', error)
    }
  }

  function logSetup(line: string): void {
    if (line && setupOutput?.writable) {
      setupOutput.write(`${new Date().toISOString()} ${store.redact(line)}\n`)
    }
  }

  async function step<T>(id: string, label: string, execute: () => Promise<T>): Promise<T> {
    const signal = operation!.signal

    signal.throwIfAborted()
    if (!setupOutput && (id === 'release' || id === 'prepare')) {
      await beginSetupLog()
    }
    logSetup(label)
    if (id === 'download' || id === 'prepare' || id === 'start') {
      advance(id)
    }
    store.step(id, label, { phase: SetupPhase.Running, value: null, total: null })
    const result = await execute()
    signal.throwIfAborted()
    store.step(id, label, { phase: SetupPhase.Complete })
    return result
  }

  async function releaseAsset(signal: AbortSignal): Promise<RuntimeAsset> {
    const read = (url: string): Promise<unknown> => readRuntimeMetadata(url, { signal })
    const feed = await readRuntimeFeed(contract.repository, read)

    return resolveCoreAsset(feed,
      () => listRuntimeReleases(new URL(contract.repository).pathname.slice(1), read),
      (url) => readRuntimeManifest(url, { signal }))
  }

  async function runningConfiguration(): Promise<ServiceConfiguration | undefined> {
    if (origin) {
      return undefined
    }

    const config: ServiceConfiguration | null = await readFile(path.join(directory, 'service/core.json'), 'utf8').then(JSON.parse).catch(() => null)
    if (config && (await controlCore(config))?.running) {
      return config
    }

    return undefined
  }

  async function downloadRuntime(asset: RuntimeAsset, signal: AbortSignal): Promise<CoreRuntime> {
    let installationStage: 'download' | 'verifying' | 'extracting' | 'provisioning' = 'download'
    const runtime = await step('download', 'Downloading and verifying my server', () => installRuntimeArchive({
      installation, asset, signal, download: FileDownloader.downloadFile.bind(FileDownloader),
      onStage: (stage) => {
        if (stage === 'downloading') {
          store.step('download', 'Downloading my server', { sublabel: asset.name })
        } else {
          store.step(installationStage, installationStage === 'download' ? 'Downloading my server' : UPDATE_STAGE_LABELS[installationStage], { phase: SetupPhase.Complete })
          logSetup(UPDATE_STAGE_LABELS[stage])
          advance(stage)
          installationStage = stage
          store.step(stage, UPDATE_STAGE_LABELS[stage], { phase: SetupPhase.Running, value: null, total: null })
        }
      },
      onExtract: (percent) => store.step('extracting', UPDATE_STAGE_LABELS.extracting, {
        value: percent, total: 100, sublabel: asset.name
      }),
      onProgress: (value) => store.step('download', 'Downloading my server', {
        value: value.downloadedBytes, total: value.totalBytes ?? asset.bytes, sublabel: asset.name }),
      onBinary: (name, phase, file, progress) => {
        reporting?.preparation.binary(name, phase)
        const id = `binary:${name}`
        // Cache hits only send a completion. They aren't installs in the launcher.
        if (!store.state.firstRun && phase === SetupPhase.Complete && !store.state.steps.some((item) => item.id === id)) {
          return
        }
        store.step(id, name, {
          group: 'provisioning', phase, sublabel: file ?? null,
          value: progress?.downloadedBytes ?? null, total: progress?.totalBytes ?? null
        })
      }
    }))

    // Verify the extracted release before changing any profile or active runtime.
    assertCoreCompatibility({ version: runtime.manifest.version,
      desktop_protocol_version: runtime.manifest.desktopProtocolVersion })
    store.step(installationStage, installationStage === 'download' ? 'Downloading my server' : UPDATE_STAGE_LABELS[installationStage], { phase: SetupPhase.Complete })
    return runtime
  }

  async function prepareRuntime(runtime: CoreRuntime, signal: AbortSignal): Promise<void> {
    const args = store.state.firstRun?.shareMetrics ? [runtime.setup, SHARE_METRICS_FLAG] : [runtime.setup]
    let activeTask: string | undefined
    await step('prepare', 'Preparing my profiles', () => command(runtime.node, args, {
      cwd: runtime.root, env: { ...runtimeEnvironment(runtime, installation), LEON_PROFILE: LEON_PROFILE_NAME, LEON_SETUP_PROGRESS: 'json' },
      signal, onLine: (line) => {
        try {
          const event = JSON.parse(line)
          if (event.kind === 'leon:setup' && event.phase === 'installing') {
            reporting?.preparation.installing(event.tool, event.manager)
            return
          }
          if (event.kind === 'leon:setup' && event.phase === 'measurement') {
            reporting?.preparation.record(event.sample)
            return
          }
          if (event.kind === 'leon:setup' && event.phase === 'failed' && !event.id) {
            if (isOnboardingFailure(event.reason) && event.reason !== 'unknown') {
              preparationFailure = event.reason
            }
            return
          }
          if (event.kind === 'leon:setup' && event.phase === 'configuration' &&
              (event.id === 'vibes' || event.id === 'tools')) {
            advance(event.id)
            store.update({ preparing: event.id })
            return
          }
          if (event.kind === 'leon:setup' && event.phase === 'task' && event.id && event.label) {
            reporting?.preparation.task(event.id, event.complete === true)
            logSetup(event.label)
            const id = `task:${event.id}`
            activeTask = event.complete ? undefined : id
            store.step(id, event.label, {
              group: store.state.preparing ?? 'prepare',
              phase: event.complete ? SetupPhase.Complete : SetupPhase.Running,
              sublabel: null, value: null, total: null
            })
            return
          }
          if (event.kind === 'leon:setup' && event.phase === 'download' && activeTask) {
            const task = store.state.steps.find((item) => item.id === activeTask)
            if (task && typeof event.fileName === 'string') {
              store.step(task.id, task.label, {
                sublabel: store.redact(path.basename(event.fileName)),
                value: event.downloadedBytes, total: event.totalBytes
              })
            }
            return
          }
          if (event.kind === 'leon:setup' && event.id && event.label) {
            store.step(`prepare:${event.id}`, event.label, { phase: event.phase === 'message' ? SetupPhase.Complete : event.phase })
            return
          }
        } catch {
          // Non-structured subprocess details remain available on demand.
        }
        logSetup(line)
        store.detail('prepare', line)
      }
    }))
  }

  async function installPrepared(signal: AbortSignal): Promise<void> {
    if (!firstLaunch || !updater || !service?.configuration.runtimeHome || !server) {
      return
    }
    firstLaunch = false
    const backend = server
    const job = await controller.updateState()
    const prepared = job?.phase === UpdatePhase.Ready ? job : null
    if (!prepared && !updater.preparedVersion) {
      return
    }

    await step('update', 'Checking my prepared update', async () => {
      const version = await installOnLaunch({
        server: backend, signal, launchedAt, updater, prepared, readReceipt: controller.updateState,
        credential: await controller.deviceOwnerCredential(backend),
        status: ({ phase, progress }) => {
          const installing = 'Installing my server update'
          if (phase === UpdatePhase.Installing && progress?.phase === UpdateStage.Downloading) {
            store.step('update-install', 'Downloading my update', {
              sublabel: 'update', value: progress.downloadedBytes, total: progress.totalBytes
            })
          } else if (phase === UpdatePhase.Scheduled || phase === UpdatePhase.Installing) {
            store.step('update-install', installing, { sublabel: null })
          } else if (phase === UpdatePhase.Restarting || phase === UpdatePhase.Completed) {
            store.step('update-install', installing, { phase: SetupPhase.Complete, sublabel: null })
            store.step('update-restart', 'Restarting my server', {
              phase: phase === UpdatePhase.Completed ? SetupPhase.Complete : SetupPhase.Running
            })
          } else if (phase === UpdatePhase.Failed) {
            const last = store.state.steps.at(-1)
            if (last?.id === 'update-install' || last?.id === 'update-restart') {
              store.step(last.id, 'Update failed', { phase: SetupPhase.Failed, sublabel: null })
            }
          }
        }
      })
      if (version) {
        controller.desktopInstall = version
      }
    })
  }

  async function run(restart: boolean): Promise<void> {
    const signal = operation!.signal
    let lock: (() => Promise<void>) | undefined
    let updateLock: (() => Promise<void>) | undefined
    let started = false
    let stopped: ServiceConfiguration | undefined
    let recovery: { statePath: string, job: RuntimeUpdateJob } | undefined
    const stopManaged = async (config: ServiceConfiguration): Promise<void> => {
      await step('restart', 'Restarting my server', async () => {
        await stopCoreAndWait(config)
        stopped = config
      })
    }

    installStep = 'setup'
    preparationFailure = undefined

    try {
      // The application lock serializes UI launches; this also protects installers.
      lock = await acquireRuntimeLock(lockPath)
      setupLog = undefined
      store.update({ phase: SetupPhase.Running, steps: [], preparing: undefined, error: null, logAvailable: false })
      server = origin ?? await profileOrigin(dependencies.initialPort)
      let mismatch: CoreCompatibilityError | undefined
      const ready = await step('instance', 'Checking my local instance', async () => {
        try {
          return await probe(server, signal)
        } catch (error) {
          if (!(error instanceof CoreCompatibilityError)) {
            throw error
          }
          mismatch = error
          return false
        }
      })
      const running = await runningConfiguration()
      const runningHome = running?.environment?.['LEON_HOME']
      let managed = (!origin || new URL(origin).origin === new URL(await profileOrigin()).origin) &&
        running?.environment?.['LEON_PROFILE'] === LEON_PROFILE_NAME && runningHome &&
        await realpath(runningHome).catch(() => null) === await realpath(home) ? running : undefined
      if (ready && dependencies.initialPort && !managed) {
        throw new Error('Another server is using the test port. Start a fresh setup to try again.')
      }
      // A compatible server can still belong to the other installation. Never
      // replace a live supervisor without the owner's consent.
      if (managed && (checkout
        ? managed.runtimeHome || await realpath(managed.codebase) !== await realpath(checkout)
        : !managed.runtimeHome)) {
        if (!await dependencies.confirmServerSwitch?.(Boolean(checkout))) {
          throw new Error('I left the other server running. You can retry when you’re ready to switch.')
        }
        signal.throwIfAborted()
        await stopManaged(managed)
        managed = undefined
        mismatch = undefined
      }
      if (ready && !stopped && !(restart && managed)) {
        service = managed ? await createService({ ...managed, home, profile: LEON_PROFILE_NAME }) : undefined
        await installPrepared(signal)
        store.update({ phase: SetupPhase.Complete, firstRun: undefined, external: !service, server })
        return
      }
      if (mismatch && (!managed || !mismatch.coreVersion)) {
        throw mismatch
      }
      if (running && !managed && !stopped) {
        throw new Error('Another managed server is using this Leon home.')
      }
      if (origin) {
        throw new Error('I could not reach the selected server. Start it, then retry connecting.')
      }
      let codebase: string
      let node: string
      let pnpm: string
      let runtimeHome: string | undefined
      if (checkout) {
        codebase = await realpath(checkout)
        node = managed?.node ?? path.join(home, 'bin/node', process.platform === 'win32' ? 'node.exe' : 'bin/node')
        pnpm = managed?.pnpm ?? path.join(home, 'bin/pnpm', process.platform === 'win32' ? 'pnpm.exe' : 'pnpm')
        await step('source', 'Checking my installation', async () => {
          const source = JSON.parse(await readFile(path.join(codebase, 'package.json'), 'utf8'))
          // The running endpoint also verifies the compiled protocol.
          assertCoreCompatibility({ version: source.version, desktop_protocol_version: DESKTOP_CORE_PROTOCOL_VERSION })
          if (mismatch?.coreVersion && semver.gt(mismatch.coreVersion, source.version)) {
            throw mismatch
          }
          const required = ['server/dist/index.js', 'apps/web/dist/index.html', 'scripts/run-with-managed-node.js']
            .map((file) => path.join(codebase, file))
          if (mismatch) {
            required.push(path.join(codebase, 'server/dist/pre-check.js'), node)
          }
          const files = await Promise.all(required.map((file) => stat(file)))
          if (files.some((file) => !file.isFile())) {
            throw new Error('I need a complete server build before I can start this checkout.')
          }
        })
        if (mismatch && managed) {
          await stopManaged(managed)
        }
      } else {
        if (managed && (!managed.runtimeHome || await realpath(managed.runtimeHome) !== await realpath(installation))) {
          throw mismatch ?? new Error('Another managed installation is using this Leon home.')
        }
        if (store.state.firstRun?.shareMetrics) {
          reporting = startSetupReporting(contract.sourceVersion)
          reporting(installStep, 'started')
        }
        let selected = await currentRuntime(installation).catch((error) => {
          if ((error as HostError).code === 'ENOENT') {
            return null
          }
          throw error
        })
        const previous = selected
        if (!selected || !supportsCore({ version: selected.manifest.version,
          desktop_protocol_version: selected.manifest.desktopProtocolVersion })) {
          const asset = await step('release', 'Finding my server release', () => (dependencies.asset ?? releaseAsset)(signal))
          if (previous && !semver.gt(asset.version, previous.manifest.version)) {
            throw mismatch ?? new Error('I need a Desktop version that supports my installed server.')
          }
          if (mismatch?.coreVersion && semver.gt(mismatch.coreVersion, asset.version)) {
            throw mismatch
          }
          selected = await downloadRuntime(asset, signal)
          if (previous) {
            const statePath = getUpdateStatePath(home, installation, installation)
            await mkdir(path.dirname(statePath), { recursive: true, mode: 0o700 })
            updateLock = await acquireRuntimeLock(`${statePath}.lock`)
            const busy = Object.assign(new Error(INSTALLATION_HELP.installation_locked), {
              setupReason: 'installation_locked'
            })
            const existing = await readUpdateJob(statePath)
            if (existing && [UpdatePhase.Preparing, UpdatePhase.Scheduled, UpdatePhase.Installing, UpdatePhase.Restarting].some((phase) => phase === existing.phase)) {
              // A stopped supervisor cannot still be applying an update under
              // this lock. Its previous selection can be reused for this attempt.
              if (managed || !('kind' in existing) || existing.expectedVersion !== previous.manifest.version) {
                throw busy
              }
            }
            if ((await currentRuntime(installation)).manifest.version !== previous.manifest.version) {
              throw busy
            }
            if (managed) {
              await stopManaged(managed)
            }
            // The detached supervisor can restore the previous version even
            // if Desktop exits before the candidate finishes starting.
            const job: RuntimeUpdateJob = { id: randomUUID(), kind: 'runtime', phase: UpdatePhase.Installing,
              version: asset.version, error: null, root: previous.root, installation,
              expectedVersion: previous.manifest.version, asset, profile: LEON_PROFILE_NAME }
            await writeRuntimeJSON(statePath, job)
            recovery = { statePath, job }
          }
          await prepareRuntime(selected, signal)
          await activateRuntime(installation, selected.manifest.version)
          if (recovery) {
            recovery.job.phase = UpdatePhase.Restarting
            await writeRuntimeJSON(recovery.statePath, recovery.job)
          }
        } else if (mismatch && managed) {
          if (mismatch.coreVersion && semver.gt(mismatch.coreVersion, selected.manifest.version)) {
            throw mismatch
          }
          await stopManaged(managed)
        } else if (store.state.firstRun) {
          // A new profile may share an already installed runtime.
          await prepareRuntime(selected, signal)
        }
        activeRuntime = selected
        codebase = selected.root
        node = selected.node
        pnpm = selected.pnpm
        runtimeHome = installation
      }
      // Restart only after validating the installation. Unlike an explicit stop,
      // replacing the runner keeps the owner's login registration intact.
      if (restart && managed && !stopped) {
        await stopManaged(managed)
      }
      service = await createService({ home, codebase, node, pnpm, runtimeHome, profile: LEON_PROFILE_NAME })
      started = !await controlCore(service.configuration)
      let runnerPid = await step('start', 'Starting my server', () => service!.start())
      setupLog = undefined
      store.update({ logAvailable: true })
      server = await profileOrigin()
      await step('ready', 'Waiting for my server', async () => {
        const deadline = Date.now() + STARTUP_TIMEOUT_MS
        while (true) {
          const update = recovery && await readUpdateJob(recovery.statePath)
          if (update?.id === recovery?.job.id && update?.phase === UpdatePhase.Failed) {
            throw new Error(update.error ?? 'My new server could not start.')
          }
          if (await probe(server, signal) &&
            (!recovery || update?.id === recovery.job.id && update.phase === UpdatePhase.Completed)) {
            return
          }
          // A concurrent launch can hand ownership to another runner.
          if (!isRunnerAlive(runnerPid)) {
            const replacement = await controlCore(service!.configuration)
            if (!replacement?.running) {
              throw new Error(SERVER_EXIT_MESSAGE)
            }
            runnerPid = replacement.pid
          }
          if (Date.now() > deadline) {
            throw Object.assign(new Error('My server did not become ready. Open server logs, then retry.'), { code: 'ETIMEDOUT' })
          }
          await delay(READY_INTERVAL_MS, undefined, { signal })
        }
      })
      if (runtimeHome) {
        Object.assign(saved, { codebase, runtimeHome })
        await persist()
      }
      if (!recovery) {
        // Once ready, the supervisor owns any accepted update even if Desktop quits.
        started = false
        await installPrepared(signal)
      }
      logSetup('Setup complete')
      reporting?.(installStep, 'completed')
      store.update({ phase: SetupPhase.Complete, firstRun: undefined, external: false, server, installation: codebase })
    } catch (error) {
      const failure = preparationFailure ?? classifySetupFailure(error)
      const reason = failure !== 'unknown' ? failure : STAGE_FAILURE[installStep] ?? 'unknown'
      reporting?.(installStep, signal.aborted ? 'cancelled' : 'failed', reason)
      let message = error instanceof Error ? error.message : String(error)
      try {
        if (recovery) {
          const { job, statePath } = recovery
          if ((await currentRuntime(installation)).manifest.version !== job.expectedVersion) {
            if (service && job.phase === UpdatePhase.Restarting) {
              await stopCoreAndWait(service.configuration)
            }
            await activateRuntime(installation, job.expectedVersion)
          }
          await writeRuntimeJSON(statePath, { ...job, phase: UpdatePhase.Failed, error: store.redact(message) })
          activeRuntime = null
        } else if (stopped && started && service) {
          // Release the shared profile port before restoring the prior server.
          await stopCoreAndWait(service.configuration)
        } else if (signal.aborted && started && service) {
          await controlCore(service.configuration, 'stop')
        }
        if (stopped) {
          service = await createService({ ...stopped, home, profile: LEON_PROFILE_NAME })
          await service.start()
        }
      } catch (restoreError) {
        message = `I could not restore my previous server. ${store.redact(restoreError)} (${message})`
      }
      for (const item of store.state.steps) {
        if (item.phase === SetupPhase.Running) {
          store.step(item.id, item.label, { phase: signal.aborted ? SetupPhase.Cancelled : SetupPhase.Failed })
        }
      }
      logSetup(message)
      if (store.state.firstRun && !signal.aborted && !recovery && !stopped && message !== SERVER_EXIT_MESSAGE) {
        message = INSTALLATION_HELP[reason] ?? message
      }
      store.update({ phase: signal.aborted ? SetupPhase.Cancelled : SetupPhase.Failed, error: store.redact(message) })
    } finally {
      if (setupOutput) {
        setupOutput.end()
        await finished(setupOutput).catch(() => {})
        setupOutput = undefined
      }
      await updateLock?.()
      if (lock) {
        await lock()
      }
      reporting = undefined
      operation = undefined
    }
  }

  // A completed install can still be waiting for the owner to connect a model.
  const configuring = Boolean(store.state.firstRun) || (!origin && await readFile(getProfilePaths().onboarding, 'utf8')
    .then((content) => !JSON.parse(content).step)
    .catch(() => false))

  const controller: BootstrapController = { store, configuring,
    start({ restart = false } = {}): Promise<void> {
      if (operation) {
        throw new Error('Setup is already running')
      }
      if (restart && (!service || store.state.external || store.state.phase !== SetupPhase.Complete)) {
        throw new Error('I can restart only the server started by this desktop installation')
      }

      operation = new AbortController()
      pending = run(restart)
      return pending
    },
    cancel(): void {
      operation?.abort(new Error('I cancelled setup. My profiles and completed runtime versions are preserved.'))
    },
    async setStartup(enabled: boolean): Promise<void> {
      if (!service || store.state.external) {
        throw new Error('Startup is available only for my managed local instance')
      }
      await service.setStartup(enabled)
      saved.startAtLogin = enabled
      await persist()
      store.update({ service: enabled })
    },
    async stop(): Promise<void> {
      if (!service || store.state.external) {
        throw new Error('I can stop only the server started by this desktop installation')
      }
      if (saved.startAtLogin) {
        await service.setStartup(false, { keepRunning: false })
        saved.startAtLogin = false
        await persist()
      }
      await controlCore(service.configuration, 'stop')
      store.update({ phase: SetupPhase.Idle, server: null, service: false })
    },
    async updateState(): Promise<UpdateState | null> {
      const config = service?.configuration
      if (!config) {
        return null
      }
      const job = await readUpdateJob(getUpdateStatePath(home, config.codebase, config.runtimeHome))
      return publicUpdateState(job)
    },
    async frontend(): Promise<string | undefined> {
      if (store.state.phase !== SetupPhase.Complete) {
        return undefined
      }
      const runtimeHome = service?.configuration.runtimeHome
      if (runtimeHome) {
        const selection = JSON.parse(await readFile(path.join(runtimeHome, 'active.json'), 'utf8'))
        // Static requests need only the tiny selection pointer. Revalidate the
        // full dependency manifest once when the server activates another version.
        if (activeRuntime?.manifest.version !== selection.version) {
          activeRuntime = await currentRuntime(runtimeHome)
          assertCoreCompatibility({ version: activeRuntime.manifest.version,
            desktop_protocol_version: activeRuntime.manifest.desktopProtocolVersion })
        }
        return activeRuntime!.frontend
      }
      return service ? path.join(service.configuration.codebase, 'apps/web/dist') : undefined
    },
    async deviceRuntime(signal): Promise<DesktopDeviceRuntime> {
      const config = service?.configuration
      const environment = { LEON_HOME: home, LEON_PROFILE: LEON_PROFILE_NAME }
      if (checkout) {
        const root = await realpath(checkout)
        const node = config?.node ?? path.join(home, 'bin/node', process.platform === 'win32' ? 'node.exe' : 'bin/node')

        await stat(path.join(root, 'server/dist/satellite.js'))
        return { node, root, environment: { ...environment, LEON_CODEBASE_PATH: root } }
      }

      const runtimeHome = config?.runtimeHome ?? installation
      const unlock = await acquireRuntimeLock(lockPath)
      try {
        let runtime = await currentRuntime(runtimeHome).catch((error: HostError) => {
          if (error.code !== 'ENOENT') {
            throw error
          }
          return null
        })
        if (!runtime) {
          const asset = await (dependencies.asset ?? releaseAsset)(signal)
          runtime = await installRuntimeArchive({
            installation: runtimeHome, asset, signal, download: FileDownloader.downloadFile.bind(FileDownloader)
          })
          const prepared = { ...runtimeEnvironment(runtime, runtimeHome), ...environment }
          await command(runtime.node, [runtime.setup], { cwd: runtime.root, env: prepared, signal })
          await activateRuntime(runtimeHome, runtime.manifest.version)
        }

        assertCoreCompatibility({ version: runtime.manifest.version,
          desktop_protocol_version: runtime.manifest.desktopProtocolVersion })
        return { node: runtime.node, root: runtime.root,
          environment: { ...runtimeEnvironment(runtime, runtimeHome), ...environment } }
      } finally {
        unlock()
      }
    },
    async deviceOwnerCredential(backend): Promise<string | undefined> {
      // A locally managed server may allow anonymous chat. Pairing still proves
      // ownership using the credential from this launcher's own local profile.
      if (!service || store.state.external || !server ||
          new URL(server).origin !== new URL(backend).origin) {
        return undefined
      }
      const profile = service.configuration.environment['LEON_PROFILE']
      if (!profile) {
        return undefined
      }
      const token = await readFile(getProfilePaths(profile).dotEnv, 'utf8')
        .then((content) => dotenv.parse(content)['LEON_PROFILE_TOKEN'])
        .catch((error: HostError) => {
          if (error.code !== 'ENOENT') {
            throw error
          }
          return undefined
        })

      return token ? profile + ':' + token : undefined
    },
    get log(): string | undefined {
      return setupLog ?? service?.log
    },
    async close(): Promise<void> {
      this.cancel()
      await pending
      store.close()
    }
  }

  return controller
}
