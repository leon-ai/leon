import type {
  CuaExecutionContext as ToolExecutionContext,
  ComputerUseDriver
} from '../types'
import { attachMacActions } from './macos/applications'
import { CuaDesktopSetup, CuaDesktopSetupPendingError, CuaDesktopSetupState } from './cua-desktop-setup'
import { CuaWaylandCaptureAdapter } from './linux/wayland-capture'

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

/**
 * Creates the configured Cua adapter without exposing it to the provider.
 */
export async function createCuaDriverAdapter(
  input: ToolExecutionContext,
  desktopSetup = new CuaDesktopSetup()
): Promise<ComputerUseDriver> {
  const setup = await desktopSetup.ensure(input.onProgress, input.signal)

  if (setup === CuaDesktopSetupState.ActivationPending) {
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
    attachMacActions(driver)
  }
  if (setup === CuaDesktopSetupState.AccessibilityOnly) {
    input.onProgress?.({
      source: 'log',
      message: 'I cannot use WinRects on this GNOME session. I can only use verified accessibility controls.'
    })
  }

  return setup === CuaDesktopSetupState.Ready
    ? driver
    : new CuaWaylandCaptureAdapter(driver, undefined, setup)
}
