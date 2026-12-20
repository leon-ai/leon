import type { CuaExecutionContext as ToolExecutionContext } from '../types'
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { execa } from 'execa'
import { MacComputerPermission } from '@@/bridges/runtime/contracts/device-execution'
import { asRecord, parseJsonRecord } from '../utils'

const WAYLAND_ENV = 'CUA_DRIVER_RS_ENABLE_WAYLAND'
const GNOME_DESKTOP = 'gnome'
const EXTENSION_UUID = 'winrects@cua'
const EXTENSION_FILES = ['metadata.json', 'extension.js'] as const
const COMMAND_TIMEOUT_MS = 5_000
const ACTIVE_EXTENSION_PATTERN = /State: (?:ACTIVE|ENABLED)\b/
const GNOME_VERSION_PATTERN = /\b(\d+)\.\d+/
const SETTINGS_SCHEMA = 'org.gnome.shell'
const ENABLED_EXTENSIONS_KEY = 'enabled-extensions'
const EMPTY_STRING_ARRAY = '@as []'
const PERMISSION_TIMEOUT_MS = 15_000
const GRANT_CHECK_INTERVAL_MS = 2_000
const MAX_GRANT_CHECKS = 45

function missingPermission(status: Record<string, unknown>): MacComputerPermission | undefined {
  if (status['accessibility'] === false) {
    return MacComputerPermission.Accessibility
  }
  if (status['screen_recording'] === false) {
    return MacComputerPermission.ScreenRecording
  }
  if (status['accessibility'] !== true || status['screen_recording'] !== true) {
    throw new Error('I could not verify CuaDriver access.')
  }
  if (!status['direct_capture_verification'] && !status['screen_recording_capturable']) {
    return MacComputerPermission.DirectCapture
  }
  return undefined
}

/**
 * Resolve the signed app enclosing the managed Contents/MacOS executable.
 * The SDK cache may itself be reached through a symlink.
 */
export function macDriverBundle(binary: string): string {
  const bundle = path.resolve(fs.realpathSync(binary), '../../..')
  if (path.extname(bundle) !== '.app') {
    throw new Error('Cua Live requires the macOS application bundle.')
  }
  return bundle
}

/**
 * Use the permission host from the pinned driver. Its public permissions
 * command targets /Applications, which may contain a different installation.
 */
async function macPermissions(
  bundle: string, args: string[], signal?: AbortSignal
): Promise<Record<string, unknown>> {
  // The app only accepts an existing private file in its own temp directory.
  const file = path.join(os.tmpdir(), `cua-driver-permissions-${randomUUID()}.json`)
  await fs.promises.writeFile(file, '', { flag: 'wx', mode: 0o600 })
  try {
    await execa('/usr/bin/open', [
      '-n', '-W', '-g', bundle, '--args', '__permissions-host-request',
      '--result-file', file, ...args
    ], {
      extendEnv: false, env: { TMPDIR: os.tmpdir() },
      timeout: PERMISSION_TIMEOUT_MS, ...(signal ? { cancelSignal: signal } : {})
    })
    const result = parseJsonRecord(await fs.promises.readFile(file, 'utf8'))
    const status = asRecord(result?.['structuredContent'])
    if (!status || asRecord(status['source'])?.['attribution'] !== 'driver-daemon') {
      throw new Error('I could not verify the permission status of Cua Driver.')
    }
    return status
  } finally {
    await fs.promises.unlink(file)
  }
}

export enum CuaDesktopSetupState {
  Ready = 'ready',
  ActivationPending = 'activation_pending'
}

/**
 * Detects Wayland without mistaking its XWayland DISPLAY for an X11 session.
 */
export function isCuaWaylandSession(
  platform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv
): boolean {
  if (platform !== 'linux') return false
  const sessionType = environment['XDG_SESSION_TYPE']?.trim().toLowerCase()
  return sessionType === 'wayland' || (
    !sessionType && Boolean(environment['WAYLAND_DISPLAY']?.trim())
  )
}

/**
 * Prepares local Cua dependencies on demand; remote drivers own their setup.
 */
export class CuaDesktopSetup {
  private installation: Promise<void> | undefined
  private captureReady = false
  private readonly requested = new Set<MacComputerPermission>()

  public constructor(
    private readonly getResources: () => Promise<string> = async () => {
      throw new Error('GNOME support resources require the Cua tool setup.')
    },
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly environment: NodeJS.ProcessEnv = process.env,
    private readonly dataHome: string = environment['XDG_DATA_HOME'] ||
      path.join(os.homedir(), '.local', 'share')
  ) {}

  /**
   * Request one missing grant at a time during Live setup. Only macOS can
   * approve it. Never repeat a declined prompt on every observation.
   */
  public async ensureLive(
    binary: string,
    input: Pick<ToolExecutionContext, 'onProgress' | 'signal'>
  ): Promise<void> {
    if (this.platform !== 'darwin' || this.captureReady) {
      return
    }
    const bundle = macDriverBundle(binary)
    const readStatus = async (): Promise<MacComputerPermission | undefined> => {
      return missingPermission(await macPermissions(bundle, ['--status-only'], input.signal))
    }
    let missing = await readStatus()
    let waiting = false

    try {
      while (missing) {
        input.signal?.throwIfAborted()
        if (this.requested.has(missing)) {
          throw new Error('Cua Driver access is pending.')
        }
        this.requested.add(missing)
        waiting = true
        input.onProgress?.({
          source: 'report', message: `I need ${missing} access for CuaDriver.`,
          data: { macPermission: missing }, activity: true
        })

        const current = missing
        const direct = current === MacComputerPermission.DirectCapture
        missing = missingPermission(await macPermissions(bundle, direct ? ['--probe-direct-capture'] : [], input.signal))
        // Opening Settings only registers the driver. Wait for the switch without
        // prompting again or replaying any desktop action. Direct capture has its own dialog.
        for (let check = 0; !direct && missing === current && check < MAX_GRANT_CHECKS; check++) {
          await delay(GRANT_CHECK_INTERVAL_MS, undefined, { signal: input.signal })
          missing = await readStatus()
        }
      }
      this.captureReady = true
    } finally {
      if (waiting && !input.signal?.aborted) {
        input.onProgress?.({
          source: 'report', message: this.captureReady ? 'CuaDriver access granted.' : 'CuaDriver access is pending.',
          data: { macPermission: null }
        })
      }
    }
  }

  /**
   * Installs missing GNOME support and checks activation independently of files.
   */
  public async ensure(
    onProgress?: ToolExecutionContext['onProgress']
  ): Promise<CuaDesktopSetupState> {
    if (!isCuaWaylandSession(this.platform, this.environment)) {
      return CuaDesktopSetupState.Ready
    }

    // Explicit owner overrides remain authoritative, including an empty value.
    this.environment[WAYLAND_ENV] ??= '1'
    const enabled = this.environment[WAYLAND_ENV]!.trim().toLowerCase()
    if (!enabled || enabled === '0' || enabled === 'false') {
      return CuaDesktopSetupState.Ready
    }
    const desktops = this.environment['XDG_CURRENT_DESKTOP']
      ?.toLowerCase().split(':') || []
    if (!desktops.includes(GNOME_DESKTOP)) return CuaDesktopSetupState.Ready

    if (!this.installation) {
      this.installation = this.install(onProgress).catch((error: unknown) => {
        // A failed download must be retryable on the next tool invocation.
        this.installation = undefined
        throw error
      })
    }
    await this.installation

    // GNOME can discover the extension later without restarting Leon.
    await this.command('gnome-extensions', ['enable', EXTENSION_UUID], false)
    const info = await this.command('gnome-extensions', ['info', EXTENSION_UUID], false)
    return ACTIVE_EXTENSION_PATTERN.test(info)
      ? CuaDesktopSetupState.Ready
      : CuaDesktopSetupState.ActivationPending
  }

  private async command(name: string, args: string[], reject = true): Promise<string> {
    const result = await execa(name, args, {
      env: { ...this.environment, LC_ALL: 'C' },
      timeout: COMMAND_TIMEOUT_MS,
      reject
    })
    return result.stdout
  }

  private async install(onProgress?: ToolExecutionContext['onProgress']): Promise<void> {
    const extensionsPath = path.join(this.dataHome, 'gnome-shell', 'extensions')
    const destination = path.join(extensionsPath, EXTENSION_UUID)
    const metadataPath = path.join(destination, EXTENSION_FILES[0])
    if (fs.existsSync(destination)) {
      // Never replace an owner's existing extension or live Shell code silently.
      await this.checkCompatibility(metadataPath)
      await fs.promises.access(path.join(destination, EXTENSION_FILES[1]))
      await this.enableForNextSession()
      return
    }

    onProgress?.({ source: 'log', message: 'Installing Cua support for GNOME Wayland.' })
    const resources = await this.getResources()

    await fs.promises.mkdir(extensionsPath, { recursive: true })
    const staging = await fs.promises.mkdtemp(path.join(extensionsPath, '.cua-setup-'))
    try {
      for (const filename of EXTENSION_FILES) {
        await fs.promises.copyFile(path.join(resources, filename), path.join(staging, filename))
      }
      await this.checkCompatibility(path.join(staging, EXTENSION_FILES[0]))
      // Publish only a complete, compatible extension, never half a download.
      await fs.promises.rename(staging, destination)
    } finally {
      await fs.promises.rm(staging, { recursive: true, force: true })
    }

    await this.enableForNextSession()
    onProgress?.({ source: 'log', message: 'Cua GNOME support installed. Checking whether it is active.' })
  }

  private async checkCompatibility(metadataPath: string): Promise<void> {
    const metadata = JSON.parse(await fs.promises.readFile(metadataPath, 'utf8')) as {
      uuid?: string
      'shell-version'?: string[]
    }
    const shellVersion = (await this.command('gnome-shell', ['--version']))
      .match(GNOME_VERSION_PATTERN)?.[1]
    if (metadata.uuid !== EXTENSION_UUID || !shellVersion ||
        !metadata['shell-version']?.includes(shellVersion)) {
      throw new Error('The Cua desktop helper does not support this GNOME Shell version.')
    }
  }

  private async enableForNextSession(): Promise<void> {
    const current = (await this.command('gsettings', ['get', SETTINGS_SCHEMA, ENABLED_EXTENSIONS_KEY])).trim()
    const entries = current === EMPTY_STRING_ARRAY ? '[]' : current
    if (!entries.startsWith('[') || !entries.endsWith(']')) {
      throw new Error('Cannot read GNOME enabled extensions; existing settings were preserved.')
    }
    if (entries.includes(`'${EXTENSION_UUID}'`) || entries.includes(`"${EXTENSION_UUID}"`)) return
    const prefix = entries.slice(0, -1).trimEnd()
    await this.command('gsettings', [
      'set', SETTINGS_SCHEMA, ENABLED_EXTENSIONS_KEY,
      `${prefix}${prefix === '[' ? '' : ', '}'${EXTENSION_UUID}']`
    ])
  }
}

/**
 * Identifies setup that needs activation without confusing it with app failure.
 */
export class CuaDesktopSetupPendingError extends Error {
  public constructor() {
    super('GNOME WinRects is installed but not active in the current desktop session.')
    this.name = 'CuaDesktopSetupPendingError'
  }
}
