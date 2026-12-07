import { EventEmitter, once } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import LocalSynthesizer from '@/core/tts/synthesizers/local-synthesizer'
import { PYTHON_TCP_CLIENT, SOCKET_SERVER, TTS } from '@/core'

vi.mock('@/constants', () => ({ HAS_ASR: true, LANG: 'en-US' }))
vi.mock('@/core', () => ({
  PYTHON_TCP_CLIENT: { ee: new EventEmitter(), emit: vi.fn() },
  SOCKET_SERVER: { socket: new EventEmitter() },
  TTS: { em: new EventEmitter() }
}))
vi.mock('@/helpers/log-helper', () => ({
  LogHelper: { title: vi.fn(), success: vi.fn(), warning: vi.fn() }
}))

let root: string
let outputPath: string

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'leon voice media '))
  outputPath = path.join(root, 'synthesized speech.wav')
  await fs.copyFile(new URL('../../fixtures/artifacts/a-soft-note.wav', import.meta.url), outputPath)
  await new LocalSynthesizer('en-US').synthesize('Hello')
})

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true })
})

describe('Local speech playback', () => {
  it('uses the synthesizer duration for playback and active listening', async () => {
    const chunk = await fs.readFile(outputPath)
    const saved = once(TTS.em, 'saved')
    const playbackEnded = new Promise<void>((resolve) => {
      SOCKET_SERVER.socket!.once('tts-end-of-speech', resolve)
    })
    const stream = vi.fn()
    SOCKET_SERVER.socket!.once('tts-stream', stream)
    PYTHON_TCP_CLIENT.ee.emit('tts-audio-streaming', { outputPath, audioId: 'speech', durationMs: 125 })

    await expect(saved).resolves.toEqual([125])
    expect(stream).toHaveBeenCalledExactlyOnceWith({ chunk, audioId: 'speech' })
    expect(PYTHON_TCP_CLIENT.emit).toHaveBeenCalledWith('leon-speech-audio-ended', 0.125)
    await playbackEnded
    await expect(fs.stat(outputPath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('skips untimed audio and releases the speech queue', async () => {
    const saved = once(TTS.em, 'saved')
    const stream = vi.fn()
    SOCKET_SERVER.socket!.on('tts-stream', stream)
    PYTHON_TCP_CLIENT.ee.emit('tts-audio-streaming', { outputPath, audioId: 'speech' })

    await expect(saved).resolves.toEqual([0])
    expect(stream).not.toHaveBeenCalled()
    expect(PYTHON_TCP_CLIENT.emit).toHaveBeenCalledWith('leon-speech-audio-ended', 0)
    await expect(fs.stat(outputPath)).rejects.toMatchObject({ code: 'ENOENT' })
    SOCKET_SERVER.socket!.off('tts-stream', stream)
  })
})
