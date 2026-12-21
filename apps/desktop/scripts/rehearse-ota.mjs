import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'

import { build } from 'electron-builder'
import semver from 'semver'
import YAML from 'yaml'

import { installedElectron } from './desktop-binary.mjs'
import { distributionConfig } from './distribution-config.mjs'
import { desktopMetadataName } from './publish-release.mjs'

const execute = promisify(execFile)
const root = fileURLToPath(new URL('../', import.meta.url))
const { values: { deb } } = parseArgs({ options: { deb: { type: 'boolean' } } })
const windows = process.platform === 'win32'
const mac = process.platform === 'darwin'
assert(!deb || process.platform === 'linux', 'Debian packages require Linux')
assert(!mac || process.env.CSC_LINK, 'Use the signed test-macos workflow for native macOS updates')
const work = await mkdtemp(path.join(tmpdir(), 'leon-ota-'))
const staging = path.join(work, 'staging')
const home = path.join(work, 'profile')
const extension = mac ? '.zip' : windows ? '.exe' : deb ? '.deb' : '.AppImage'
const timeout = 180_000

async function rehearse() {
  const electron = await installedElectron()
  const { createUpdateFeed } = await import('./verify-install.mjs')
  const { createFixture } = await import('../test/fixture.mjs')
  const { default: contract } = await import('../.generated/runtime/bootstrap-contract.mjs')
  const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
  const staged = path.join(staging, 'package.json')
  const app = JSON.parse(await readFile(staged, 'utf8'))
  const from = app.version
  const to = semver.inc(from, semver.prerelease(from) ? 'prerelease' : 'patch')
  const suffix = randomUUID().slice(0, 8)
  const name = 'leon-ota-' + suffix
  const identity = { name, appId: manifest.appId + '.ota' + suffix, productName: name }
  const feed = await createUpdateFeed()
  const fixture = await createFixture({ onSessions: () => {
    writeFileSync(path.join(home, 'sessions'), 'ready')
  } })
  const destination = path.join(work, 'installed')
  // AppRun uses this namespace probe to select its launch mode. Installed
  // Debian packages provide their own sandbox configuration.
  const canUseSandbox = process.platform !== 'linux' || deb ||
    await execute('unshare', ['-Ur', 'true']).then(() => true, () => false)
  let installed = false
  let child

  try {
    await mkdir(home)
    await copyFile(new URL('../test/ota-entry.mjs', import.meta.url), path.join(staging, 'src/ota-entry.mjs'))
    await writeFile(path.join(staging, 'src/ota.json'), JSON.stringify({ from, to, home, origin: fixture.origin, canUseSandbox }))
    // Only the temporary copy trusts the throwaway feed key. The release
    // builder has no switch to override the public key or inject a feed.
    const runtime = path.join(staging, 'runtime')
    const bootstrap = path.join(runtime, 'bootstrap-runtime.mjs')
    await rename(bootstrap, path.join(runtime, 'original.mjs'))
    await writeFile(bootstrap, `export * from './original.mjs'
import { verifyDesktopFeed as verify } from './original.mjs'
export const verifyDesktopFeed = (repository, info, platform) =>
  verify(repository, info, platform, ${JSON.stringify(feed.publicKey)})\n`)

    async function pack(version) {
      const output = path.join(work, version)
      await writeFile(staged, JSON.stringify({ ...app, ...identity, dataDirectoryName: name, version,
        main: 'src/ota-entry.mjs', diagnostics: false, release: true, desktopUpdates: true }))
      const config = distributionConfig({ root, staging, output, manifest: { ...manifest, ...identity },
        contract, release: true })
      config.compression = 'store'
      config.publish.url = feed.url
      // The local feed supports a single byte range per request.
      config.publish.useMultipleRangeRequest = false
      config.electronDist = mac ? path.resolve(electron, '../../../..') : path.dirname(electron)
      config.linux.target = [deb ? 'deb' : 'AppImage']
      config.nsis.createDesktopShortcut = false
      config.nsis.createStartMenuShortcut = false
      config.win.signtoolOptions.publisherName = undefined
      config.mac.target = ['zip']
      config.mac.icon = path.join(root, 'packaging/icons/icon.icns')
      config.mac.notarize = false
      await build({ projectDir: root, config, publish: 'never' })
      const file = desktopMetadataName(process.platform + '-' + process.arch)
      const metadata = YAML.parse(await readFile(path.join(output, file), 'utf8'))
      assert.equal(metadata.version, version)
      return { output, metadata }
    }

    const initial = await pack(from)
    const next = await pack(to)
    const installer = path.join(initial.output, initial.metadata.files.find((file) => file.url.endsWith(extension)).url)
    feed.publish(next.output, next.metadata, windows ? installer : undefined)
    let binary = installer
    if (mac) {
      await execute('ditto', ['-x', '-k', installer, work])
      binary = path.join(work, name + '.app', 'Contents/MacOS', name)
    } else if (windows) {
      await execute(installer, ['/S', '/D=' + destination], { timeout })
      installed = true
      binary = path.join(destination, name + '.exe')
    } else if (deb) {
      await execute('sudo', ['dpkg', '-i', installer], { timeout })
      installed = true
      binary = path.join('/opt', name, name)
    }

    console.log(`Checking automatic download and native restart from ${from} to ${to}`)
    const env = { ...process.env, XDG_CACHE_HOME: home }
    if (mac) {
      env.HOME = home
      env.CFFIXED_USER_HOME = home
    }
    delete env.CSC_LINK
    delete env.CSC_KEY_PASSWORD
    child = spawn(binary, [], { stdio: 'inherit', env })
    const closed = once(child, 'exit').then(([code, signal]) => ({ code, signal }), (error) => ({ error }))
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      await delay(500)
      const failure = await readFile(path.join(home, 'failure.txt'), 'utf8').catch(() => null)
      assert(!failure, failure)
      if (child.exitCode !== null || child.signalCode || !child.pid) {
        const exit = await closed
        assert.equal(exit.code, 0, String(exit.error ?? exit.signal ?? exit.code))
      }
      const result = await readFile(path.join(home, 'result.json'), 'utf8').catch(() => null)
      if (result && child.exitCode === 0) {
        const { version, pid } = JSON.parse(result)
        assert.equal(version, to)
        assert(Number.isSafeInteger(pid) && pid > 0)
        while (Date.now() < deadline) {
          try {
            process.kill(pid, 0)
          } catch (error) {
            if (error.code === 'ESRCH') {
              break
            }
            throw error
          }
          await delay(200)
        }
        assert(Date.now() < deadline, 'The upgraded app did not exit')
        if (windows || extension === '.AppImage') {
          // A successful restart alone also passes when the updater falls back to a full download.
          const { size } = next.metadata.files.find((file) => file.url.endsWith(extension))
          assert(feed.payloadBytes > 0 && feed.payloadBytes < size,
            `Expected a differential update, transferred ${feed.payloadBytes} of ${size} bytes`)
          console.log(`Verified differential download: ${feed.payloadBytes} of ${size} bytes`)
        }
        console.log(`Verified native ${extension} upgrade, profile and installed release notes`)
        return
      }
    }
    throw new Error('Desktop did not restart on the new version')
  } finally {
    if (child && child.exitCode === null && !child.signalCode) {
      child.kill()
    }
    await feed.close()
    await fixture.close()
    if (installed && deb) {
      await execute('sudo', ['dpkg', '--purge', name], { timeout })
    } else if (installed && windows) {
      await execute(path.join(destination, 'Uninstall ' + name + '.exe'), ['/S'], { timeout })
    }
  }
}

try {
  // Stage the same host and web app without writing to a release output directory.
  await execute(process.execPath, [path.join(root, 'scripts/build.mjs'), '--diagnostics',
    '--webDist', path.resolve(root, '../web/dist'), '--previewDir', staging], { timeout })
  await rehearse()
} finally {
  await rm(work, { recursive: true, force: true, maxRetries: 10 })
}
