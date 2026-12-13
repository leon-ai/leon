import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { copyFile, lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { build as packageElectron } from 'electron-builder'
import YAML from 'yaml'

import { checkReleaseSigning } from './check-signing.mjs'
import { distributionConfig } from './distribution-config.mjs'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const WORK = path.join(ROOT, '.artifacts/signpath')
const UNSIGNED = path.join(WORK, 'unsigned')
const SIGNED = path.join(WORK, 'signed')
const UNINSTALLER = 'uninstaller.exe'
const UNINSTALLER_SUFFIX = '__uninstaller.exe'
const execute = promisify(execFile)
const require = createRequire(import.meta.url)
const desktop = require('../package.json')
const { version } = require('../../../package.json')
const APPLICATION = `${desktop.name}.exe`

/**
 * Only submit Leon's own executables. NSIS removes the uninstaller as soon as
 * it has embedded it, so collect it at Electron Builder's signing hook.
 */
export async function prepareWindowsSigning(config, directory) {
  await rm(WORK, { recursive: true, force: true })
  await mkdir(UNSIGNED, { recursive: true })
  await copyFile(path.join(config.directories.app, 'package.json'), path.join(WORK, 'package.json'))

  config.win.signtoolOptions.sign = async ({ path: file }) => {
    if (path.resolve(file) === path.resolve(directory, APPLICATION)) {
      await copyFile(file, path.join(UNSIGNED, APPLICATION))
    } else if (file.endsWith(UNINSTALLER_SUFFIX)) {
      await copyFile(file, path.join(UNSIGNED, UNINSTALLER))
    }
  }
}

/**
 * Require the same publisher that Electron's updater will check on owners' PCs.
 */
async function verifyWindowsSignature(filename) {
  assert((await lstat(filename)).isFile())
  // Match the runner's pwsh module paths when loading Microsoft.PowerShell.Security.
  await execute('pwsh.exe', [
    '-NoProfile', '-NonInteractive', '-File', path.join(ROOT, 'packaging/verify-signature.ps1'),
    '-Path', filename, '-ProductName', desktop.productName, '-Version', version
  ])
}

/**
 * Reuse the first pass verbatim. The signed executable contains an integrity
 * hash of app.asar, so rebuilding the app could invalidate the signature binding.
 */
async function packageSignedApp() {
  assert.equal(process.platform, 'win32')
  await checkReleaseSigning()
  const build = JSON.parse(await readFile(path.join(ROOT, '.artifacts/build.json'), 'utf8'))
  const { default: contract } = await import('../.generated/runtime/bootstrap-contract.mjs')
  const output = path.dirname(build.output)
  const config = distributionConfig({ root: ROOT, staging: WORK, output, manifest: desktop,
    contract, diagnostics: false, release: true, channel: build.channel })

  assert(build.release && !build.diagnostics && build.version === version)
  assert.deepEqual((await readdir(SIGNED)).sort(), [APPLICATION, UNINSTALLER].sort())
  await verifyWindowsSignature(path.join(SIGNED, APPLICATION))
  await verifyWindowsSignature(path.join(SIGNED, UNINSTALLER))
  await copyFile(path.join(SIGNED, APPLICATION), path.join(build.output, APPLICATION))

  let embedded = false
  config.win.signtoolOptions.sign = async ({ path: file }) => {
    if (file.endsWith(UNINSTALLER_SUFFIX)) {
      await copyFile(path.join(SIGNED, UNINSTALLER), file)
      embedded = true
    }
  }
  await packageElectron({ projectDir: ROOT, config, prepackaged: build.output, publish: 'never' })
  assert(embedded, 'NSIS did not use the signed uninstaller')
}

/**
 * Accept only the signed copy of the exact installer requested by this build.
 */
export async function acceptWindowsInstaller(metadataPath) {
  const folder = path.join(WORK, 'installer')
  const entries = await readdir(folder)
  const [name] = entries
  assert(entries.length === 1 && name.endsWith('.exe'), 'Expected one signed Windows installer')
  const source = path.join(folder, name)

  await verifyWindowsSignature(source)
  await refreshWindowsUpdate(metadataPath, source)
}

/**
 * SignPath changes the installer bytes after NSIS finishes. Regenerate both
 * update hashes and the differential download map from the final executable.
 */
export async function refreshWindowsUpdate(metadataPath, signedInstaller) {
  const metadata = YAML.parse(await readFile(metadataPath, 'utf8'))
  const name = path.basename(signedInstaller)
  const installer = path.join(path.dirname(metadataPath), name)
  assert.equal(metadata.path, name)
  assert.deepEqual(metadata.files.map(({ url }) => url), [name])

  await copyFile(signedInstaller, installer)
  const builder = createRequire(require.resolve('electron-builder'))
  const { buildBlockMap } = builder('app-builder-lib/out/targets/blockmap/blockmap')
  const info = await buildBlockMap(installer, 'gzip', `${installer}.blockmap`)
  Object.assign(metadata.files[0], info)
  metadata.sha512 = info.sha512
  await writeFile(metadataPath, YAML.stringify(metadata))
}

if (import.meta.main) {
  await packageSignedApp()
}
