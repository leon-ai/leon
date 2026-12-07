import { EventEmitter, once } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { execa } from 'execa'
import ffmpegStatic from 'ffmpeg-static'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import ASR from '@/core/asr/asr'
import LocalSynthesizer from '@/core/tts/synthesizers/local-synthesizer'
import { TTSSynthesizerBase } from '@/core/tts/tts-synthesizer-base'
import { ASR_ENGINE, PYTHON_TCP_CLIENT, SOCKET_SERVER, TTS } from '@/core'

vi.mock('@/constants', () => ({ TMP_PATH: '', HAS_ASR: true, LANG: 'en-US' }))
vi.mock('@/core', () => ({
  ASR_ENGINE: { isParserReady: true, transcribe: vi.fn() },
  PYTHON_TCP_CLIENT: { ee: new EventEmitter(), emit: vi.fn() },
  SOCKET_SERVER: { socket: new EventEmitter() },
  TTS: { em: new EventEmitter() }
}))
vi.mock('@/helpers/log-helper', () => ({
  LogHelper: {
    title: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
    error: vi.fn()
  }
}))

class DurationReader extends TTSSynthesizerBase {
  protected name = 'Duration reader'
  protected lang = 'en-US' as const

  public async synthesize(): Promise<null> {
    return null
  }

  public duration(filename: string): Promise<number> {
    return this.getAudioDuration(filename)
  }
}

let root: string
let webm: Buffer
let source: string
let asr: ASR

beforeAll(async () => {
  if (!ffmpegStatic) {
    throw new Error('FFmpeg binary is unavailable')
  }

  root = await fs.mkdtemp(path.join(os.tmpdir(), 'leon voice media '))
  source = path.join(root, 'source audio.wav')
  const recording = path.join(root, 'recorded audio.webm')

  await execa(ffmpegStatic, [
    '-nostdin', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
    '-t', '0.25', source
  ])
  await execa(ffmpegStatic, ['-nostdin', '-i', source, '-c:a', 'libopus', recording])
  webm = await fs.readFile(recording)
})

beforeEach(() => {
  ASR_ENGINE.isParserReady = true
  asr = new ASR()
  asr.audioPaths = {
    webm: path.join(root, 'speech input.webm'),
    wav: path.join(root, 'speech output.wav')
  }
})

afterAll(async () => {
  if (root) {
    await fs.rm(root, { recursive: true, force: true })
  }
})

describe('Voice media processing', () => {
  it('converts WebM to mono 16 kHz PCM WAV before transcription and replaces previous output', async () => {
    await fs.writeFile(asr.audioPaths.wav, 'previous output')
    await asr.encode(webm)

    expect(ASR_ENGINE.transcribe).toHaveBeenCalledExactlyOnceWith(asr.audioPaths.wav)
    const { stdout } = await execa(ffmpegStatic!, [
      '-nostdin', '-v', 'error', '-f', 'wav', '-i', asr.audioPaths.wav,
      '-map', '0', '-c', 'copy', '-frames:a', '1', '-f', 'framecrc', 'pipe:1'
    ], { lines: true })

    expect(stdout.filter((line) => line.startsWith('#media_type'))).toEqual([
      '#media_type 0: audio'
    ])
    expect(stdout).toContain('#codec_id 0: pcm_s16le')
    expect(stdout).toContain('#sample_rate 0: 16000')
    expect(stdout).toContain('#channel_layout_name 0: mono')
  })

  it('rejects invalid recordings without transcribing stale output', async () => {
    await expect(asr.encode(Buffer.from('not audio'))).rejects.toThrow('Encoding error')
    expect(ASR_ENGINE.transcribe).not.toHaveBeenCalled()
  })

  it('rejects conversion when the speech parser is not ready', async () => {
    ASR_ENGINE.isParserReady = false

    await expect(asr.encode(webm)).rejects.toThrow('The speech recognition is not ready yet')
    expect(ASR_ENGINE.transcribe).not.toHaveBeenCalled()
  })

  it.each([
    { timing: 'uses the reported duration', payload: { durationMs: 125 }, expectedMs: 125 },
    { timing: 'measures the WAV when duration is omitted', payload: {}, expectedMs: 250 }
  ])('$timing for playback and active listening', async ({ payload, expectedMs }) => {
    const outputPath = path.join(root, 'synthesized speech.wav')
    await fs.copyFile(source, outputPath)

    await new LocalSynthesizer('en-US').synthesize('Hello')
    const saved = once(TTS.em, 'saved')
    const playbackEnded = new Promise<void>((resolve) => {
      SOCKET_SERVER.socket!.once('tts-end-of-speech', resolve)
    })
    PYTHON_TCP_CLIENT.ee.emit('tts-audio-streaming', { outputPath, audioId: 'speech', ...payload })

    await expect(saved).resolves.toEqual([expectedMs])
    expect(PYTHON_TCP_CLIENT.emit).toHaveBeenCalledWith('leon-speech-audio-ended', expectedMs / 1_000)
    await playbackEnded
    await expect(fs.stat(outputPath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('preserves the duration failure contract for missing files', async () => {
    await expect(new DurationReader().duration(path.join(root, 'missing.wav'))).rejects.toBe(0)
  })
})
