import { parseFile } from 'music-metadata'

import type { LongLanguageCode } from '@/types'
import type { SynthesizeResult } from '@/core/tts/types'
import { LogHelper } from '@/helpers/log-helper'

export abstract class TTSSynthesizerBase {
  protected abstract name: string
  protected abstract lang: LongLanguageCode

  protected abstract synthesize(
    speech: string
  ): Promise<SynthesizeResult | null>

  protected async getAudioDuration(audioFilePath: string): Promise<number> {
    try {
      // Compressed audio without a duration header is measured over the full file
      const { format } = await parseFile(audioFilePath, {
        duration: true,
        skipCovers: true
      })
      const duration = Number(format.duration)

      if (!Number.isFinite(duration) || duration <= 0) {
        throw new Error('Audio duration is undefined or invalid')
      }

      return duration * 1_000
    } catch (err) {
      LogHelper.error(`${this.name} - Failed to get audio duration: ${err}`)

      throw 0
    }
  }
}
