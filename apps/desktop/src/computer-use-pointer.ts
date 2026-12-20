import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type Socket } from 'node:net'
import { fileURLToPath } from 'node:url'
import { app, BrowserWindow, screen, type Point } from 'electron'

import {
  isWaylandSession, pointerAddress, pointerEndpoint, POINTER_ID_BYTES, POINTER_TIMEOUT_MS,
  POINTER_ARRIVED, POINTER_DELIVERED, type DesktopPointerEvent, type DesktopPointerPoint
} from '../../../bridges/runtime/nodejs/desktop-pointer'

const MAX_EVENT_BYTES = 512
const POINTER_DOCUMENT = fileURLToPath(new URL('./pointer.html', import.meta.url))

function displayPoint(point: DesktopPointerPoint): Point {
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) {
    throw new Error('Invalid pointer position')
  }
  if (point.primary) {
    const { bounds } = screen.getPrimaryDisplay()
    return { x: bounds.x + Math.floor(point.x * bounds.width), y: bounds.y + Math.floor(point.y * bounds.height) }
  }
  const physical = { x: Math.round(point.x), y: Math.round(point.y) }

  return process.platform === 'darwin' ? physical : screen.screenToDipPoint(physical)
}

/**
 * A local, output-only surface. Opening or closing it must never focus Leon,
 * move the system cursor or expose a desktop control channel to the client.
 */
export async function serveComputerUsePointer(owner?: BrowserWindow): Promise<void> {
  // Native Wayland windows cannot choose absolute screen coordinates.
  if (isWaylandSession(process.platform, process.env)) {
    return
  }

  const id = randomBytes(POINTER_ID_BYTES * 2).toString('hex')
  const address = pointerAddress(id)
  let surface: BrowserWindow | undefined
  let previous: { point: Point, hardware: Point } | undefined
  let active: Socket | undefined

  async function play(socket: Socket, event: DesktopPointerEvent): Promise<void> {
    const point = displayPoint(event)
    const { bounds } = screen.getDisplayNearestPoint(point)
    if (owner?.isDestroyed() || typeof event.click !== 'boolean') {
      return
    }
    const hardware = screen.getCursorScreenPoint()
    const start = previous && previous.hardware.x === hardware.x && previous.hardware.y === hardware.y
      ? previous.point : hardware

    if (!surface || surface.isDestroyed()) {
      surface = new BrowserWindow({
        ...bounds, frame: false, transparent: true, focusable: false, show: false,
        skipTaskbar: true, hasShadow: false, enableLargerThanScreen: true,
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false,
          backgroundThrottling: false, partition: 'leon-pointer' }
      })
      surface.setIgnoreMouseEvents(true)
      surface.setAlwaysOnTop(true, 'screen-saver')
      if (process.platform !== 'win32') {
        surface.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
      }
      surface.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      surface.webContents.on('will-navigate', (event) => event.preventDefault())
      await surface.loadFile(POINTER_DOCUMENT)
    }
    if (socket.destroyed || surface.isDestroyed()) {
      return
    }
    surface.setBounds(bounds)
    // Window managers can constrain the requested bounds (menu bar, dock,
    // display insets). Use the actual content origin in screen DIP.
    const content = surface.getContentBounds()
    const local = ({ x, y }: Point): Point => ({ x: x - content.x, y: y - content.y })
    const target = local(point)
    if (target.x < 0 || target.y < 0 || target.x >= content.width || target.y >= content.height) {
      return
    }
    const from = event.from ? local(displayPoint(event.from)) : undefined
    const motion = { ...(from ?? target), from: local(start), batch: event.batch }
    const arrived = surface.webContents.executeJavaScript(`window.movePointer(${JSON.stringify(motion)})`)
    surface.showInactive()
    await arrived
    if (socket.destroyed || active !== socket) {
      return
    }
    // A refusal or cancellation closes the socket without confirming a
    // click. Never play feedback for an input that wasn't delivered.
    const delivered = new Promise<boolean>((resolve) => {
      socket.once('data', (ack) => resolve(ack.toString() === POINTER_DELIVERED))
      socket.once('close', () => resolve(false))
    })
    // Start the drag with the driver. The initial glide only takes the
    // pointer to the mouse-down position.
    const duration = event.durationMs
    let dragging
    if (from && typeof duration === 'number' && Number.isFinite(duration) && duration >= 0) {
      socket.setTimeout(POINTER_TIMEOUT_MS + duration)
      const drag = { ...target, from, durationMs: duration }
      dragging = surface.webContents.executeJavaScript(`window.dragPointer(${JSON.stringify(drag)})`)
    }
    socket.write(POINTER_ARRIVED)
    const [confirmed] = await Promise.all([delivered, dragging])
    if (confirmed && active === socket && !surface.isDestroyed()) {
      previous = { point, hardware: screen.getCursorScreenPoint() }
      // Confirm each delivery, but only hold the surface for the final pulse.
      if (!event.batch || event.batch === 'last') {
        await surface.webContents.executeJavaScript(`window.finishPointer(${event.click})`)
      }
    }
  }

  const server = createServer((socket) => {
    socket.on('error', () => socket.destroy())
    socket.setTimeout(POINTER_TIMEOUT_MS, () => socket.destroy())
    socket.write(id.slice(0, POINTER_ID_BYTES * 2))
    let payload = ''
    socket.on('data', function receive(chunk) {
      payload += chunk
      if (payload.length > MAX_EVENT_BYTES || active || owner?.isDestroyed()) {
        socket.destroy()
        return
      }
      if (!payload.endsWith('\n')) {
        return
      }
      if (!payload.startsWith(id.slice(POINTER_ID_BYTES * 2))) {
        socket.destroy()
        return
      }
      socket.off('data', receive)
      active = socket
      const hide = (): void => {
        if (active === socket) {
          active = undefined
          if (surface && !surface.isDestroyed()) {
            surface.hide()
          }
        }
      }
      socket.once('close', hide)
      // The tool waits for EOF before capturing evidence. A disconnected
      // worker must also remove its overlay immediately.
      void Promise.resolve().then(() => play(socket, JSON.parse(payload.slice(POINTER_ID_BYTES * 2)))).catch(() => {
        if (active === socket) {
          surface?.destroy()
        }
      }).finally(() => {
        hide()
        socket.end()
      })
    })
  })

  const close = (): void => {
    active?.destroy()
    surface?.destroy()
    server.close()
  }
  try {
    await new Promise<void>((resolve, reject) => {
      server.on('error', reject)
      server.listen(address, resolve)
    })
    if (process.platform !== 'win32') {
      await chmod(address, 0o600)
    }
    if (!owner) {
      // Only the spawning tool worker can discover this host. Never
      // overwrite the profile descriptor when Desktop opens alongside it.
      app.once('will-quit', close)
      process.stdout.write(id)
      return
    }

    const { LEON_HOME_PATH, LEON_PROFILE_NAME } = await import('../runtime/bootstrap-runtime.mjs')
    const endpoint = pointerEndpoint(LEON_HOME_PATH, LEON_PROFILE_NAME)
    await mkdir(endpoint.directory, { recursive: true, mode: 0o700 })
    await writeFile(endpoint.file, id, { mode: 0o600 })
    const stop = (): void => {
      close()
      void readFile(endpoint.file, 'utf8').then(async (current) => {
        if (current === id) {
          await rm(endpoint.file, { force: true })
        }
      }).catch(() => undefined)
    }
    if (owner.isDestroyed()) {
      stop()
    } else {
      owner.once('closed', stop)
    }
  } catch (error) {
    close()
    throw error
  }
}
