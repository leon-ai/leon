import path from 'node:path'

import { TMP_PATH } from '@/constants'
import { LogHelper } from '@/helpers/log-helper'

export default class ASR {
  private static instance: ASR

  public audioPaths = {
    webm: path.join(TMP_PATH, 'speech.webm'),
    wav: path.join(TMP_PATH, 'speech.wav')
  }

  constructor() {
    if (!ASR.instance) {
      LogHelper.title('ASR')
      LogHelper.success('New instance')

      ASR.instance = this
    }
  }
}
