import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'

import { execa } from 'execa'
import psList from 'ps-list'

import { desktopBinary, installedElectron } from '../../apps/desktop/scripts/desktop-binary.mjs'
import { launchDesktop } from '../../apps/desktop/scripts/launch.mjs'
import { RUNTIME_BINARIES, resolveLeonHomePath, runtimeExecutable } from '../runtime/binaries.js'
import { buildRuntime } from './build-runtime.js'

const WORKER_TIMEOUT_MS = 30_000
const { values: { keep, personalization } } = parseArgs({
  options: { keep: { type: 'boolean' }, personalization: { type: 'boolean' } }
})
if (keep && personalization) {
  throw new Error('Personalization previews always remove temporary model credentials.')
}
const sourceProfile = process.env.LEON_PROFILE?.trim()
const desktop = path.resolve('apps/desktop')
const home = await mkdtemp(path.join(tmpdir(), 'leon-first-run-'))
const profile = 'first-run'
const output = path.join(home, 'build')
const webDist = path.join(output, 'web')
const previewDir = path.join(output, 'desktop-preview')
const controller = new AbortController()
const interrupt = () => controller.abort()
const run = (file, args, options = {}) => execa(file, args, {
  stdio: 'inherit', preferLocal: true, cancelSignal: controller.signal, ...options
})

// Reserve both ports at once. Never probe or adopt the owner's server on the default port.
async function setupPorts() {
  const servers = [createServer(), createServer()]
  try {
    return await Promise.all(servers.map(async (server) => {
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      return server.address().port
    }))
  } finally {
    for (const server of servers) {
      server.close()
    }
  }
}

async function buildWeb(mode) {
  await run('vite', ['build', '--mode', mode, '--config', 'apps/web/vite.config.ts', '--outDir', webDist, '--logLevel', 'warn'])
}

async function buildDesktop() {
  const args = ['apps/desktop/scripts/build.mjs', '--diagnostics', '--webDist', webDist]
  if (personalization) {
    args.push('--previewDir', previewDir)
  }
  await run(process.execPath, args)
}

async function packageSetup(serverDist) {
  // Import profile-aware modules only after isolating the build from the normal Leon home.
  const { default: buildServer } = await import('../build-server.js')
  await buildServer({ isolatedOutput: serverDist })
  controller.signal.throwIfAborted()
  await buildWeb('setup-preview')
  console.info('Packaging the local Leon server…')
  // Both builds read the same web bundle. Wait for both before cleaning up, even on failure.
  const [runtime, desktopBuild] = await Promise.allSettled([
    buildRuntime({ output, development: { serverDist, webDist } }),
    buildDesktop()
  ])
  if (runtime.status === 'rejected') {
    throw runtime.reason
  }
  if (desktopBuild.status === 'rejected') {
    throw desktopBuild.reason
  }
  return runtime.value
}

async function startSetup(asset) {
  const { getProfilePaths } = await import('../../server/src/core/profile-runtime/profile-paths.ts')
  const { version } = JSON.parse(await readFile('package.json', 'utf8'))

  for (const name of RUNTIME_BINARIES) {
    delete process.env['LEON_' + name.toUpperCase() + '_PATH']
  }
  const [initialPort, pythonPort] = await setupPorts()
  const { root, dotEnv } = getProfilePaths()
  if (path.resolve(root, '../..') !== path.resolve(home) || path.basename(root) !== profile) {
    throw new Error('Setup must use the temporary profile.')
  }
  await mkdir(root, { recursive: true })
  // Leave config.yml absent so packaged setup creates the onboarding marker itself.
  await writeFile(dotEnv, 'LEON_PORT=' + initialPort + '\nLEON_PY_TCP_SERVER_PORT=' + pythonPort + '\n', { mode: 0o600 })
  await openDesktop({ initialPort, asset: { ...asset, version, url: path.join(output, asset.name) } })
}

async function openDesktop(bootstrap, origin) {
  const config = path.join(output, 'desktop.json')
  await writeFile(config, JSON.stringify({ bootstrap, paint_when_hidden: true }))
  console.info('Opening Desktop. Quit the app to stop this test server.')
  const binary = personalization ? await installedElectron() : (await desktopBinary(desktop, true)).binary
  const status = await launchDesktop(binary, personalization ? [previewDir] : [], {
    cwd: desktop,
    signal: controller.signal,
    setupCommand: personalization ? 'pnpm dev:personalization' : 'pnpm dev:setup',
    env: {
      ...process.env,
      ...(origin && { LEON_DESKTOP_SERVER: origin }),
      LEON_DESKTOP_DIAGNOSTIC_CONFIG: config,
      LEON_DESKTOP_DIAGNOSTIC_DATA: path.join(home, 'electron'),
      LEON_DESKTOP_BACKGROUND: process.env.LEON_DESKTOP_BACKGROUND ?? '0'
    }
  })

  controller.signal.throwIfAborted()
  if (status !== 0) {
    throw new Error(`Desktop exited with status ${status}.`)
  }
}

// On Unix a context refresh can outlive its parent and recreate a removed profile.
// Windows already stops the whole process tree. Never signal processes by path.
async function waitForWorkers() {
  if (process.platform === 'win32') {
    return
  }
  const directory = path.sep + path.basename(home) + path.sep
  const deadline = Date.now() + WORKER_TIMEOUT_MS
  while ((await psList({ all: false })).some(({ cmd }) => cmd?.includes(directory))) {
    if (Date.now() >= deadline) {
      throw new Error('Workers are still using the test installation. Kept ' + home)
    }
    await delay(250)
  }
}

async function stopSetup() {
  const config = await readFile(path.join(home, 'desktop/service/core.json'), 'utf8').catch((error) => {
    if (error.code !== 'ENOENT') {
      throw error
    }
  })
  if (config) {
    const service = JSON.parse(config)
    if (service.environment.LEON_HOME !== home || service.environment.LEON_PROFILE !== profile) {
      throw new Error('Refusing to stop an unrelated server.')
    }
    const { stopCoreAndWait } = await import('../../apps/desktop/.generated/src/service.js')
    await stopCoreAndWait(service)
    await waitForWorkers()
  }
}

console.info('Temporary Leon home:', home)
process.on('SIGINT', interrupt)
process.on('SIGTERM', interrupt)
// Lock release dependencies with the checkout's tools before the new home has any binaries.
const buildHome = resolveLeonHomePath()
for (const name of RUNTIME_BINARIES) {
  process.env['LEON_' + name.toUpperCase() + '_PATH'] ||= path.join(buildHome, 'bin', name, runtimeExecutable(name))
}
process.env.LEON_HOME = home
process.env.LEON_PROFILE = profile
delete process.env.LEON_CODEBASE_PATH
delete process.env.LEON_DESKTOP_SERVER
delete process.env.LEON_RUNTIME_HOME
delete process.env.LEON_PORT
delete process.env.LEON_PY_TCP_SERVER_PORT

try {
  if (personalization) {
    process.env.LEON_NODE_ENV = 'testing'
    delete process.env.LEON_PROFILE_TOKEN
    delete process.env.LEON_OPEN_BROWSER
    const { previewPersonalization } = await import('./dev-personalization.js')
    await previewPersonalization({
      home, buildHome, sourceProfile, ports: await setupPorts(),
      launch: async (origin) => {
        await buildWeb('personalization-preview')
        await buildDesktop()
        await openDesktop(undefined, origin)
      }
    })
  } else {
    // The server build relocates relative imports assuming a sibling of server/src.
    const serverDist = await mkdtemp(path.resolve('server/.dev-setup-'))
    const asset = await packageSetup(serverDist).finally(() => rm(serverDist, { recursive: true, force: true }))

    controller.signal.throwIfAborted()
    await startSetup(asset)
  }
} catch (error) {
  if (!controller.signal.aborted) {
    throw error
  }
  console.info('Stopping the test installation…')
} finally {
  await stopSetup()
  await rm(keep ? output : home, { recursive: true, force: true, maxRetries: 3 })
  if (keep) {
    console.info('Kept the test installation at', home)
  }
}
