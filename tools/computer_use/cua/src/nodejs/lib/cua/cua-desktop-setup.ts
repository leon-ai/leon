import type { CuaExecutionContext } from '../types'
import { CuaDesktopSetupState, LinuxDesktopSetup } from './linux/desktop-setup'

export { CuaDesktopSetupState, CuaDesktopSetupPendingError, CuaWindowAccessError,
  isCuaWaylandSession, WAYLAND_ENV } from './linux/desktop-setup'

/**
 * Keep per-worker setup local to the executing desktop. Remote devices
 * may have different permissions and a different OS from the host.
 */
export class CuaDesktopSetup {
  private readonly linux?: LinuxDesktopSetup

  public constructor(
    getResources?: () => Promise<string>,
    platform: NodeJS.Platform = process.platform,
    environment: NodeJS.ProcessEnv = process.env,
    dataHome?: string
  ) {
    if (platform === 'linux') {
      this.linux = new LinuxDesktopSetup(getResources, platform, environment, dataHome)
    }
  }

  /**
   * Prepare compositor access before creating the local driver.
   */
  public async ensure(
    onProgress?: CuaExecutionContext['onProgress'],
    signal?: AbortSignal
  ): Promise<CuaDesktopSetupState> {
    return this.linux?.ensure(onProgress, signal) ?? CuaDesktopSetupState.Ready
  }
}
