import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { generateKeyPairSync, sign } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import fastifyStatic from '@fastify/static'
import Fastify from 'fastify'
import YAML from 'yaml'
import { createFixture } from '../test/fixture.mjs'
import { DESKTOP_CORE_PROTOCOL_VERSION, RUNTIME_SCHEMA_VERSION } from '../../../bridges/runtime/contracts/distribution.js'
import { desktopFeedDigest, runtimePlatform } from '../../../scripts/distribution/runtime.js'
import { installedElectron } from './desktop-binary.mjs'
import { desktopMetadataName, desktopUpdateFormats } from './publish-release.mjs'
import { fileDigest } from './file-digest.mjs'

const execute = promisify(execFile)
const TIMEOUT = 120_000

/** Serve only verified artifacts on loopback and exercise the bundled updater with an ephemeral key. */
export async function createUpdateFeed() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const platform = runtimePlatform()
  const channel = '/' + desktopMetadataName(platform)
  const files = new Map()
  const server = Fastify({ forceCloseConnections: true })
  let feed
  let payloadBytes = 0

  // Use the existing static file handler for byte ranges, without exposing the build directory.
  await server.register(fastifyStatic, { serve: false })
  server.get(channel, (_request, reply) => reply.send(feed))
  server.get('/:name', (request, reply) => {
    const { name } = request.params
    const directory = files.get(name)
    if (!directory) {
      return reply.code(404).send()
    }

    if (!name.endsWith('.blockmap')) {
      reply.raw.once('finish', () => {
        payloadBytes += Number(reply.getHeader('content-length'))
      })
    }
    return reply.sendFile(name, directory)
  })
  const url = await server.listen({ port: 0, host: '127.0.0.1' }) + '/'

  function publish(directory, metadata, previousInstaller) {
    // NSIS needs both versions' external blockmaps. AppImages embed theirs.
    if (previousInstaller) {
      files.set(path.basename(previousInstaller) + '.blockmap', path.dirname(previousInstaller))
    }
    for (const file of metadata.files) {
      assert.equal(path.basename(file.url), file.url)
      files.set(file.url, directory)
      if (file.url.endsWith('.exe')) {
        files.set(file.url + '.blockmap', directory)
      }
    }
    const info = structuredClone(metadata)
    for (const file of info.files) {
      file.url = new URL(file.url, url).href
    }
    if (info.path) {
      info.path = new URL(info.path, url).href
    }
    const payload = {
      version: metadata.version, schemaVersion: RUNTIME_SCHEMA_VERSION, desktopProtocolVersion: DESKTOP_CORE_PROTOCOL_VERSION,
      assets: [], desktopUpdates: { [platform]: desktopFeedDigest(info) },
      release: { title: 'Installer check', date: new Date().toISOString(), notes: 'Check the packaged update.' }
    }
    const signature = sign(null, Buffer.from(JSON.stringify(payload)), privateKey).toString('base64')
    feed = YAML.stringify({ ...info, leonManifest: JSON.stringify({ ...payload, signature }) })
  }

  return {
    url, publish, publicKey: publicKey.export({ format: 'pem', type: 'spki' }),
    get payloadBytes() {
      return payloadBytes
    },
    close: () => server.close()
  }
}

/** Check the updater download independently of the native install step. */
export async function downloadRelease(directory, metadata, extension, root, config) {
  const feed = await createUpdateFeed()
  try {
    feed.publish(directory, metadata)
    await writeFile(path.join(root, 'fixture.json'), JSON.stringify({
      url: feed.url, extension, publicKey: feed.publicKey
    }))
    await writeFile(path.join(root, 'dev-app-update.yml'), YAML.stringify({ ...config, updaterCacheDirName: 'installer-check' }))
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'leon-upgrade', version: '0.0.0', main: 'index.mjs' }))
    await writeFile(path.join(root, 'index.mjs'), 'import ' + JSON.stringify(new URL('../test/download-release.mjs', import.meta.url).href))
    await execute(await installedElectron(), [root], { timeout: TIMEOUT,
      env: { ...process.env, HOME: root, XDG_CACHE_HOME: root, LOCALAPPDATA: root, APPIMAGE: path.join(root, 'prior.AppImage') } })
    const downloaded = await readFile(path.join(root, 'downloaded.txt'), 'utf8')
    const expected = metadata.files.find((file) => file.url.endsWith(extension))
    assert.equal(await fileDigest(downloaded, 'sha512', 'base64'), expected.sha512)
    return downloaded
  } finally {
    await feed.close()
  }
}

/** Require a request from the loaded web app, beyond the host's initial compatibility probe. */
async function launch(binary, home, image) {
  const ready = Promise.withResolvers()
  const fixture = await createFixture({ onSessions: ready.resolve })
  const child = spawn(binary, [], { stdio: 'inherit', env: {
    ...process.env, HOME: home, CFFIXED_USER_HOME: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, APPDATA: home,
    LEON_HOME: home, LEON_DESKTOP_SERVER: fixture.origin, LEON_DESKTOP_EPHEMERAL: '1',
    ...(image && { APPIMAGE: image })
  } })
  const closed = once(child, 'close')
  const timeout = setTimeout(() => ready.reject(new Error('Installed Desktop did not load the session list.')), 60_000)
  try {
    await Promise.race([ready.promise, closed.then(([code]) => {
      throw new Error('Installed Desktop exited before startup: ' + code)
    })])
  } finally {
    clearTimeout(timeout)
    child.kill()
    const forceExit = setTimeout(() => child.kill('SIGKILL'), 5_000)
    try {
      await fixture.close()
      await closed
    } finally {
      clearTimeout(forceExit)
    }
  }
}

/** Install the candidate and reopen the same isolated profile from the actual updater download. */
export async function verifyInstallation(build, metadata) {
  const directory = path.dirname(build.output)
  for (const extension of desktopUpdateFormats(runtimePlatform())) {
    const portable = extension === '.AppImage'
    const candidate = metadata.files.find((file) => file.url.endsWith(extension))?.url
    assert(candidate, 'Missing desktop update for ' + extension)
    const root = await mkdtemp(path.join(tmpdir(), 'leon-install-'))
    const home = path.join(root, 'home')
    const app = path.join(root, 'installed')
    const bundle = build.bundleName + '.app'
    const install = async (file) => {
      // Extraction must prove the new package is complete without stale files.
      if (process.platform === 'linux') {
        await rm(app, { recursive: true, force: true })
      }
      await mkdir(app, { recursive: true })
      if (extension === '.zip') {
        const destination = path.join(app, bundle)
        await rm(destination, { recursive: true, force: true })
        if (file.endsWith('.dmg')) {
          const mount = path.join(root, 'mount')
          await execute('hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', mount, file])
          try {
            await execute('ditto', [path.join(mount, bundle), destination])
          } finally {
            await execute('hdiutil', ['detach', mount])
          }
        } else {
          await execute('ditto', ['-x', '-k', file, app])
        }
        return path.join(destination, 'Contents/MacOS', build.executableName)
      }
      if (extension === '.exe') {
        await execute(file, ['/S', '/D=' + app], { timeout: TIMEOUT })
        return path.join(app, build.executableName + '.exe')
      }
      if (extension === '.deb') {
        await execute('dpkg-deb', ['--extract', file, app])
        const [folder] = await readdir(path.join(app, 'opt'))
        return path.join(app, 'opt', folder, build.executableName)
      }
      await execute(file, ['--appimage-extract'], { cwd: app, maxBuffer: 16_777_216 })
      return path.join(app, 'squashfs-root', 'AppRun')
    }
    try {
      await mkdir(home)
      const installer = extension === '.zip' ? path.basename(candidate, extension) + '.dmg' : candidate
      const initial = path.join(directory, installer)
      const binary = await install(initial)
      const resources = extension === '.zip' ? '../Resources' : 'resources'
      const config = YAML.parse(await readFile(path.resolve(path.dirname(binary), resources, 'app-update.yml'), 'utf8'))
      assert.equal(config.url, build.feedURL)
      await launch(binary, home, portable ? initial : undefined)
      const downloaded = await downloadRelease(directory, metadata, extension, root, config)
      await launch(await install(downloaded), home, portable ? downloaded : undefined)
      console.log('Verified installer launch, update download and relaunch for ' + extension)
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5 })
    }
  }
}
