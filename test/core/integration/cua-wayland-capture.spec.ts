import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { execa } from 'execa'
import { beforeAll, describe, expect, it, vi } from 'vitest'

import { getFfmpegBinaryPath } from '@@/tools/computer_use/cua/src/nodejs/lib/ffmpeg'
import {
  CuaWaylandCaptureAdapter,
  normalizeGnomeCapture,
  parseGnomeCaptureLayout
} from '@@/tools/computer_use/cua/src/nodejs/lib/cua/linux/wayland-capture'
import type { ComputerUseDriver, CuaToolResult } from '@@/tools/computer_use/cua/src/nodejs/lib/types'
import { ComputerUseArtifactStore } from '@@/tools/computer_use/cua/src/nodejs/lib/computer-use-artifact-store'

const CAPTURE_FIXTURE_TIMEOUT_MS = 120_000
const LAYOUT = { width: 600, height: 450, serial: 1, unscaledSingleMonitor: false }
const BOUNDS = { x: 300, y: 150, width: 150, height: 150 }
let ffmpeg: string
let desktop: Buffer
let nativeWindow: Buffer

beforeAll(async () => {
  ffmpeg = await getFfmpegBinaryPath()

  // Render a fixture, not a live desktop: physical (400,200), logical (300,150).
  const result = await execa(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
    '-i', 'color=red:s=800x600,drawbox=x=400:y=200:w=200:h=200:color=lime:t=fill,drawbox=x=544:y=288:w=8:h=8:color=blue:t=fill',
    '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'png', 'pipe:1'
  ], { encoding: 'buffer' })
  desktop = Buffer.from(result.stdout)
  const windowResult = await execa(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
    '-i', 'color=blue:s=75x75,format=rgb24',
    '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'png', 'pipe:1'
  ], { encoding: 'buffer' })
  nativeWindow = Buffer.from(windowResult.stdout)
}, CAPTURE_FIXTURE_TIMEOUT_MS)

async function centerPixel(image: Buffer, x = 'iw/2', y = 'ih/2'): Promise<number[]> {
  const { stdout } = await execa(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-i', 'pipe:0',
    '-vf', `crop=1:1:${x}:${y}:exact=1`, '-frames:v', '1',
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'
  ], { input: image, encoding: 'buffer' })
  return [...stdout]
}

function result(state: Record<string, unknown>, image?: Buffer): CuaToolResult {
  return {
    text: '', isError: false, degraded: false,
    rawJson: JSON.stringify(state), structuredJson: JSON.stringify(state),
    images: image ? [{ dataBase64: image.toString('base64'), mimeType: 'image/png' }] : []
  }
}

function driver(
  windowBounds = BOUNDS,
  otherWindows: Record<string, unknown>[] = [],
  observedBounds = BOUNDS
): ComputerUseDriver {
  return {
    isAvailable: () => true, shutdown: async (): Promise<void> => {}, uniffiDestroy: (): void => {},
    listToolsJson: async () => '{}',
    callTool: vi.fn(async (name: string, args: string) => {
      if (name === 'get_desktop_state') return result({ screenshot_width: 800, screenshot_height: 600 }, desktop)
      if (name === 'list_windows') return result({ windows: [
        { pid: 10, window_id: 20, bounds: windowBounds, is_on_screen: true, z_index: 10 }, ...otherWindows
      ] })
      if (name === 'zoom') return result({ width: 140, height: 140 }, desktop)
      const target = { pid: 10, window_id: 20, window_bounds: observedBounds }
      if (JSON.parse(args)['include_screenshot'] === false) {
        return result(target)
      }

      return result({
        ...target, screenshot_frame_valid: true, frame_scale: 0.5,
        screenshot_width: 75, screenshot_height: 75
      }, nativeWindow)
    })
  }
}

describe('GNOME coordinate normalization', () => {
  it('adds zoom pixel guides only to the model attachment without moving image coordinates', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'leon-zoom-guide-'))
    const store = new ComputerUseArtifactStore()
    vi.spyOn(store, 'getArtifactDirectory').mockReturnValue(directory)
    try {
      const images = await store.persistImages({
        toolkitId: 'computer_use', toolId: 'cua', functionName: 'zoom', parameters: {}
      }, 'zoom', { width: 800, height: 600 }, result({}, desktop))
      const model = Buffer.from(images.modelFiles[0]!.dataBase64, 'base64')
      expect(model.equals(desktop)).toBe(false)
      expect(model.readUInt32BE(16)).toBe(800)
      expect(model.readUInt32BE(20)).toBe(600)
      expect((await centerPixel(model, '548', '292'))[2]).toBeGreaterThan(240)
      expect((await centerPixel(model, '50', '30'))[1]).toBeGreaterThan(40)
      expect(await fs.readFile(String(images.artifacts[0]!['path']))).toEqual(desktop)
      expect(images.transform).toEqual({
        artifactPath: images.artifacts[0]!['path'],
        source: { width: 800, height: 600 }, model: { width: 800, height: 600 }, fromZoom: true
      })
    } finally {
      await fs.rm(directory, { recursive: true, force: true })
    }
  })

  it('crops the actual window at fractional scale and preserves native resize dimensions', async () => {
    const adapter = new CuaWaylandCaptureAdapter(driver(), async () => LAYOUT)
    const capture = await adapter.callTool('get_window_state', JSON.stringify({ pid: 10, window_id: 20, session: 'test' }))
    const png = Buffer.from(capture.images[0]!.dataBase64, 'base64')
    expect(png.readUInt32BE(16)).toBe(75)
    expect(png.readUInt32BE(20)).toBe(75)
    const [red, green, blue] = await centerPixel(png)
    expect(green).toBeGreaterThan(240)
    expect(red).toBeLessThan(10)
    expect(blue).toBeLessThan(10)
  })

  it('returns desktop pixels in the same logical frame as input', async () => {
    const adapter = new CuaWaylandCaptureAdapter(driver(), async () => LAYOUT)
    const capture = await adapter.callTool('get_desktop_state', '{}')
    expect(JSON.parse(capture.structuredJson!)).toMatchObject({
      screenshot_width: 600, screenshot_height: 450, screen_width: 600, screen_height: 450
    })
    const png = Buffer.from(capture.images[0]!.dataBase64, 'base64')
    expect(png.readUInt32BE(16)).toBe(600)
    expect(png.readUInt32BE(20)).toBe(450)
  })

  it('passes through input, clipboard, and accessibility-only observations without reading the layout', async () => {
    const native = driver()
    const read = vi.fn(async () => LAYOUT)
    const adapter = new CuaWaylandCaptureAdapter(native, read)
    for (const name of ['click', 'type_text', 'clipboard_read']) {
      const args = JSON.stringify({ x: 350, y: 200, session: 'test' })
      await adapter.callTool(name, args)
      expect(native.callTool).toHaveBeenLastCalledWith(name, args)
    }
    const args = '{"pid":10,"window_id":20,"include_screenshot":false}'
    const observation = await adapter.callTool('get_window_state', args)
    expect(observation.images).toEqual([])
    expect(native.callTool).toHaveBeenLastCalledWith('get_window_state', args)
    expect(read).not.toHaveBeenCalled()
  })

  it('rejects a window that moved between observation and the corrected capture', async () => {
    const adapter = new CuaWaylandCaptureAdapter(driver({ ...BOUNDS, x: 310 }), async () => LAYOUT)
    await expect(adapter.callTool('get_window_state', '{"pid":10,"window_id":20}')).rejects.toThrow('window moved')
  })

  it.each([20, null])('rejects overlapping windows with higher or unknown stacking (%s)', async (zIndex) => {
    const native = driver(BOUNDS, [{ pid: 30, window_id: 40, bounds: BOUNDS, is_on_screen: true, z_index: zIndex }])
    const adapter = new CuaWaylandCaptureAdapter(native, async () => LAYOUT)
    const capture = await adapter.callTool('get_window_state', '{"pid":10,"window_id":20}')
    expect(capture.isError).toBe(true)
    expect(capture.errorCode).toBe('window_capture_occluded')
    expect(capture.images).toEqual([])
  })

  it('keeps the native frame on an unscaled output with no covering window', async () => {
    const native = driver(BOUNDS, [
      { bounds: BOUNDS, is_on_screen: true, z_index: 5 },
      { bounds: { ...BOUNDS, x: 0 }, is_on_screen: true, z_index: 20 },
      { bounds: BOUNDS, is_on_screen: false, z_index: 30 }
    ])
    const adapter = new CuaWaylandCaptureAdapter(native, async () => ({
      ...LAYOUT, unscaledSingleMonitor: true
    }))
    const capture = await adapter.callTool('get_window_state', '{"pid":10,"window_id":20}')
    expect(capture.isError).toBe(false)
    expect(capture.images[0]?.dataBase64).toBe(nativeWindow.toString('base64'))
    expect(vi.mocked(native.callTool).mock.calls.map(([name]) => name))
      .toEqual(['get_window_state', 'list_windows'])
  })

  it('rejects a display change during capture', async () => {
    const read = vi.fn().mockResolvedValueOnce(LAYOUT).mockResolvedValue({ ...LAYOUT, serial: 2 })
    const adapter = new CuaWaylandCaptureAdapter(driver(), read)
    await expect(adapter.callTool('get_desktop_state', '{}')).rejects.toThrow('layout changed')
  })

  it('does not dispatch input against a superseded display layout', async () => {
    const native = driver()
    const read = vi.fn().mockResolvedValue(LAYOUT)
    const adapter = new CuaWaylandCaptureAdapter(native, read)
    await adapter.callTool('get_desktop_state', '{"session":"test"}')
    read.mockResolvedValue({ ...LAYOUT, serial: 2 })
    await expect(adapter.callTool('click', '{"session":"test","x":350,"y":200}')).rejects.toThrow('before input')
    expect(native.callTool).toHaveBeenCalledTimes(1)
  })

  it('leaves window resize translation to native zoom and aligns the corrected crop with input', async () => {
    const native = driver()
    const adapter = new CuaWaylandCaptureAdapter(native, async () => LAYOUT)
    await adapter.callTool('get_window_state', '{"pid":10,"window_id":20}')
    const args = '{"pid":10,"window_id":20,"x1":12.5,"y1":12.5,"x2":62.5,"y2":62.5}'
    const capture = await adapter.callTool('zoom', args)
    expect(native.callTool).toHaveBeenCalledWith('zoom', args)
    expect(capture.images[0]!.mimeType).toBe('image/png')
    const png = Buffer.from(capture.images[0]!.dataBase64, 'base64')
    expect(png.readUInt32BE(16)).toBe(140)
    expect((await centerPixel(png))[1]).toBeGreaterThan(240)
    // Physical (548,292) -> logical (411,219) -> window (111,69)
    // -> padded zoom (106,64). Verify the image and input share that origin.
    expect((await centerPixel(png, '106', '64'))[2]).toBeGreaterThan(240)
    await adapter.callTool('click', '{"pid":10,"window_id":20,"x":106,"y":64,"from_zoom":true,"delivery_mode":"foreground"}')
    expect(native.callTool).toHaveBeenLastCalledWith('click', JSON.stringify({
      pid: 10, window_id: 20, x: 106, y: 64, from_zoom: true, delivery_mode: 'foreground'
    }))
  })

  it('requires the matching full-window observation before zoom', async () => {
    const native = driver()
    const adapter = new CuaWaylandCaptureAdapter(native, async () => LAYOUT)
    const args = { pid: 10, window_id: 20, x1: 10, y1: 10, x2: 50, y2: 50 }
    await expect(adapter.callTool('zoom', JSON.stringify(args))).rejects.toThrow('Observe the full window')
    await adapter.callTool('get_window_state', JSON.stringify(args))
    await expect(adapter.callTool('zoom', JSON.stringify({ ...args, window_id: 21 }))).rejects.toThrow('Observe the full window')
    await adapter.callTool('end_session', '{}')
    await expect(adapter.callTool('zoom', JSON.stringify(args))).rejects.toThrow('Observe the full window')
  })

  it('requires an unambiguous window observation when zoom omits the session', async () => {
    const adapter = new CuaWaylandCaptureAdapter(driver(), async () => LAYOUT)
    const args = { pid: 10, window_id: 20, x1: 10, y1: 10, x2: 50, y2: 50 }
    await adapter.callTool('get_window_state', JSON.stringify({ ...args, session: 'first' }))
    expect((await adapter.callTool('zoom', JSON.stringify(args))).isError).toBe(false)
    await adapter.callTool('get_window_state', JSON.stringify({ ...args, session: 'second' }))
    await expect(adapter.callTool('zoom', JSON.stringify(args))).rejects.toThrow('Observe the full window')
    expect((await adapter.callTool('zoom', JSON.stringify({ ...args, session: 'second' }))).isError).toBe(false)
  })

  it('leaves an unscaled desktop unchanged', async () => {
    expect(await normalizeGnomeCapture(desktop, {
      width: 800, height: 600, serial: 1, unscaledSingleMonitor: true
    })).toBe(desktop)
  })

  it('refuses incompatible geometry and partially off-screen windows', async () => {
    await expect(normalizeGnomeCapture(desktop, { ...LAYOUT, width: 500 })).rejects.toThrow('display layout')
    const bounds = { ...BOUNDS, x: -1 }
    const adapter = new CuaWaylandCaptureAdapter(driver(bounds, [], bounds), async () => LAYOUT)
    await expect(adapter.callTool('get_window_state', '{"pid":10,"window_id":20}')).rejects.toThrow('outside')
  })
})

describe('Mutter display layout', () => {
  it.each([1, 1.25, 4 / 3, 1.5, 2])('derives logical dimensions at scale %s', (scale) => {
    const spec = ['DP-1', 'vendor', 'model', 'serial']
    const response = { data: [1,
      [[spec, [['mode', 2_400, 1_800, 60, 1, [scale], { 'is-current': { data: true } }]], {}]],
      [[0, 0, scale, 0, true, [spec], {}]],
      { 'layout-mode': { data: 1 } }
    ] }
    expect(parseGnomeCaptureLayout(response)).toEqual({
      width: Math.round(2_400 / scale), height: Math.round(1_800 / scale),
      serial: 1, unscaledSingleMonitor: scale === 1
    })
  })

  it('accounts for rotated outputs and monitor offsets', () => {
    const first = ['DP-1'], second = ['DP-2']
    const response = { data: [2,
      [first, second].map((spec) => [spec, [['mode', 1_920, 1_080, 60, 1, [1], { 'is-current': { data: true } }]], {}]),
      [[0, 0, 1, 0, true, [first], {}], [1_920, 0, 1, 1, false, [second], {}]],
      { 'layout-mode': { data: 1 } }
    ] }
    expect(parseGnomeCaptureLayout(response)).toEqual({
      width: 3_000, height: 1_920, serial: 2, unscaledSingleMonitor: false
    })
  })
})
