import { execa } from 'execa'
import ffmpegStatic from 'ffmpeg-static'

import type { LongLanguageCode } from '@/types'
import type { SynthesizeResult } from '@/core/tts/types'
import { LogHelper } from '@/helpers/log-helper'

const FFMPEG_OUTPUT_TIME_PREFIX = 'out_time_us='

export abstract class TTSSynthesizerBase {
  protected abstract name: string
  protected abstract lang: LongLanguageCode

  protected abstract synthesize(
    speech: string
  ): Promise<SynthesizeResult | null>

  /**
   * Measure playback in milliseconds when a synthesizer only supplies a file.
   */
  protected async getAudioDuration(audioFilePath: string): Promise<number> {
    try {
      if (!ffmpegStatic) {
        throw new Error('FFmpeg binary is unavailable')
      }

      // Copy audio packets to a null output to read their final timestamp without decoding.
      const { stdout } = await execa(ffmpegStatic, [
        '-nostdin', '-v', 'error', '-progress', 'pipe:1',
        '-i', audioFilePath, '-map', '0:a:0', '-c:a', 'copy', '-f', 'null', '-'
      ], { lines: true })
      const timestamp = stdout.findLast((line) => line.startsWith(FFMPEG_OUTPUT_TIME_PREFIX))
      const durationMs = Number(timestamp?.slice(FFMPEG_OUTPUT_TIME_PREFIX.length)) / 1_000

      if (!Number.isFinite(durationMs) || durationMs <= 0) {
        throw new Error('Audio duration is undefined or invalid')
      }

      return durationMs
    } catch (err) {
      LogHelper.error(`${this.name} - Failed to get audio duration: ${err}`)

      throw 0
    }
  }
}
