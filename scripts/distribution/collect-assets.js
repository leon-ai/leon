import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash, createPrivateKey, sign } from 'node:crypto'
import { createReadStream } from 'node:fs'

import { verifyRuntimeManifest, RELEASE_PUBLIC_KEY } from './signatures.js'
import { RUNTIME_RELEASE_ASSET, RUNTIME_SCHEMA_VERSION, REQUIRED_RUNTIME_PLATFORMS,
  DESKTOP_CORE_PROTOCOL_VERSION, runtimeArchiveName } from '../../bridges/runtime/contracts/distribution.js'

/**
 * Publishes a complete platform manifest only after every archive has passed
 * isolated startup, actual artifact OTA, profile and live inference checks.
 */
export async function collectRuntimeAssets(directory, verified, output, {
  signingKey = process.env.LEON_RUNTIME_SIGNING_KEY, publicKey = RELEASE_PUBLIC_KEY, release = undefined, desktopUpdates = undefined
} = {}) {
  const assets = []
  const files = []
  const packages = new Set()
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue
    }
    const folder = path.join(directory, entry.name)
    const metadata = JSON.parse(await fs.readFile(path.join(folder, RUNTIME_RELEASE_ASSET), 'utf8'))
    const startup = JSON.parse(await fs.readFile(path.join(folder, 'runtime-verification.json'), 'utf8'))
    const ota = JSON.parse(await fs.readFile(path.join(folder, 'runtime-ota-verification.json'), 'utf8'))
    assert.equal(metadata.schemaVersion, RUNTIME_SCHEMA_VERSION)
    assert.equal(metadata.version, verified.version)
    assert.equal(metadata.desktopProtocolVersion, DESKTOP_CORE_PROTOCOL_VERSION)
    assert.equal(metadata.assets.length, 1)
    const asset = metadata.assets[0]
    assert(REQUIRED_RUNTIME_PLATFORMS.includes(asset.platform), 'Unsupported runtime platform')
    assert(!assets.some((candidate) => candidate.platform === asset.platform), 'Duplicate runtime platform')
    assert.equal(asset.name, runtimeArchiveName(verified.version, asset.platform))
    assert.equal(path.basename(asset.name), asset.name)
    for (const receipt of [startup, ota]) {
      assert.equal(receipt.version, verified.version)
      assert.equal(receipt.platform, asset.platform)
      assert.equal(receipt.commit, verified.commit)
      assert.equal(receipt.runId, verified.runId)
      assert.equal(receipt.sha256, asset.sha256)
    }
    assert.equal(startup.isolatedStartup, true)
    assert.equal(ota.artifactOTA, true)
    assert.equal(ota.profilePreserved, true)
    assert(ota.profilesVerified >= 2 && ota.sessionsVerified >= 2 && ota.workspacesVerified >= 2,
      'Existing conversations, workspaces and profile isolation must survive artifact OTA')
    assert.equal(ota.liveInference, true)
    assert(['upgrade', 'bootstrap'].includes(ota.mode), 'Missing artifact OTA verification')
    const file = path.join(folder, asset.name)
    assert.equal((await fs.stat(file)).size, asset.bytes)
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(file)) {
      hash.update(chunk)
    }
    assert.equal(hash.digest('hex'), asset.sha256)
    assets.push({ name: asset.name, platform: asset.platform, sha256: asset.sha256, bytes: asset.bytes })
    files.push(file)
    for (const pin of metadata.toolPackages ?? []) {
      packages.add(JSON.stringify(pin))
    }
  }
  assert(REQUIRED_RUNTIME_PLATFORMS.every((platform) => assets.some((asset) => asset.platform === platform)),
    'Every supported release platform must have a verified runtime archive')
  assert(signingKey, 'LEON_RUNTIME_SIGNING_KEY is required to sign the server release')
  const key = createPrivateKey(signingKey)
  assert(key.asymmetricKeyType === 'ed25519', 'Expected an Ed25519 release key')
  const payload = { schemaVersion: RUNTIME_SCHEMA_VERSION, version: verified.version, release, desktopUpdates,
    desktopProtocolVersion: DESKTOP_CORE_PROTOCOL_VERSION, assets: assets.sort((a, b) => a.platform.localeCompare(b.platform)) }
  const signature = sign(null, Buffer.from(JSON.stringify(payload)), key).toString('base64')
  const signed = { ...payload, signature }

  // A mismatched CI secret would make every installation fail after publication.
  verifyRuntimeManifest(signed, publicKey)
  const manifest = path.join(output, RUNTIME_RELEASE_ASSET)
  await fs.writeFile(manifest, JSON.stringify(signed, null, 2) + '\n')
  // Keep the public package index out of the OTA manifest and update feed.
  if (packages.size) {
    const index = path.join(output, 'leon-tool-packages.json')
    await fs.writeFile(index, '[' + [...packages].sort().join(',') + ']\n')
    files.push(index)
  }

  return [...files, manifest]
}
