import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'

const execute = promisify(execFile)
export const WINDOWS_EXTRACTOR_PROGRESS = 'Windows extractor prototype reported'

/**
 * Runs the standalone extractor in the platform rehearsal and validates its progress stream.
 */
export async function runWindowsExtractor({ executable, archive, destination, bytes, entries, signal, onExtract }) {
  const process = execute(executable, [archive, destination, String(bytes), String(entries)], {
    maxBuffer: 32_768,
    signal,
    windowsHide: true
  })
  const output = createInterface({ input: process.child.stdout })
  let last = -1
  let events = 0
  let failure

  output.on('line', (line) => {
    try {
      const percent = Number(line)
      assert(line === String(percent) && Number.isInteger(percent) && percent > last && percent <= 99,
        'The extractor emitted invalid progress.')
      if (events === 0) {
        assert.equal(percent, 0, 'The first progress event must be zero.')
      }
      last = percent
      events += 1
      onExtract?.(percent)
    } catch (error) {
      failure ??= error
    }
  })
  try {
    await process
    if (failure) {
      throw failure
    }
    assert(events > 1, 'The extractor did not report advancing progress.')
    console.log(`${WINDOWS_EXTRACTOR_PROGRESS} ${events} progress events through ${last}%.`)
  } finally {
    output.close()
  }
}
