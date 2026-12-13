import assert from 'node:assert/strict'
import { createPublicKey, verify } from 'node:crypto'

// The desktop bundle and server build must trust the same key independently of GitHub.
export const RELEASE_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAfb6EwS54jiYM+tCnh7PnhzkxinCkLNO0viBViv4z5dc=
-----END PUBLIC KEY-----`

/**
 * Authenticate all platform hashes, versions and the Desktop protocol together.
 */
export function verifyRuntimeManifest({ signature, ...manifest }, publicKey = RELEASE_PUBLIC_KEY) {
  assert(publicKey, 'The Leon release verification key is missing.')
  const key = createPublicKey(publicKey)
  assert(key.asymmetricKeyType === 'ed25519', 'Expected an Ed25519 release key.')
  assert(typeof signature === 'string', 'The server release is unsigned.')
  const bytes = Buffer.from(signature, 'base64')

  assert(bytes.length === 64 && bytes.toString('base64') === signature &&
    verify(null, Buffer.from(JSON.stringify(manifest)), key, bytes), 'The server release signature is invalid.')
  return manifest
}
