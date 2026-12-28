import type { CuaExecutionContext as ToolExecutionContext } from '../../types'
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { execa } from 'execa'
import { MacComputerPermission } from '@@/bridges/runtime/contracts/device-execution'
import { CUA_TELEMETRY_DEFAULT, CUA_TELEMETRY_ENABLED_ENV } from '../../constants'
import { asRecord, parseJsonRecord } from '../../utils'

// Inventory, diagnostics and clipboard operations need no desktop grants.
const WITHOUT_DESKTOP_ACCESS = new Set([
  'list_apps', 'list_windows', 'health_report', 'clipboard_read', 'clipboard_write', 'stop_recording'
])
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
    throw new Error('Cua requires the macOS application bundle.')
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
      '-n', '-W', '-g',
      '--env', `${CUA_TELEMETRY_ENABLED_ENV}=${process.env[CUA_TELEMETRY_ENABLED_ENV] ?? CUA_TELEMETRY_DEFAULT}`,
      bundle, '--args', '__permissions-host-request',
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

/**
 * Retains requested permissions for the lifetime of one macOS worker.
 */
export class MacPermissions {
  private captureReady = false
  private readonly requested = new Set<MacComputerPermission>()

  /**
   * Check the same signed app before either native or Live access, even
   * when an inventory call already started the worker.
   */
  public async ensure(input: ToolExecutionContext): Promise<void> {
    if (this.captureReady || !input.getDriverPath || WITHOUT_DESKTOP_ACCESS.has(input.functionName)) {
      return
    }

    const bundle = macDriverBundle(await input.getDriverPath())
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
}
