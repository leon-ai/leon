import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { build } from 'electron-builder'

import { RUNTIME_RELEASE_ASSET, runtimeArchiveName, runtimePlatform } from '../../../scripts/distribution/runtime.js'
import { distributionConfig } from './distribution-config.mjs'
import { fileDigest } from './file-digest.mjs'

assert(process.platform === 'win32' && process.arch === 'x64', 'The setup preview requires Windows x64.')
const root = path.dirname(import.meta.dirname)
const directory = path.resolve(process.argv[2])
const metadata = JSON.parse(await readFile(path.join(directory, RUNTIME_RELEASE_ASSET), 'utf8'))
const [asset] = metadata.assets
const archive = path.join(directory, asset.name)
const output = path.join(root, 'dist/preview')
const staging = await mkdtemp(path.join(tmpdir(), 'leon-preview-'))

try {
  // Reuse the rehearsal staging path. The installed app runs the normal host
  // with a dedicated identity and a pinned server instead of a published feed.
  const app = path.join(staging, 'app')
  execFileSync(process.execPath, [path.join(root, 'scripts/build.mjs'), '--diagnostics',
    '--webDist', path.resolve(root, '../web/dist'), '--previewDir', app], { stdio: 'inherit' })
  const { default: contract } = await import('../.generated/runtime/bootstrap-contract.mjs')
  const file = path.join(app, 'package.json')
  const staged = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(metadata.version, staged.version)
  assert.equal(asset.platform, runtimePlatform())
  assert.equal(asset.name, runtimeArchiveName(staged.version, asset.platform))
  assert.equal(await fileDigest(archive, 'sha256'), asset.sha256)

  const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
  const identity = { name: 'leon-preview', appId: manifest.appId + '.preview', productName: 'Leon Preview' }
  await copyFile(path.join(root, 'test/preview-entry.mjs'), path.join(app, 'src/preview-entry.mjs'))
  await copyFile(new URL('../../../scripts/distribution/setup-ports.js', import.meta.url), path.join(app, 'src/setup-ports.js'))
  await writeFile(file, JSON.stringify({ ...staged, ...identity, dataDirectoryName: identity.productName,
    diagnostics: false, main: 'src/preview-entry.mjs', previewAsset: { ...asset, version: staged.version } }))

  const config = distributionConfig({ root, staging: app, output, manifest: { ...manifest, ...identity },
    contract, release: false })
  config.win.target = ['nsis']
  // This installer has no update feed. Avoid hashing the embedded server for a blockmap.
  config.nsis.differentialPackage = false
  config.artifactName = 'leon-preview-${version}-win-${arch}.exe'
  config.extraResources = [{ from: archive, to: asset.name }]
  await build({ projectDir: root, config, publish: 'never' })
} finally {
  await rm(staging, { recursive: true, force: true, maxRetries: 10 })
}
