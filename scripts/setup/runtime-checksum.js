import fs from 'node:fs'

/**
 * Require a pinned digest for the exact release asset selected by setup.
 */
export function readRuntimeChecksum(versionsPath, asset) {
  const versions = JSON.parse(fs.readFileSync(versionsPath, 'utf8'))
  const sha256 = versions?.sha256?.[asset]
  if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(sha256)) {
    throw new Error(`Missing or invalid SHA-256 for managed runtime asset: ${asset}`)
  }

  return sha256
}
