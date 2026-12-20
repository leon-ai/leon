import type {
  CuaExecutionContext as ToolExecutionContext,
  ComputerUseDriver
} from '../types'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { findApplicationPaths } from './automation-scripts/application-names'
import { readMenuPaths } from './automation-scripts/menu-paths'
import { localizeFolderTitle } from './automation-scripts/folder-title'
import { readNewDocumentButton } from './automation-scripts/new-document'
import { waitForTableRows } from './automation-scripts/table-rows'
import { readSavedDocument } from './automation-scripts/saved-document'
import { readSheetFocus, replaceSheetValue } from './automation-scripts/sheet-focus'
import { popoverTimes } from './automation-scripts/popover-time'
import { CuaDesktopSetup, CuaDesktopSetupPendingError, CuaDesktopSetupState, isCuaWaylandSession } from './cua-desktop-setup'
import { CuaWaylandCaptureAdapter } from './cua-wayland-capture'

import {
  CUA_DISABLE_A11Y_ADVERTISE_ENV,
  CUA_TELEMETRY_ENABLED_ENV,
  CUA_X11_UINPUT_SAFETY_ENV,
  CUA_WINDOW_CHANGE_TIMEOUT_ENV,
  COMPUTER_USE_WINDOW_CHANGE_TIMEOUT_MS
} from '../constants'
import { resolveComputerUseActivityOverlay } from '../computer-use-settings'
import { shouldUseCuaSafeX11Input } from '../computer-use-coordinate-mapper'

const CUA_MAX_SESSION_TTL_SECONDS = 28_800n
const CUA_MAX_IDLE_TTL_SECONDS = 1_800n
const CUA_HOST_BUNDLE_ID = 'ai.getleon.desktop'
const MACOS_OPEN_PATH = '/usr/bin/open'
const MACOS_OPEN_TIMEOUT_MS = 5_000
const CUA_PERMISSION_HOST_BUNDLE_IDS = new Set(['com.trycua.driver', 'com.trycua.driver.local'])
const execFileAsync = promisify(execFile)

/** Apply the same permission-host exclusion to activation and launch. */
export function assertOpenableBundle(bundleId: string): void {
  if (bundleId.startsWith('-') || CUA_PERMISSION_HOST_BUNDLE_IDS.has(bundleId.toLowerCase())) {
    throw new Error('This application cannot be opened through computer use.')
  }
}

/** Asks LaunchServices to open or activate one registered app. */
async function openRegisteredApplication(bundleId: string, signal?: AbortSignal): Promise<void> {
  assertOpenableBundle(bundleId)

  // LaunchServices reuses a running instance by default. Passing only a
  // registered bundle ID keeps file, URL and process arguments out of this path.
  await execFileAsync(MACOS_OPEN_PATH, ['-b', bundleId], { signal, timeout: MACOS_OPEN_TIMEOUT_MS })
}

/**
 * Creates the configured Cua adapter without exposing it to the provider.
 */
export async function createCuaDriverAdapter(
  input: ToolExecutionContext,
  desktopSetup = new CuaDesktopSetup()
): Promise<ComputerUseDriver> {
  if (await desktopSetup.ensure(input.onProgress) === CuaDesktopSetupState.ActivationPending) {
    throw new CuaDesktopSetupPendingError()
  }
  process.env[CUA_TELEMETRY_ENABLED_ENV] ??= 'false'
  if (process.platform === 'linux') {
    // Keep the owner's accessibility settings intact when Cua starts observing.
    process.env[CUA_DISABLE_A11Y_ADVERTISE_ENV] = '1'
  }
  // This trusted host bound applies to direct SDK runtimes too. Preserve an
  // operator override; tool-call arguments cannot shorten focus protection.
  process.env[CUA_WINDOW_CHANGE_TIMEOUT_ENV] ??=
    String(COMPUTER_USE_WINDOW_CHANGE_TIMEOUT_MS)
  if (shouldUseCuaSafeX11Input(process.platform, process.env)) {
    // Cua currently keys its MPX/uinput crash guard to KDE; apply its XTEST
    // fallback to every local X11 session because the X server is shared.
    process.env[CUA_X11_UINPUT_SAFETY_ENV] = 'true'
  }
  const { CuaDriver, SessionPermissionMode } = await import('@trycua/cua-driver')
  const options = {
    claudeCodeCompatibility: false,
    authorization: {
      allowedModes: [SessionPermissionMode.Unrestricted],
      compatibilityMode: SessionPermissionMode.Unrestricted,
      unrestrictedAcknowledged: true,
      maxSessionTtlSeconds: CUA_MAX_SESSION_TTL_SECONDS,
      maxIdleTtlSeconds: CUA_MAX_IDLE_TTL_SECONDS
    }
  }
  // macOS requires an AppKit main thread to render the cursor. Keep the
  // same authorization policy and let the SDK own the child over stdio.
  let driver: ComputerUseDriver | undefined
  if (process.platform === 'darwin' && input.getDriverPath && resolveComputerUseActivityOverlay(input)) {
    try {
      const binaryPath = await input.getDriverPath('overlay')
      input.signal?.throwIfAborted()
      driver = CuaDriver.createPrivateWorker({
        binaryPath,
        hostBundleId: CUA_HOST_BUNDLE_ID,
        configuredDriver: options,
        environment: [CUA_TELEMETRY_ENABLED_ENV, CUA_WINDOW_CHANGE_TIMEOUT_ENV].map((name) => ({
          name, value: process.env[name]!
        })),
        inheritStderr: false
      }) as unknown as ComputerUseDriver
    } catch {
      input.signal?.throwIfAborted()
      input.onProgress?.({
        source: 'log', message: 'I could not start the cursor host. I will continue without the overlay.'
      })
    }
  }
  driver ??= CuaDriver.createConfigured(options) as unknown as ComputerUseDriver
  if (process.platform === 'darwin') {
    driver.findApplicationPaths = findApplicationPaths
    driver.openRegisteredApplication = openRegisteredApplication
    driver.readSavedDocument = readSavedDocument
    driver.popoverTimes = popoverTimes
    driver.readSheetFocus = readSheetFocus
    driver.replaceSheetValue = replaceSheetValue
    driver.localizeFolderTitle = localizeFolderTitle
    driver.readNewDocumentButton = readNewDocumentButton
    driver.readMenuPaths = readMenuPaths
    driver.waitForTableRows = waitForTableRows
  }
  const gnomeWayland = isCuaWaylandSession(process.platform, process.env) &&
    process.env['XDG_CURRENT_DESKTOP']?.toLowerCase().split(':').includes('gnome') &&
    process.env['CUA_DRIVER_RS_ENABLE_WAYLAND'] === '1'
  return gnomeWayland ? new CuaWaylandCaptureAdapter(driver) : driver
}
