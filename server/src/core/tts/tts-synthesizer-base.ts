import type { LongLanguageCode } from '@/types'
import type { SynthesizeResult } from '@/core/tts/types'

export abstract class TTSSynthesizerBase {
  protected abstract name: string
  protected abstract lang: LongLanguageCode

  protected abstract synthesize(
    speech: string
  ): Promise<SynthesizeResult | null>
}
