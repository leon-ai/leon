import type { CuaExecutionContext as ToolExecutionContext, ComputerUseDriver, CuaToolResult  } from './types'
import path from 'node:path'

import { linuxAppNames } from './cua/linux/application-launcher'
import { COMPUTER_USE_LAUNCH_WINDOW_RETRY_DELAYS_MS } from './constants'
import { getApplicationWindows, hasText, parseJsonRecord } from './utils'

const APPLICATION_WINDOW_UNAVAILABLE_CODE = 'application_window_unavailable'

export interface ComputerUseLaunchResolution {
  errorCode?: string
  result: Record<string, unknown>
  ready: boolean
}

/**
 * A live application name can differ from its registered name. Join only
 * through a unique process owner, never a document title or partial match.
 */
export async function matchRegisteredApplications(
  driver: ComputerUseDriver,
  apps: Record<string, unknown>[],
  windows: Record<string, unknown>[],
  selector: 'name' | 'bundle_id',
  requested: string,
  signal?: AbortSignal
): Promise<Record<string, unknown>[]> {
  const normalized = requested.trim().toLowerCase()
  const matches = apps.filter((app) => String(app[selector] ?? '').toLowerCase() === normalized)
  if (selector === 'bundle_id') return matches

  if (process.platform === 'linux' && !matches.length) {
    return apps.filter((app) => linuxAppNames(app).includes(normalized))
  }

  const owners = new Set(windows.filter((window) =>
    hasText(window['app_name']) && window['app_name'].trim().toLowerCase() === normalized
  ).map((window) => window['pid']))
  for (const pid of owners) {
    const registrations = apps.filter((app) => app['pid'] === pid && app['running'] !== false)
    if (!Number.isSafeInteger(pid) || Number(pid) <= 0 || registrations.length !== 1) {
      throw new Error('The running application has no unique registration. Inspect list_apps and list_windows before choosing a target.')
    }
    const owner = registrations[0]!
    if (!matches.includes(owner)) matches.push(owner)
  }
  if (matches.length || !driver.findApplicationPaths) return matches

  // A closed app has no PID. Only accept paths from the current registry.
  const paths = apps.map((app) => app['launch_path']).filter(hasText)
  const found = await driver.findApplicationPaths(normalized, paths, signal)
  return apps.filter((app) => hasText(app['launch_path']) && found.includes(app['launch_path']))
}

/**
 * Waits for a launched desktop application to expose a usable window.
 */
export class ComputerUseApplicationLauncher {
  public async captureWindowBaseline(
    driver: ComputerUseDriver
  ): Promise<Map<string, Record<string, unknown>>> {
    const windows = await this.listWindows(driver, {})
    return new Map(
      windows.map((window) => [this.getWindowIdentity(window), window])
    )
  }

  public async resolve(
    driver: ComputerUseDriver,
    input: ToolExecutionContext,
    parameters: Record<string, unknown>,
    launchResult: Record<string, unknown>,
    baseline: Map<string, Record<string, unknown>>
  ): Promise<ComputerUseLaunchResolution> {
    if (!Array.isArray(launchResult['windows'])) {
      return { result: launchResult, ready: true }
    }

    // Launch can report XWayland IDs while capture/input use compositor IDs.
    // Resolve against the control backend, never publish the launcher's IDs.
    const launchedWindows = await this.listWindows(driver, {})
    const pid = launchResult['pid']
    const identityTerms = this.getApplicationIdentityTerms(
      parameters,
      launchResult
    )
    const acceptsExistingWindowMutation =
      (Array.isArray(parameters['urls']) && parameters['urls'].length > 0) ||
      // Launchers may forward a URL to an existing process and exit immediately.
      (Array.isArray(parameters['additional_arguments']) &&
        parameters['additional_arguments'].some((argument) =>
          typeof argument === 'string' && URL.canParse(argument)))
    const reportedWindow = this.findLaunchedWindow(
      launchedWindows,
      baseline,
      typeof pid === 'number' ? pid : null,
      identityTerms,
      acceptsExistingWindowMutation
    )
    if (reportedWindow) {
      return {
        result: {
          ...launchResult,
          pid: reportedWindow['pid'] ?? pid,
          window_ready: true,
          windows: [reportedWindow]
        },
        ready: true
      }
    }

    input.onProgress?.({
      source: 'log',
      message: 'Waiting briefly for the application window to become ready.'
    })

    for (const delayMs of COMPUTER_USE_LAUNCH_WINDOW_RETRY_DELAYS_MS) {
      await this.sleep(delayMs)
      const windows = await this.listWindows(driver, {})
      const window = this.findLaunchedWindow(
        windows,
        baseline,
        typeof pid === 'number' ? pid : null,
        identityTerms,
        acceptsExistingWindowMutation
      )
      if (window) {
        return {
          result: {
            ...launchResult,
            pid: window['pid'] ?? pid,
            window_ready: true,
            windows: [window]
          },
          ready: true
        }
      }
    }

    return {
      errorCode: APPLICATION_WINDOW_UNAVAILABLE_CODE,
      result: { ...launchResult, windows: [], window_ready: false },
      ready: false
    }
  }

  private async listWindows(
    driver: ComputerUseDriver,
    parameters: Record<string, unknown>
  ): Promise<Array<Record<string, unknown>>> {
    const result = await driver.callTool(
      'list_windows',
      JSON.stringify({ on_screen_only: false, ...parameters })
    )
    if (result.isError || result.errorCode) {
      return []
    }

    return getApplicationWindows(this.parseResult(result)['windows'])
  }

  private parseResult(result: CuaToolResult): Record<string, unknown> {
    return (
      parseJsonRecord(result.structuredJson) ||
      parseJsonRecord(result.rawJson) ||
      {}
    )
  }

  private findLaunchedWindow(
    windows: Array<Record<string, unknown>>,
    baseline: Map<string, Record<string, unknown>>,
    pid: number | null,
    identityTerms: string[],
    acceptsExistingWindowMutation: boolean
  ): Record<string, unknown> | null {
    const exactProcessWindow =
      pid === null ? null : windows.find((window) => window['pid'] === pid)
    if (exactProcessWindow) {
      return exactProcessWindow
    }

    const matchingApplicationWindow = windows.find((window) =>
      this.windowMatchesApplication(window, identityTerms)
    )
    if (matchingApplicationWindow) {
      return matchingApplicationWindow
    }

    const newlyVisibleWindow = windows.find(
      (window) =>
        window['is_on_screen'] !== false &&
        !baseline.has(this.getWindowIdentity(window))
    )
    if (newlyVisibleWindow) {
      return newlyVisibleWindow
    }

    const newlyFocusedWindow = windows.find((window) => {
      const previous = baseline.get(this.getWindowIdentity(window))
      return (
        (window['active'] === true || window['focused'] === true) &&
        previous?.['active'] !== true &&
        previous?.['focused'] !== true
      )
    })
    if (newlyFocusedWindow) {
      return newlyFocusedWindow
    }

    if (!acceptsExistingWindowMutation) {
      return null
    }

    // OS URL handlers commonly reuse an existing app window. Prefer the
    // frontmost window whose title changed after launch instead of trusting an
    // unrelated window returned by the driver.
    return (
      windows
        .filter((window) => {
          const previous = baseline.get(this.getWindowIdentity(window))
          return previous && previous['title'] !== window['title']
        })
        .sort(
          (left, right) =>
            this.getWindowZIndex(right) - this.getWindowZIndex(left)
        )[0] || null
    )
  }

  private windowMatchesApplication(
    window: Record<string, unknown>,
    identityTerms: string[]
  ): boolean {
    if (identityTerms.length === 0) {
      return false
    }

    const windowIdentity = [window['app_name'], window['title']]
      .filter((value): value is string => hasText(value))
      .join(' ')
      .toLocaleLowerCase()
    return identityTerms.some((term) => windowIdentity.includes(term))
  }

  private getApplicationIdentityTerms(
    parameters: Record<string, unknown>,
    result: Record<string, unknown>
  ): string[] {
    const launchPath = parameters['launch_path']
    const launchCommand = hasText(launchPath)
      ? launchPath.trim().split(' ')[0]
      : null
    const values = [
      result['name'],
      result['bundle_id'],
      parameters['name'],
      parameters['bundle_id'],
      launchCommand ? this.getExecutableName(launchCommand) : null
    ]

    return [
      ...new Set(
        values
          .filter((value): value is string => hasText(value))
          .map((value) => value.trim().toLocaleLowerCase())
          .filter((value) => value.length > 1)
      )
    ]
  }

  private getExecutableName(command: string): string {
    const candidates = [path.posix.basename(command), path.win32.basename(command)]
    return candidates.sort((first, second) => first.length - second.length)[0]!
  }

  private getWindowIdentity(window: Record<string, unknown>): string {
    if (window['window_id'] !== undefined && window['window_id'] !== null) {
      return JSON.stringify(['window_id', window['window_id']])
    }

    return JSON.stringify([
      window['pid'],
      window['app_name'],
      window['title']
    ])
  }

  private getWindowZIndex(window: Record<string, unknown>): number {
    const zIndex = window['z_index']
    return typeof zIndex === 'number' && Number.isFinite(zIndex) ? zIndex : -1
  }

  private sleep(delayMs: number): Promise<void> {
    return new Promise((resolve) => {
      setTimeout(resolve, delayMs)
    })
  }
}
