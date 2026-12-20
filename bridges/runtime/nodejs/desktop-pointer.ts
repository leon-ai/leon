import path from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'

export interface DesktopPointerPoint {
  x: number
  y: number
  // Desktop screenshots use pixels relative to the primary display.
  primary?: boolean
}

export interface DesktopPointerEvent extends DesktopPointerPoint {
  click: boolean
  batch?: 'first' | 'middle' | 'last'
  from?: DesktopPointerPoint
  durationMs?: number
}

export const POINTER_TIMEOUT_MS = 3_000
export const POINTER_ID_BYTES = 12
export const POINTER_ARRIVED = 'A'
export const POINTER_DELIVERED = 'D'

/** Detect Wayland even when the compositor also exposes an XWayland display. */
export function isWaylandSession(platform: NodeJS.Platform, environment: NodeJS.ProcessEnv): boolean {
  if (platform !== 'linux') {
    return false
  }
  const sessionType = environment['XDG_SESSION_TYPE']?.trim().toLowerCase()
  return sessionType === 'wayland' || (!sessionType && Boolean(environment['WAYLAND_DISPLAY']?.trim()))
}

/**
 * Restrict discovery to this installation and profile. Only the random pipe
 * identifier is written to disk, never the action or screen coordinates.
 */
export function pointerEndpoint(home: string, profile: string): {
  directory: string
  file: string
} {
  const key = createHash('sha256').update(profile).digest('hex').slice(0, 16)
  const directory = path.join(home, 'desktop')

  return {
    directory,
    file: path.join(directory, `pointer-v2-${key}`)
  }
}

/** Both embedded and standalone hosts use the same private socket names. */
export function pointerAddress(id: string): string {
  const name = createHash('sha256').update(id).digest('hex').slice(0, POINTER_ID_BYTES * 2)
  // Unix limits the entire socket name to about 100 bytes, even when
  // the owner's Leon home is nested under a deep installation path.
  return process.platform === 'win32' ? `\\\\.\\pipe\\leon-pointer-${name}` : path.join(tmpdir(), `leon-${name}.sock`)
}
