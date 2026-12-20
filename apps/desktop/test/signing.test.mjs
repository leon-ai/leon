import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { gunzipSync } from 'node:zlib'

import YAML from 'yaml'

import { checkReleaseSigning } from '../scripts/check-signing.mjs'
import { refreshWindowsUpdate } from '../scripts/windows-signing.mjs'

test('release packaging refuses diagnostics and cannot fall back to an unsigned build', async () => {
  const script = fileURLToPath(new URL('../scripts/build.mjs', import.meta.url))
  const execute = promisify(execFile)
  const options = { env: { ...process.env, CSC_LINK: '' } }

  await assert.rejects(execute(process.execPath, [script, '--release', '--diagnostics'], options), /non-diagnostic/)
  if (process.platform === 'darwin' && process.arch === 'arm64') {
    await assert.rejects(execute(process.execPath, [script, '--release'], options), /Missing release signing settings: CSC_LINK/)
  }
})

test('release signing rejects missing settings and unsupported architectures before packaging', async () => {
  await assert.rejects(checkReleaseSigning({ platform: 'darwin', arch: 'arm64', env: {} }), /Missing release signing settings/)
  await assert.rejects(checkReleaseSigning({ platform: 'win32', arch: 'x64', env: {} }), /SIGNPATH_PUBLISHER/)
  await assert.rejects(checkReleaseSigning({ platform: 'win32', arch: 'arm64', env: {} }), /x64 only/)
  await checkReleaseSigning({ platform: 'win32', arch: 'x64', env: { SIGNPATH_PUBLISHER: 'CN=Test publisher' } })
  await assert.rejects(checkReleaseSigning({ platform: 'darwin', arch: 'x64', env: {} }), /Apple Silicon only/)
  await checkReleaseSigning({ platform: 'linux', arch: 'x64', env: {} })
  await checkReleaseSigning({ platform: 'linux', arch: 'arm64', env: {} })
  await assert.rejects(checkReleaseSigning({ platform: 'linux', arch: 'ia32', env: {} }), /Unsupported Linux/)
})

test('Windows update hashes and differential downloads cover the entire signed installer', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'leon-windows-update-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const name = 'installer.exe'
  const installer = path.join(directory, name)
  const signed = path.join(directory, 'signed', name)
  const feed = path.join(directory, 'latest.yml')
  const bytes = Buffer.concat([Buffer.alloc(65_536), Buffer.from('timestamped signature')])
  const sha512 = createHash('sha512').update(bytes).digest('base64')

  await mkdir(path.dirname(signed))
  await writeFile(installer, bytes.subarray(0, 65_536))
  await writeFile(signed, bytes)
  await writeFile(feed, YAML.stringify({
    path: name, sha512: 'unsigned', files: [{ url: name, size: 65_536, sha512: 'unsigned' }]
  }))
  await refreshWindowsUpdate(feed, signed)
  const metadata = YAML.parse(await readFile(feed, 'utf8'))
  const blockmap = JSON.parse(gunzipSync(await readFile(`${installer}.blockmap`)).toString())

  assert.deepEqual(await readFile(installer), bytes)
  assert.equal(metadata.sha512, sha512)
  assert.deepEqual(metadata.files, [{ url: name, size: bytes.length, sha512 }])
  assert.equal(blockmap.files[0].sizes.reduce((total, size) => total + size, 0), bytes.length)
  await assert.rejects(refreshWindowsUpdate(feed, path.join(directory, 'other.exe')), assert.AssertionError)
})

test('Apple release signing requires a readable P-256 private key without exposing invalid key contents', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'leon-signing-'))
  const filename = path.join(directory, 'AuthKey.p8')
  const env = {
    CSC_LINK: 'certificate-provided-to-builder',
    CSC_KEY_PASSWORD: 'certificate-password',
    APPLE_API_KEY: filename,
    APPLE_API_KEY_ID: 'key-id',
    APPLE_API_ISSUER: 'issuer-id',
    APPLE_TEAM_ID: 'team-id'
  }
  const check = () => checkReleaseSigning({ platform: 'darwin', arch: 'arm64', env })

  try {
    await assert.rejects(check(), /readable, unencrypted Apple .p8/)
    const invalid = 'private-key-material-must-not-appear-in-errors'
    await writeFile(filename, invalid)
    await assert.rejects(check(), (error) => {
      assert(!error.message.includes(invalid))
      assert.match(error.message, /readable, unencrypted Apple .p8/)
      return true
    })

    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    await writeFile(filename, privateKey.export({ type: 'pkcs8', format: 'pem' }))
    await check()

    const other = generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).privateKey
    await writeFile(filename, other.export({ type: 'pkcs8', format: 'pem' }))
    await assert.rejects(check(), /P-256 private key/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('only the exact approved Windows pre-alpha can ship without a publisher', async () => {
  const version = '2.0.0-alpha.0.7'
  const check = (candidate, tag, overrides = {}) => checkReleaseSigning({
    platform: 'win32', arch: 'x64', version: candidate, env: { LEON_UNSIGNED_WINDOWS_TAG: tag, ...overrides }
  })

  await check(version, `v${version}`)
  await assert.rejects(check(version, 'v2.0.0-alpha.0.6'), /exact pre-alpha/)
  await assert.rejects(check(version, `v${version}`, { SIGNPATH_TEST_CERTIFICATE: 'yes' }), /signing policy/)
  for (const other of ['2.0.0-alpha.1', '2.0.0-beta.0', '2.0.0', '2.0.0-alpha.0.7+dev']) {
    await assert.rejects(check(other, `v${other}`), /exact pre-alpha/)
  }
})
