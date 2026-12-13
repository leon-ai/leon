import assert from 'node:assert/strict'
import { createPrivateKey } from 'node:crypto'
import { readFile } from 'node:fs/promises'

import { REQUIRED_RUNTIME_PLATFORMS } from '../../../bridges/runtime/contracts/distribution.js'

export const MAC_CREDENTIALS = [
  'CSC_LINK',
  'CSC_KEY_PASSWORD',
  'APPLE_API_KEY',
  'APPLE_API_KEY_ID',
  'APPLE_API_ISSUER',
  'APPLE_TEAM_ID'
]

/**
 * Rejects incomplete release credentials before compiling or packaging assets.
 * Native signature verification still establishes trust after packaging.
 */
export async function checkReleaseSigning({
  platform = process.platform,
  arch = process.arch,
  env = process.env
} = {}) {
  if (platform === 'linux') {
    assert(REQUIRED_RUNTIME_PLATFORMS.includes(`${platform}-${arch}`), 'Unsupported Linux release architecture')
    return
  }

  assert(['darwin', 'win32'].includes(platform), 'Unsupported desktop release platform')
  if (platform === 'win32') {
    // The SignPath API token belongs exclusively to the signing action.
    assert.equal(arch, 'x64', 'Windows releases support x64 only')
    assert(env.SIGNPATH_PUBLISHER?.trim(), 'SIGNPATH_PUBLISHER is required for Windows update verification')
    return
  }

  assert.equal(arch, 'arm64', 'macOS releases support Apple Silicon only')
  const missing = MAC_CREDENTIALS.filter((name) => !env[name]?.trim())
  assert.equal(missing.length, 0, `Missing release signing settings: ${missing.join(', ')}`)

  // APPLE_API_KEY is a file path. Passing the secret contents would fail only
  // after the app has already been packaged.
  let key
  try {
    key = createPrivateKey(await readFile(env.APPLE_API_KEY))
  } catch {
    throw new Error('APPLE_API_KEY must point to a readable, unencrypted Apple .p8 private key file')
  }

  assert.equal(key.asymmetricKeyType, 'ec', 'Apple notarization requires an EC private key')
  assert.equal(key.asymmetricKeyDetails.namedCurve, 'prime256v1', 'Apple notarization requires a P-256 private key')
}

if (import.meta.main) {
  try {
    await checkReleaseSigning()
    console.log('Release signing settings checked; native verification follows packaging.')
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
