import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { lstat, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { desktopMetadataName } from './publish-release.mjs'
import { appImageArtifactName } from './appimage-artifact.mjs'
import { allowsUnsignedWindows } from '../../../scripts/distribution/release-version.js'
import { verifyInstallation } from './verify-install.mjs'
import { fileDigest } from './file-digest.mjs'
import { YAML } from '../.generated/runtime/bootstrap-runtime.mjs'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const execute = promisify(execFile)
const BUILD = JSON.parse(await readFile(path.join(ROOT, '.artifacts/build.json'), 'utf8'))
const manifest = JSON.parse(await readFile(new URL('../../../package.json', import.meta.url), 'utf8'))
assert(BUILD.release && !BUILD.diagnostics, 'Only distribution builds can be verified for publication')
assert.equal(BUILD.version, manifest.version)
assert.equal(BUILD.platform, process.platform)
assert.equal(BUILD.arch, process.arch)
const output = path.dirname(BUILD.output)
const platform = `${process.platform}-${process.arch}`
const metadataName = desktopMetadataName(platform)
const imageName = appImageArtifactName(platform)
const metadataPath = path.join(output, metadataName)
const unsignedWindows = process.platform === 'win32' &&
  allowsUnsignedWindows(BUILD.version, process.env.LEON_UNSIGNED_WINDOWS_TAG)
if (process.platform === 'win32' && !unsignedWindows) {
  const { acceptWindowsInstaller } = await import('./windows-signing.mjs')
  await acceptWindowsInstaller(metadataPath)
}
const metadata = YAML.parse(await readFile(metadataPath, 'utf8'))
assert.equal(metadata.version, manifest.version)
const files = []
for (const name of await readdir(output)) {
  const payload = name.endsWith('.AppImage') ? name === imageName : name.startsWith(`leon-desktop-${manifest.version}-`)
  if (name !== metadataName && !payload) {
    continue
  }
  const filename = path.join(output, name)
  const info = await lstat(filename)
  assert(info.isFile() && info.size > 0, `Invalid release file: ${name}`)
  files.push({ name, bytes: info.size, sha256: await fileDigest(filename, 'sha256') })
}
for (const file of metadata.files) {
  assert.equal(path.basename(file.url), file.url, 'Update asset names must be relative leaf filenames')
  assert(files.some(({ name }) => name === file.url), 'The update payload is missing from the release')
  const filename = path.join(output, file.url)
  assert.equal(await fileDigest(filename, 'sha512', 'base64'), file.sha512)
  if (file.size !== undefined) {
    assert.equal((await stat(filename)).size, file.size)
  }
}

/**
 * Check the publisher, stapled ticket and Gatekeeper policy on the delivered files.
 */
async function verifyMacSignature(filename) {
  const diskImage = filename.endsWith('.dmg')
  const assessment = diskImage ? ['open', '--context', 'context:primary-signature'] : ['execute']
  const identity = await execute('codesign', ['--display', '--verbose=4', filename])
  const lines = identity.stderr.split('\n')

  assert(lines.includes(`TeamIdentifier=${process.env.APPLE_TEAM_ID}`), 'Unexpected macOS signing team')
  assert(lines.some((line) => line.startsWith('Authority=Developer ID Application:')), 'Expected Developer ID Application')
  if (!diskImage) {
    assert(lines.some((line) => line.startsWith('Runtime Version=')), 'The hardened runtime is required')
  }
  await execute('codesign', ['--verify', '--deep', '--strict', filename])
  await execute('xcrun', ['stapler', 'validate', filename])
  await execute('spctl', ['--assess', '--type', ...assessment, filename])
}

if (process.platform === 'darwin') {
  assert.equal(BUILD.arch, 'arm64', 'macOS releases support Apple Silicon only')
  assert(process.env.APPLE_TEAM_ID, 'APPLE_TEAM_ID is required to verify the macOS publisher')
  const zip = metadata.files.find(({ url }) => url.endsWith('.zip'))?.url
  assert(zip, 'The macOS update ZIP is missing')
  const dmg = `${path.basename(zip, '.zip')}.dmg`
  assert.deepEqual(files.map(({ name }) => name).sort(), [metadataName, zip, `${zip}.blockmap`, dmg].sort())
  const image = path.join(output, dmg)
  await execute('hdiutil', ['verify', image])
  await verifyMacSignature(image)

  // A ZIP cannot be stapled. Verify the app owners will actually unpack.
  const unpacked = await mkdtemp(path.join(tmpdir(), 'leon-update-'))
  try {
    await execute('ditto', ['-x', '-k', path.join(output, zip), unpacked])
    await verifyMacSignature(path.join(unpacked, `${BUILD.bundleName}.app`))
  } finally {
    await rm(unpacked, { recursive: true, force: true })
  }
} else if (process.platform === 'win32') {
  const installer = metadata.path
  if (unsignedWindows) {
    assert(!process.env.SIGNPATH_TEST_CERTIFICATE && !process.env.SIGNPATH_PUBLISHER)
    const config = YAML.parse(await readFile(path.join(BUILD.output, 'resources/app-update.yml'), 'utf8'))
    assert(config.publisherName == null, 'Unsigned Windows updates must not be pinned to a test publisher')
    // Refuse accidentally test-signed payloads even in the unsigned job.
    for (const file of [path.join(output, installer), path.join(BUILD.output, BUILD.executableName + '.exe')]) {
      await execute('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command',
        'if ((Get-AuthenticodeSignature -LiteralPath $env:LEON_EXE).Status -ne \'NotSigned\') { exit 1 }'],
      { env: { ...process.env, LEON_EXE: file } })
    }
  }
  assert.deepEqual(files.map(({ name }) => name).sort(), [metadataName, installer, `${installer}.blockmap`].sort())
} else if (process.platform === 'linux') {
  const image = metadata.files.find(({ url }) => url.endsWith('.AppImage'))
  const deb = metadata.files.find(({ url }) => url.endsWith('.deb'))

  assert(image, 'The Linux AppImage is missing')
  assert(deb, 'The Debian package is missing')
  assert.equal(image.url, imageName)
  assert(image.blockMapSize > 0, 'The AppImage needs an embedded blockmap')
  assert.deepEqual(files.map(({ name }) => name).sort(), [metadataName, image.url, deb.url].sort())

  // Check both formats on their native runner without mounting or installing them.
  await execute(path.join(output, image.url), ['--appimage-version'])
  const host = await execute('dpkg', ['--print-architecture'])
  const pkg = await execute('dpkg-deb', ['--field', path.join(output, deb.url), 'Architecture'])
  assert.equal(pkg.stdout.trim(), host.stdout.trim(), 'Unexpected Debian package architecture')
}

// Keep installer writes confined to disposable CI runners.
assert(process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted',
  'Native installation checks require a GitHub-hosted runner.')
await verifyInstallation(BUILD, metadata)

// Test signatures exercise the same checks but cannot authorize publication.
if (process.platform === 'win32' && process.env.SIGNPATH_TEST_CERTIFICATE) {
  console.log('Verified Windows test signatures and update metadata. No release receipt issued.')
  process.exit(0)
}

const receipt = { version: manifest.version, feedURL: BUILD.feedURL, platform,
  commit: process.env.GITHUB_SHA ?? null, runId: process.env.GITHUB_RUN_ID ?? null,
  installedAndRelaunched: true, signed: process.platform !== 'linux' && !unsignedWindows,
  notarized: process.platform === 'darwin', files }
await writeFile(path.join(output, 'desktop-verification.json'), JSON.stringify(receipt, null, 2) + '\n')
console.log(`Verified ${receipt.platform}: ${files.length} distribution files`)
