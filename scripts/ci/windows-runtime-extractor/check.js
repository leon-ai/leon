import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { randomBytes } from 'node:crypto'
import { gzipSync } from 'node:zlib'

import { create } from 'tar'
import { runWindowsExtractor } from './run.js'

const executable = process.env.LEON_WINDOWS_EXTRACTOR_PROTOTYPE
assert(executable, 'The rehearsal requires the prototype executable.')
const binary = await fs.readFile(executable)
console.log(JSON.stringify({ extractorBytes: binary.length, estimatedArchiveBytes: gzipSync(binary).length }))
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'leon-extractor-test-'))

try {
  const source = path.join(root, 'source')
  const directory = 'snow ☃'
  const contents = randomBytes(2 * 1_024 ** 2)
  await fs.mkdir(path.join(source, directory), { recursive: true })
  await fs.writeFile(path.join(source, directory, 'test.bin'), contents)
  const archive = path.join(root, 'fixture.tar.gz')
  await create({ cwd: source, file: archive, gzip: true, strict: true }, [directory])

  const destination = await fs.mkdtemp(path.join(root, 'unpacked-'))
  const progress = []
  const settings = { executable, archive, bytes: contents.length, entries: 2 }
  await runWindowsExtractor({ ...settings, destination, onExtract: (percent) => progress.push(percent) })
  assert.deepEqual(await fs.readFile(path.join(destination, directory, 'test.bin')), contents)
  assert.equal(progress[0], 0)
  assert.equal(progress.at(-1), 99)
  assert(progress.length > 2, 'The extractor must report intermediate progress.')

  for (const limit of [{ bytes: contents.length - 1 }, { entries: 1 }]) {
    const fresh = await fs.mkdtemp(path.join(root, 'limited-'))
    await assert.rejects(runWindowsExtractor({ ...settings, ...limit, destination: fresh }), /exceeds the extraction budget/)
  }
  await assert.rejects(runWindowsExtractor({ ...settings, destination }), /must be an empty directory/)
  console.log('Unicode filenames, byte and entry limits, progress and empty staging checks passed.')
} finally {
  await fs.rm(root, { recursive: true, force: true })
}
