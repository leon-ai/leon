import type {
  CuaExecutionContext as ToolExecutionContext,
  ComputerUseDriver
} from '../types'
import { NativePointerMode } from '../types'
import { installCursorTheme } from './cua-cursor-theme'
import { startMacWorker } from './macos/worker'
import { attachMacActions } from './macos/applications'
import { CuaDesktopSetup, CuaDesktopSetupPendingError, CuaDesktopSetupState, isCuaWaylandSession } from './cua-desktop-setup'
import { CuaWaylandCaptureAdapter } from './linux/wayland-capture'

import {
  CUA_DISABLE_A11Y_ADVERTISE_ENV,
  CUA_TELEMETRY_DEFAULT,
  CUA_TELEMETRY_ENABLED_ENV,
  CUA_X11_UINPUT_SAFETY_ENV,
  CUA_WINDOW_CHANGE_TIMEOUT_ENV,
  COMPUTER_USE_WINDOW_CHANGE_TIMEOUT_MS
} from '../constants'
import { resolveComputerUseActivityOverlay } from '../computer-use-settings'
import { shouldUseCuaSafeX11Input } from '../computer-use-coordinate-mapper'
import { connectDesktopPointer } from '../cua-desktop-pointer'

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
  process.env[CUA_TELEMETRY_ENABLED_ENV] ??= CUA_TELEMETRY_DEFAULT
  if (process.platform === 'linux') {
    // Keep the owner's accessibility settings intact when Cua starts observing.
    process.env[CUA_DISABLE_A11Y_ADVERTISE_ENV] = '1'
  }
  // This trusted host bound applies to direct SDK runtimes too. Preserve an
  // operator override; tool-call arguments cannot shorten focus protection.
  process.env[CUA_WINDOW_CHANGE_TIMEOUT_ENV] ??=
    String(COMPUTER_USE_WINDOW_CHANGE_TIMEOUT_MS)
  const safeX11 = shouldUseCuaSafeX11Input(process.platform, process.env)
  if (safeX11) {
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
  // The in-process SDK disables the renderer. The SDK's private worker
  // owns the native event loop and exits when its stdio connection closes.
  let driver: ComputerUseDriver | undefined
  // Keep GNOME's consent, capture and input inside the configured driver.
  // Starting a second worker would lose the compositor session.
  const overlay = input.getDriverPath && setup === CuaDesktopSetupState.Ready &&
    !isCuaWaylandSession(process.platform, process.env) && resolveComputerUseActivityOverlay(input)
  // X11 input forcibly re-enables the native cursor. Use the headless SDK
  // when Desktop owns rendering so the two pointers cannot overlap.
  const desktop = overlay && safeX11
    ? await connectDesktopPointer(input) : undefined
  desktop?.close()
  const mac = process.platform === 'darwin'
  if (input.getDriverPath && (mac || overlay) && !desktop) {
    try {
      const binary = await input.getDriverPath()
      if (overlay) {
        await installCursorTheme(binary, input)
      }
      input.signal?.throwIfAborted()

      const environment = [CUA_TELEMETRY_ENABLED_ENV, CUA_WINDOW_CHANGE_TIMEOUT_ENV].map((name) => ({
        name, value: process.env[name]!
      }))
      if (safeX11) {
        // The worker filters KDE_FULL_SESSION. Cua also checks desktop
        // session tokens for the same XTEST fallback on X11.
        const desktop = process.env['DESKTOP_SESSION']
        environment.push({ name: 'DESKTOP_SESSION', value: desktop ? `${desktop}:KDE` : 'KDE' })
      }
      const start = (binaryPath: string): ComputerUseDriver => CuaDriver.createPrivateWorker({
        binaryPath,
        hostBundleId: CUA_HOST_BUNDLE_ID,
        configuredDriver: options,
        environment,
        inheritStderr: false
      }) as unknown as ComputerUseDriver
      driver = mac ? startMacWorker(binary, start) : start(binary)
      // Keep an existing X11 worker on its native path if Desktop opens
      // halfway through the session. Input would reveal both cursors.
      driver.nativePointer = safeX11 ? NativePointerMode.Exclusive : NativePointerMode.Fallback
    } catch (error) {
      // An in-process macOS driver would use the Node host's permissions.
      if (mac) {
        throw error
      }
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
