import fs from 'node:fs/promises'

import type { LongLanguageCode } from '@/types'
import type { SynthesizeResult } from '@/core/tts/types'
import { HAS_ASR, LANG } from '@/constants'
import { PYTHON_TCP_CLIENT, SOCKET_SERVER, TTS } from '@/core'
import { TTSSynthesizerBase } from '@/core/tts/tts-synthesizer-base'
import { LogHelper } from '@/helpers/log-helper'

interface ChunkData {
  outputPath: string
  audioId: string
  durationMs?: number
}

export default class LocalSynthesizer extends TTSSynthesizerBase {
  protected readonly name = 'Local TTS Synthesizer'
  protected readonly lang = LANG as LongLanguageCode

  constructor(lang: LongLanguageCode) {
    super()

    LogHelper.title(this.name)
    LogHelper.success('New instance')

    try {
      this.lang = lang

      LogHelper.success('Synthesizer initialized')
    } catch (e) {
      LogHelper.error(`${this.name} - Failed to initialize: ${e}`)
    }
  }

  public async synthesize(speech: string): Promise<SynthesizeResult | null> {
    const eventName = 'tts-audio-streaming'
    const eventHasListeners = PYTHON_TCP_CLIENT.ee.listenerCount(eventName) > 0

    if (!eventHasListeners) {
      PYTHON_TCP_CLIENT.ee.on(eventName, async ({ outputPath, audioId, durationMs }: ChunkData) => {
        let duration = 0

        try {
          // Playback and active listening share the timing supplied by the synthesizer.
          if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs <= 0) {
            LogHelper.warning('Skipping TTS audio without a valid playback duration')
          } else {
            const chunk = await fs.readFile(outputPath)
            SOCKET_SERVER.socket?.emit('tts-stream', { chunk, audioId })
            duration = durationMs
          }
        } catch (e) {
          LogHelper.warning(`Failed to read synthesized audio: ${e}`)
        }

        try {
          await fs.unlink(outputPath)
        } catch (e) {
          LogHelper.warning(`Failed to delete tmp audio file: ${e}`)
        }

        TTS.em.emit('saved', duration)
        if (HAS_ASR) {
          PYTHON_TCP_CLIENT.emit('leon-speech-audio-ended', duration / 1_000)
          setTimeout(() => {
            SOCKET_SERVER.socket?.emit('tts-end-of-speech')
          }, duration)
        }
      })
    }

    // TODO: support mood to control speed and pitch
    PYTHON_TCP_CLIENT.emit('tts-synthesize', speech)

    return {
      audioFilePath: '',
      duration: 500
    }
  }
}
