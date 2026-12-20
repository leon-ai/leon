import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

import { appImageArtifactName } from '../../apps/desktop/scripts/appimage-artifact.mjs'
import { REQUIRED_RUNTIME_PLATFORMS, RUNTIME_RELEASE_ASSET, DESKTOP_CORE_PROTOCOL_VERSION,
  runtimeArchiveName } from '../../bridges/runtime/contracts/distribution.js'

interface Verification {
  version: string
  commit: string
  runId: string
}

/**
 * Provide an independently verified server payload for each supported platform.
 */
export async function createRuntimeReceipts(directory: string, verified: Verification): Promise<void> {
  for (const platform of REQUIRED_RUNTIME_PLATFORMS) {
    const folder = path.join(directory, platform)
    await fs.mkdir(folder, { recursive: true })
    const name = runtimeArchiveName(verified.version, platform)
    const content = Buffer.from(`verified payload for ${platform}`)
    const sha256 = createHash('sha256').update(content).digest('hex')
    const asset = { name, platform, sha256, bytes: content.length }
    const receipt = { ...verified, platform, sha256 }
    await fs.writeFile(path.join(folder, name), content)
    await fs.writeFile(path.join(folder, RUNTIME_RELEASE_ASSET), JSON.stringify({ schemaVersion: 1,
      version: verified.version, desktopProtocolVersion: DESKTOP_CORE_PROTOCOL_VERSION, assets: [asset] }))
    await fs.writeFile(path.join(folder, 'runtime-verification.json'), JSON.stringify({ ...receipt, isolatedStartup: true }))
    await fs.writeFile(path.join(folder, 'runtime-ota-verification.json'), JSON.stringify({ ...receipt,
      artifactOTA: true, profilePreserved: true, profilesVerified: 2, sessionsVerified: 2,
      workspacesVerified: 2, liveInference: true, mode: 'upgrade' }))
  }
}

/**
 * Reproduce the native build receipts including the updater's SHA-512 checksums.
 */
export async function createDesktopReceipts(directory: string, verified: Verification): Promise<void> {
  for (const [platform, metadata, ...extensions] of [
    ['darwin-arm64', 'latest-mac.yml', 'zip', 'dmg', 'zip.blockmap'],
    ['win32-x64', 'latest.yml', 'exe', 'exe.blockmap'],
    ['linux-x64', 'latest-linux.yml', 'AppImage', 'deb'],
    ['linux-arm64', 'latest-linux-arm64.yml', 'AppImage', 'deb']
  ]) {
    const folder = path.join(directory, platform)
    await fs.mkdir(folder, { recursive: true })
    const files = []
    const payloads = []
    for (const extension of extensions) {
      const name = extension === 'AppImage' ? appImageArtifactName(platform)! : `leon-desktop-${verified.version}-${platform}.${extension}`
      const content = Buffer.from(name)
      await fs.writeFile(path.join(folder, name), content)
      files.push({ name, bytes: content.length, sha256: createHash('sha256').update(content).digest('hex') })
      if (!extension.endsWith('.blockmap')) {
        payloads.push({ url: name, sha512: createHash('sha512').update(content).digest('base64') })
      }
    }
    const body = JSON.stringify({ version: verified.version, files: payloads, path: payloads[0].url })
    await fs.writeFile(path.join(folder, metadata), body)
    files.push({ name: metadata, bytes: body.length, sha256: createHash('sha256').update(body).digest('hex') })
    await fs.writeFile(path.join(folder, 'desktop-verification.json'), JSON.stringify({ ...verified, feedURL: 'https://github.com/fixture/leon/releases/download/updates-main/',
      platform, installedAndRelaunched: true, signed: !platform.startsWith('linux'), notarized: platform.startsWith('darwin'), files }))
  }
}
