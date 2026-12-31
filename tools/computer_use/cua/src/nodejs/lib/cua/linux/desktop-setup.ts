import type { CuaExecutionContext as ToolExecutionContext } from '../../types'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { execa } from 'execa'
import { isWaylandSession as isCuaWaylandSession } from '@@/bridges/runtime/nodejs/desktop-pointer'
import { WindowAccessDecision } from '../../action-contract'
import { parseJsonRecord } from '../../utils'
import {
  approveWindowExtension,
  LEGACY_WINDOW_UUID,
  prepareWindowExtension,
  PROFILE_REQUEST,
  PROFILE_SIGNATURE,
  type SetupAction,
  WINDOW_NAME,
  WINDOW_ONLY_SHELL,
  WINDOW_UUID,
  windowAccessRequest
} from './gnome/window-access'

export const WAYLAND_ENV = 'CUA_DRIVER_RS_ENABLE_WAYLAND'
const GNOME_DESKTOP = 'gnome'
const EXTENSION_UUID = 'winrects@cua'
const EXTENSION_FILES = ['metadata.json', 'extension.js'] as const
const COMMAND_TIMEOUT_MS = 5_000
const EXTENSION_POLL_INTERVAL_MS = 100
const ACTIVE_EXTENSION_PATTERN = /State: (?:ACTIVE|ENABLED)\b/
const SHELL_SERVICE = 'org.gnome.Shell'
const HELPER_SERVICE = 'org.cua.WinRects'
const WINDOW_ENDPOINT = [SHELL_SERVICE, '/org/cua/WinRects', HELPER_SERVICE]
const WINDOW_REQUEST = 'RequestWindowAccess'
const DISABLED_EXTENSIONS_KEY = 'disabled-extensions'
const GRANT_TIMEOUT_MS = 35_000
const WINDOW_CAPTURE_API = 9
const WINDOW_WATCH_API = 14
const SETTINGS_SCHEMA = 'org.gnome.shell'
const ENABLED_EXTENSIONS_KEY = 'enabled-extensions'
const EMPTY_STRING_ARRAY = '@as []'

export enum CuaDesktopSetupState {
  Ready = 'ready',
  Gnome = 'gnome',
  GnomeLive = 'gnome_live',
  GnomeWindows = 'gnome_windows',
  AccessibilityOnly = 'accessibility_only',
  ActivationPending = 'activation_pending'
}

export { isCuaWaylandSession }

/**
 * Prepares local Cua dependencies on demand; remote drivers own their setup.
 */
export class LinuxDesktopSetup {
  private declined = false
  private installation: Promise<boolean> | undefined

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
   * Installs missing GNOME support and checks activation independently of files.
   */
  public async ensure(
    onProgress?: ToolExecutionContext['onProgress'],
    signal?: AbortSignal
  ): Promise<CuaDesktopSetupState> {
    if (!isCuaWaylandSession(this.platform, this.environment)) {
      return CuaDesktopSetupState.Ready
    }

    // The driver detects Wayland unless the owner explicitly opts out.
    const enabled = this.environment[WAYLAND_ENV]?.trim().toLowerCase()
    if (enabled === '0' || enabled === 'false') {
      return CuaDesktopSetupState.Ready
    }
    const desktops = this.environment['XDG_CURRENT_DESKTOP']
      ?.toLowerCase().split(':') || []
    const gnome = desktops.includes(GNOME_DESKTOP)

    // Some workers inherit the session bus without a desktop name. Probe
    // the running Shell without activating a service on other compositors.
    // An installed extension can advertise a Shell version that the bundled
    // helper excludes for session safety. Check the running Shell first.
    const version = await this.command('busctl', [
      '--user', '--auto-start=no', '--json=short', 'get-property', SHELL_SERVICE,
      '/org/gnome/Shell', SHELL_SERVICE, 'ShellVersion'
    ], false)
    const shell = parseJsonRecord(version)?.['data']
    const major = typeof shell === 'string' ? Number(shell.split('.')[0]) : NaN

    if (!gnome && !shell) {
      return CuaDesktopSetupState.Ready
    }
    if (!Number.isSafeInteger(major) || major <= 0) {
      throw new Error('I could not verify the running GNOME Shell version.')
    }
    if (major >= WINDOW_ONLY_SHELL) {
      // Both helpers export the same service. Never activate WinRects here.
      if (major === WINDOW_ONLY_SHELL) {
        if (await this.ensureWindowExtension(gnome, onProgress, signal)) {
          return this.requestWindowAccess(onProgress, signal)
        }
      } else {
        await this.requireFreeService(major)
      }
      return CuaDesktopSetupState.AccessibilityOnly
    }

    // Only set up extensions for an explicitly identified GNOME desktop.
    if (!gnome) {
      return CuaDesktopSetupState.AccessibilityOnly
    }

    if (!this.installation) {
      this.installation = this.install(String(major), onProgress).catch((error: unknown) => {
        // A failed download must be retryable on the next tool invocation.
        this.installation = undefined
        throw error
      })
    }
    if (!await this.installation) {
      this.installation = undefined
      return CuaDesktopSetupState.AccessibilityOnly
    }

    // GNOME can discover the extension later without restarting Leon.
    await this.command('gnome-extensions', ['enable', EXTENSION_UUID], false)
    const info = await this.command('gnome-extensions', ['info', EXTENSION_UUID], false)
    if (!ACTIVE_EXTENSION_PATTERN.test(info)) {
      return CuaDesktopSetupState.ActivationPending
    }

    // The running Shell can still hold an older copy after a file update.
    const reply = await this.command('busctl', [
      '--user', '--json=short', 'call', SHELL_SERVICE,
      '/org/cua/WinRects', HELPER_SERVICE, 'GetVersion'
    ], false)
    const api = parseJsonRecord(reply)?.['data']

    if (!Array.isArray(api) || !Number.isInteger(api[0]) || api[0] < WINDOW_CAPTURE_API) {
      return CuaDesktopSetupState.AccessibilityOnly
    }

    return api[0] >= WINDOW_WATCH_API ? CuaDesktopSetupState.GnomeLive : CuaDesktopSetupState.Gnome
  }

  private async requireFreeService(major: number): Promise<void> {
    if (!await this.isServiceFree()) {
      throw new CuaWindowAccessError(
        `I cannot safely use WinRects on GNOME Shell ${major}. Disable ${EXTENSION_UUID} before continuing.`
      )
    }
  }

  /**
   * The helpers share one D-Bus name. Only an explicit negative reply
   * confirms that another helper can claim it.
   */
  private async isServiceFree(): Promise<boolean> {
    const owner = await this.command('busctl', [
      '--user', '--json=short', 'call', 'org.freedesktop.DBus',
      '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'NameHasOwner', 's', HELPER_SERVICE
    ])
    const active = parseJsonRecord(owner)?.['data']

    return Array.isArray(active) && active[0] === false
  }

  /**
   * GNOME acknowledges settings changes before Shell finishes switching
   * extensions. Poll the effect without repeating the settings change.
   */
  private async waitForExtensionChange(
    ready: () => Promise<boolean>,
    signal?: AbortSignal
  ): Promise<boolean> {
    const deadline = performance.now() + COMMAND_TIMEOUT_MS

    while (performance.now() < deadline) {
      signal?.throwIfAborted()
      if (await ready()) {
        return true
      }
      await delay(EXTENSION_POLL_INTERVAL_MS, undefined, { signal })
    }

    return false
  }

  /**
   * A running Shell only knows UUIDs discovered at startup. Preserve an
   * active legacy helper until the replacement can be enabled immediately.
   */
  private async ensureWindowExtension(
    gnome: boolean,
    onProgress?: ToolExecutionContext['onProgress'],
    signal?: AbortSignal
  ): Promise<boolean> {
    const info = (uuid: string): Promise<string> => {
      return this.command('gnome-extensions', ['info', uuid], false)
    }
    const active = async (uuid: string): Promise<boolean> => {
      return ACTIVE_EXTENSION_PATTERN.test(await info(uuid))
    }
    const [legacy, current, winRects] = await Promise.all([
      active(LEGACY_WINDOW_UUID), info(WINDOW_UUID), active(EXTENSION_UUID)
    ])
    const running = ACTIVE_EXTENSION_PATTERN.test(current)

    if (winRects || (legacy && running)) {
      throw new CuaWindowAccessError(`I need exactly one window helper. Disable ${EXTENSION_UUID} and any duplicate Leon extension.`)
    }
    if (!legacy && !running) {
      await this.requireFreeService(WINDOW_ONLY_SHELL)
    }
    if (!gnome) {
      return running || legacy
    }

    const setting = async (key: string): Promise<string> => {
      return (await this.command('gsettings', ['get', SETTINGS_SCHEMA, key])).trim()
    }
    const [disabled, enabled, allDisabled, installationAllowed] = await Promise.all([
      setting(DISABLED_EXTENSIONS_KEY), setting(ENABLED_EXTENSIONS_KEY),
      setting('disable-user-extensions'), setting('allow-extension-installation')
    ])
    const replacementDisabled = disabled.includes(WINDOW_UUID)
    if ((replacementDisabled && !legacy) || (disabled.includes(LEGACY_WINDOW_UUID) && !running && !current) ||
        allDisabled !== 'false' || installationAllowed !== 'true') {
      return running || legacy
    }
    if (enabled.includes(EXTENSION_UUID) && !disabled.includes(EXTENSION_UUID)) {
      throw new CuaWindowAccessError(`Disable ${EXTENSION_UUID} before enabling ${WINDOW_NAME}.`)
    }

    const extensions = path.join(this.dataHome, 'gnome-shell', 'extensions')
    if (current && !current.split('\n').some((line) => line.trim() === `Path: ${path.join(extensions, WINDOW_UUID)}`)) {
      // A system-wide installation belongs to its package manager.
      return running || legacy
    }

    const approve = async (action: SetupAction): Promise<boolean> => {
      if (this.declined) {
        return false
      }
      onProgress?.({ source: 'log', message: 'Review the desktop access prompt.' })
      try {
        const decision = await approveWindowExtension(this.environment, signal)
        this.declined = decision === WindowAccessDecision.Declined
        onProgress?.({
          source: 'log',
          message: `Desktop access (${action}): ${decision}.`,
          data: { window_access_decision: decision }
        })
        return decision === WindowAccessDecision.Approved
      } catch (error) {
        signal?.throwIfAborted()
        onProgress?.({ source: 'log', message: String(error) })
        return false
      }
    }
    const prepared = await prepareWindowExtension(extensions, legacy, approve, replacementDisabled)
    if (!prepared || (legacy && !prepared.migrate)) {
      return legacy
    }
    const discovered = current.split('\n').some(line => line.trim() === `Version: ${prepared.version}`)
    if (!discovered && legacy) {
      // Shell can keep the previous version in memory after installation.
      // Its active helper can still issue one-time grants until sign-in.
      onProgress?.({
        source: 'log',
        message: 'One-time window access is available. Sign out and back in to load the replacement.'
      })
      return true
    }
    if (!current) {
      if (prepared.installed) {
        await this.enableForNextSession(WINDOW_UUID)
      } else if (!enabled.includes(WINDOW_UUID)) {
        return false
      }
      throw new CuaDesktopSetupPendingError(WINDOW_NAME)
    }
    if (!discovered) {
      throw new CuaDesktopSetupPendingError(WINDOW_NAME)
    }
    if (prepared.migrate) {
      if (prepared.needsConsent && !await approve('Migrate')) {
        return legacy
      }
      signal?.throwIfAborted()
      await this.command('gnome-extensions', ['disable', LEGACY_WINDOW_UUID])
      if (!await this.waitForExtensionChange(() => this.isServiceFree(), signal)) {
        throw new CuaWindowAccessError(
          `I could not switch to ${WINDOW_NAME}. Check that ${LEGACY_WINDOW_UUID} and ${EXTENSION_UUID} are off in GNOME Extensions.`
        )
      }

      signal?.throwIfAborted()
      await this.command('gnome-extensions', ['enable', WINDOW_UUID])
      if (!await this.waitForExtensionChange(() => active(WINDOW_UUID), signal)) {
        throw new CuaWindowAccessError(
          `I could not confirm that ${WINDOW_NAME} is active. Check ${WINDOW_UUID} in GNOME Extensions.`
        )
      }

      return true
    }

    return running || legacy
  }

  /**
   * GNOME grants access to the process hosting the native driver. Ask before
   * loading the SDK so a refusal cannot trigger a different capture route.
   */
  private async requestWindowAccess(
    onProgress?: ToolExecutionContext['onProgress'],
    signal?: AbortSignal
  ): Promise<CuaDesktopSetupState> {
    // Inspect the active service, since the on-disk bundle can be newer
    // than GNOME Shell. A denied grant must never trigger a second request.
    const methods = await this.command('busctl', [
      '--user', '--auto-start=no', '--no-legend', '--no-pager',
      'introspect', ...WINDOW_ENDPOINT
    ], false)
    signal?.throwIfAborted()
    const signatures = methods.split('\n').map(line => line.trim().split(/\s+/))
    const supports = (name: string, input: string): boolean => {
      return signatures.some(([member, kind, args, reply]) =>
        member === '.' + name && kind === 'method' && args === input && reply === 'b')
    }

    let request: string[]
    if (supports(PROFILE_REQUEST, PROFILE_SIGNATURE)) {
      request = await windowAccessRequest(this.environment)
    } else if (supports(WINDOW_REQUEST, 'u')) {
      request = [WINDOW_REQUEST, 'u', String(process.pid)]
    } else {
      throw new CuaWindowAccessError(
        'GNOME did not expose a compatible Leon Window Access permission method. Check the active extension.',
        'method_unavailable'
      )
    }

    if (request[0] === WINDOW_REQUEST || !request.at(-1)) {
      onProgress?.({
        source: 'log',
        message: `Review the GNOME window access request for PID ${process.pid}.`
      })
    }
    const result = await execa('busctl', [
      '--user', '--auto-start=no', '--json=short', `--timeout=${GRANT_TIMEOUT_MS}ms`,
      'call', ...WINDOW_ENDPOINT, ...request
    ], {
      env: this.environment,
      reject: false,
      timeout: GRANT_TIMEOUT_MS,
      ...(signal ? { cancelSignal: signal } : {})
    })
    signal?.throwIfAborted()
    const reply = parseJsonRecord(result.stdout)?.['data']

    if (result.timedOut) {
      throw new CuaWindowAccessError(
        'The GNOME window access request timed out.',
        'grant_timeout'
      )
    }
    if (result.failed || !Array.isArray(reply) || typeof reply[0] !== 'boolean') {
      throw new CuaWindowAccessError(
        'I could not contact Leon Window Access through GNOME. Check the active extension.',
        'grant_unavailable'
      )
    }
    if (!reply[0]) {
      throw new CuaWindowAccessError(
        'GNOME did not grant window access. Check for an open dialog, a locked screen or another active worker.',
        'grant_refused'
      )
    }

    return CuaDesktopSetupState.GnomeWindows
  }

  private async command(name: string, args: string[], reject = true): Promise<string> {
    const result = await execa(name, args, {
      env: { ...this.environment, LC_ALL: 'C' },
      timeout: COMMAND_TIMEOUT_MS,
      reject
    })
    return result.stdout
  }

  private async install(
    shell: string,
    onProgress?: ToolExecutionContext['onProgress']
  ): Promise<boolean> {
    const extensionsPath = path.join(this.dataHome, 'gnome-shell', 'extensions')
    const destination = path.join(extensionsPath, EXTENSION_UUID)
    const metadataPath = path.join(destination, EXTENSION_FILES[0])
    if (fs.existsSync(destination)) {
      // Never replace an owner's existing extension or live Shell code silently.
      if (!await this.isCompatible(metadataPath, shell)) {
        return false
      }
      await fs.promises.access(path.join(destination, EXTENSION_FILES[1]))
      await this.enableForNextSession(EXTENSION_UUID)
      return true
    }

    onProgress?.({ source: 'log', message: 'Installing Cua support for GNOME Wayland.' })
    const resources = await this.getResources()

    await fs.promises.mkdir(extensionsPath, { recursive: true })
    const staging = await fs.promises.mkdtemp(path.join(extensionsPath, '.cua-setup-'))
    try {
      for (const filename of EXTENSION_FILES) {
        await fs.promises.copyFile(path.join(resources, filename), path.join(staging, filename))
      }
      if (!await this.isCompatible(path.join(staging, EXTENSION_FILES[0]), shell)) {
        return false
      }
      // Publish only a complete, compatible extension, never half a download.
      await fs.promises.rename(staging, destination)
    } finally {
      await fs.promises.rm(staging, { recursive: true, force: true })
    }

    await this.enableForNextSession(EXTENSION_UUID)
    onProgress?.({ source: 'log', message: 'Cua GNOME support installed. Checking whether it is active.' })
    return true
  }

  private async isCompatible(metadataPath: string, shell: string): Promise<boolean> {
    const metadata = JSON.parse(await fs.promises.readFile(metadataPath, 'utf8')) as {
      uuid?: string
      version?: number
      'shell-version'?: string[]
    }

    return metadata.uuid === EXTENSION_UUID &&
      Array.isArray(metadata['shell-version']) && metadata['shell-version'].includes(shell) &&
      typeof metadata.version === 'number' && Number.isSafeInteger(metadata.version) &&
      metadata.version >= WINDOW_CAPTURE_API
  }

  private async enableForNextSession(uuid: string): Promise<void> {
    const current = (await this.command('gsettings', ['get', SETTINGS_SCHEMA, ENABLED_EXTENSIONS_KEY])).trim()
    const entries = current === EMPTY_STRING_ARRAY ? '[]' : current
    if (!entries.startsWith('[') || !entries.endsWith(']')) {
      throw new Error('Cannot read GNOME enabled extensions; existing settings were preserved.')
    }
    if (entries.includes(`'${uuid}'`) || entries.includes(`"${uuid}"`)) {
      return
    }
    const prefix = entries.slice(0, -1).trimEnd()
    await this.command('gsettings', [
      'set', SETTINGS_SCHEMA, ENABLED_EXTENSIONS_KEY,
      `${prefix}${prefix === '[' ? '' : ', '}'${uuid}']`
    ])
  }
}

/**
 * Identifies setup that needs activation without confusing it with app failure.
 */
export class CuaDesktopSetupPendingError extends Error {
  public constructor(public readonly component = 'GNOME WinRects extension') {
    super(`${component} is installed but not active in the current desktop session.`)
    this.name = 'CuaDesktopSetupPendingError'
  }
}

/**
 * Window helper conflicts and refused grants require owner attention.
 */
export class CuaWindowAccessError extends Error {
  public constructor(message: string, public readonly state = 'window_access_unavailable') {
    super(message)
  }
}
