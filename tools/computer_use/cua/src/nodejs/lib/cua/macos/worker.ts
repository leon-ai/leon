import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import type { ComputerUseDriver } from '../../types'
import { macDriverBundle } from './permissions'

const LAUNCHER = new URL('./worker.sh', import.meta.url)

/**
 * Start the SDK worker as the signed app so it shares Live's macOS grants.
 * The SDK only accepts an executable path and filters custom environment
 * variables, so a private sibling link selects the exact managed bundle.
 */
export function startMacWorker(
  binary: string,
  start: (launcher: string) => ComputerUseDriver
): ComputerUseDriver {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'leon-cua-'))
  const launcher = path.join(directory, 'worker')

  try {
    fs.copyFileSync(LAUNCHER, launcher)
    fs.chmodSync(launcher, 0o700)
    fs.symlinkSync(macDriverBundle(binary), `${launcher}.app`)

    // The synchronous SDK handshake opens both pipes before returning.
    return start(launcher)
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
}
