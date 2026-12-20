import { readFile } from 'node:fs/promises'
import { connect } from 'node:net'

import { LEON_HOME_PATH } from '@/leon-roots'
import {
  isWaylandSession, pointerAddress, pointerEndpoint, POINTER_ID_BYTES, POINTER_TIMEOUT_MS,
  POINTER_ARRIVED, POINTER_DELIVERED, type DesktopPointerEvent, type DesktopPointerPoint
} from '@@/bridges/runtime/nodejs/desktop-pointer'
import type { ComputerUseImageDimensions, CuaExecutionContext } from './types'
import { asRecord } from './utils'

const CONNECT_TIMEOUT_MS = 250
// The driver's default is shared by desktop and window drags.
const DEFAULT_DRAG_DURATION_MS = 500

interface PointerConnection {
  close: () => void
  move: (event: DesktopPointerEvent) => Promise<void>
  finish: () => Promise<void>
}

/**
 * Prefer the profile's Desktop instance. If it isn't running, the tool can
 * start the same isolated renderer without opening the main application.
 */
export async function connectDesktopPointer(input: CuaExecutionContext): Promise<PointerConnection | undefined> {
  if (isWaylandSession(process.platform, process.env)) {
    return
  }
  const endpoint = pointerEndpoint(LEON_HOME_PATH, input.profileName)
  const id = await readFile(endpoint.file, 'utf8').catch(() => '')
  const desktop = await connectPointer(id, input.signal)
  if (desktop || input.signal?.aborted) {
    return desktop
  }
  const helper = await input.getPointerHost?.().catch(() => undefined)
  return connectPointer(helper, input.signal)
}

async function connectPointer(id: string | undefined, signal?: AbortSignal): Promise<PointerConnection | undefined> {
  if (id?.length !== POINTER_ID_BYTES * 4 || signal?.aborted) {
    return
  }

  const socket = connect({ path: pointerAddress(id), signal })
  const closed = new Promise<void>((resolve) => {
    socket.once('close', () => resolve())
  })
  socket.on('error', () => socket.destroy())
  socket.setTimeout(CONNECT_TIMEOUT_MS, () => socket.destroy())
  const greeting = new Promise<string>((resolve) => {
    let proof = ''
    socket.on('data', function greet(chunk) {
      proof += chunk
      if (proof.length >= POINTER_ID_BYTES * 2) {
        socket.off('data', greet)
        resolve(proof)
      }
    })
  })
  if (await Promise.race([greeting, closed]) !== id.slice(0, POINTER_ID_BYTES * 2)) {
    socket.destroy()
    return
  }
  socket.setTimeout(POINTER_TIMEOUT_MS)
  return {
    close(): void {
      socket.destroy()
    },
    async move(event: DesktopPointerEvent): Promise<void> {
      if (!socket.destroyed) {
        const arrived = new Promise<void>((resolve) => {
          socket.once('data', (ack) => {
            if (ack.toString() !== POINTER_ARRIVED) {
              socket.destroy()
            }
            resolve()
          })
        })
        if (event.durationMs) {
          socket.setTimeout(POINTER_TIMEOUT_MS + event.durationMs)
        }
        socket.write(id.slice(POINTER_ID_BYTES * 2) + JSON.stringify(event) + '\n')
        await Promise.race([arrived, closed])
      }
    },
    async finish(): Promise<void> {
      if (!socket.destroyed) {
        socket.write(POINTER_DELIVERED)
        await closed
      }
    }
  }
}

/**
 * Convert already validated capture pixels for display only. Native input
 * always keeps its own target, coordinate system and revision checks.
 */
export function getPointerEvent(
  action: string,
  parameters: Record<string, unknown>,
  source: ComputerUseImageDimensions,
  bounds: Record<string, unknown> | null,
  element?: { x: number, y: number }
): DesktopPointerEvent | undefined {
  const surface = asRecord(parameters['target'])
  if (surface?.['kind'] === 'desktop' && surface['display_id'] !== 'primary') {
    return
  }
  const primary = surface?.['kind'] === 'desktop' || parameters['scope'] === 'desktop'

  function point(x: unknown, y: unknown): DesktopPointerPoint | undefined {
    if (typeof x !== 'number' || typeof y !== 'number' ||
        !(x >= 0 && y >= 0 && x < source.width && y < source.height)) {
      return
    }
    const u = x / source.width
    const v = y / source.height
    if (primary) {
      return { x: u, y: v, primary: true }
    }
    if (bounds && [bounds['x'], bounds['y'], bounds['width'], bounds['height']].every(Number.isFinite) &&
        Number(bounds['width']) > 0 && Number(bounds['height']) > 0) {
      return {
        x: Number(bounds['x']) + u * Number(bounds['width']),
        y: Number(bounds['y']) + v * Number(bounds['height'])
      }
    }
    return
  }

  if (action === 'drag') {
    const from = point(parameters['from_x'], parameters['from_y'])
    const to = point(parameters['to_x'], parameters['to_y'])
    const durationMs = parameters['duration_ms'] ?? DEFAULT_DRAG_DURATION_MS
    return from && to && typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0
      ? { ...to, from, durationMs, click: false } : undefined
  }
  const target = point(element?.x ?? parameters['x'], element?.y ?? parameters['y'])
  return target && { ...target, click: action === 'click' }
}
