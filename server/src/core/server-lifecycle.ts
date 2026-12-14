export const LEON_RESTART_EXIT_CODE = 77

type ShutdownHandler = (exitCode?: number) => void

let activeWork = 0
let restarting = false
let shutdownHandler: ShutdownHandler | null = null

export function setShutdownHandler(handler: ShutdownHandler): void {
  restarting = false
  shutdownHandler = handler
}

export function requestShutdown(exitCode = 0): void {
  if (shutdownHandler) {
    shutdownHandler(exitCode)
    return
  }

  process.exit(exitCode)
}

/**
 * Count work across profiles, including tools that outlive their parent turn.
 */
export function beginServerWork(): () => void {
  if (restarting) {
    throw new Error('I’m restarting for an update. Please try again in a moment.')
  }
  activeWork++

  return () => {
    activeWork--
  }
}

/**
 * A restart may only take ownership between turns.
 */
export function serverBusy(): boolean {
  return activeWork > 0 || restarting
}

/**
 * Close admission before persisting the restart so a new turn cannot race it.
 */
export function reserveUpdateRestart(): () => void {
  if (serverBusy()) {
    throw new Error('Let me finish my current work before I restart.')
  }
  restarting = true

  return () => {
    restarting = false
  }
}
