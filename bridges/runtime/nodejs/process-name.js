import { writeFileSync } from 'node:fs'

export const LEON_LAUNCHER_PROCESS_NAME = 'leon-launcher'

/**
 * Updates the Linux process monitor label while preserving the command line
 * used by launchers and process ownership checks.
 * @param {string} name
 */
export function setLinuxProcessName(name) {
  if (process.platform !== 'linux') {
    return
  }

  try {
    writeFileSync('/proc/self/comm', name)
  } catch {
    // Startup still works when procfs is unavailable or read-only.
  }
}
