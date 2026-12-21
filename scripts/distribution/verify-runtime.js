import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import http from 'node:http'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

import { parse, stringify } from 'yaml'

import { FileDownloader } from '../../server/dist/bridges/runtime/nodejs/file-downloader.js'
import { PROFILE_AUTH_BOOTSTRAP_ID } from '../../server/dist/core/http-server/profile-auth-contract.js'
import { listRuntimeSources } from './build-runtime.js'
import { RUNTIME_RELEASE_ASSET, installRuntimeArchive, activateRuntime, runtimeEnvironment } from './runtime.js'
import { createVerificationTimer } from './verification-timing.js'

const READY_TIMEOUT_MS = 120_000
const MAXIMUM_ARCHIVE_BYTES = 396_000_000
const execute = promisify(execFile)

/**
 * Boots the exact release archive in a private home without source dependencies,
 * and records the artifact identity before it can be published.
 */
export async function verifyRuntime(directory) {
  const metadata = JSON.parse(await fs.readFile(path.join(directory, RUNTIME_RELEASE_ASSET), 'utf8'))
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'leon-runtime-verification-'))
  const installation = path.join(home, 'runtimes/core')
  let child
  let diagnostics = ''
  const timer = createVerificationTimer('Server fresh install')
  let started
  try {
    const asset = metadata.assets[0]
    const { size } = await fs.stat(path.join(directory, asset.name))
    console.log(`${asset.name} is ${size} bytes`)
    assert(size <= MAXIMUM_ARCHIVE_BYTES,
      `The Leon server archive exceeds ${MAXIMUM_ARCHIVE_BYTES} bytes. Check bundled dependencies.`)
    const runtime = await installRuntimeArchive({
      installation,
      asset: { ...asset, version: metadata.version, url: path.join(directory, asset.name) },
      download: FileDownloader.downloadFile.bind(FileDownloader),
      onTiming: timer.log
    })
    // Check every tracked source before setup can generate or modify files.
    started = performance.now()
    const { files } = await listRuntimeSources(process.cwd())
    for (const file of files) {
      assert.deepEqual(await fs.readFile(path.join(runtime.root, file)), await fs.readFile(file),
        `The installed source differs from the release checkout: ${file}`)
    }
    timer.log('Compared packaged source files', performance.now() - started)

    const profile = 'runtime-verification'
    const profileRoot = path.join(home, 'profiles', profile)
    await fs.mkdir(profileRoot, { recursive: true })
    const sample = parse(await fs.readFile(path.join(runtime.root, 'config.sample.yml'), 'utf8'))
    const portProbe = http.createServer()
    await new Promise((resolve) => portProbe.listen(0, '127.0.0.1', resolve))
    const port = portProbe.address().port
    await new Promise((resolve) => portProbe.close(resolve))
    sample.server.port = port
    sample.telemetry_enabled = false
    sample.runtime.pulse_enabled = false
    await fs.writeFile(path.join(profileRoot, 'config.yml'), stringify(sample))
    const env = runtimeEnvironment(runtime, installation, { ...process.env, LEON_HOME: home, LEON_PROFILE: profile,
      LEON_SETUP_PROGRESS: 'json', UV_CACHE_DIR: path.join(home, 'cache/uv'),
      pnpm_config_store_dir: path.join(home, 'cache/pnpm') })
    // Exercise first-run dependency installation without the build worker's stores.
    started = performance.now()
    await new Promise((resolve, reject) => {
      const preparation = spawn(runtime.node, [runtime.setup], { cwd: runtime.root, env, windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'] })
      preparation.stdout.on('data', (chunk) => {
        diagnostics = (diagnostics + chunk).slice(-16_384)
      })
      preparation.stderr.on('data', (chunk) => {
        diagnostics = (diagnostics + chunk).slice(-16_384)
      })
      preparation.once('error', reject)
      preparation.once('close', (code) => code === 0 ? resolve() : reject(new Error(diagnostics)))
    })
    timer.log('Ran first-install setup', performance.now() - started)
    // Use Leon's own file tool to inspect the release without reaching the checkout.
    const serverSource = 'server/src/'
    const example = files.find((file) => file.startsWith(serverSource) && file.endsWith('.ts'))
    assert(example, 'The release has no server TypeScript to inspect')
    const sourcePath = path.join(runtime.root, example)
    const { stdout } = await execute(runtime.node, [
      '--import', '@oxc-node/core/register', 'bridges/nodejs/src/tool-runtime.ts',
      '--runtime', 'tool', '--toolkit', 'file_system', '--tool', 'file',
      '--function', 'read', '--args', JSON.stringify([sourcePath])
    ], {
      cwd: runtime.root,
      env: { ...env, OXC_TSCONFIG_PATH: path.join(runtime.root, 'bridges/nodejs/tsconfig.json') },
      timeout: READY_TIMEOUT_MS
    })
    const read = JSON.parse(stdout)
    assert(read.success, read.message)
    const { content } = read.output.result.data
    assert(content.length > 0 && (await fs.readFile(sourcePath, 'utf8')).startsWith(content),
      'The file tool could not read the installed source')

    // Simulate an OTA restart while the previous installation's context is still fresh.
    const context = path.join(profileRoot, 'context', 'HOME.md')
    await fs.mkdir(path.dirname(context), { recursive: true })
    await fs.writeFile(context, '> Previous server installation\n')
    await activateRuntime(installation, metadata.version)
    child = spawn(runtime.node, [path.join(runtime.root, 'scripts/run-runtime.js')], {
      cwd: runtime.root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
    })
    const closed = new Promise((resolve) => child.once('close', resolve))
    child.stdout.on('data', (chunk) => {
      diagnostics = (diagnostics + chunk).slice(-16_384)
    })
    child.stderr.on('data', (chunk) => {
      diagnostics = (diagnostics + chunk).slice(-16_384)
    })
    try {
      const origin = `http://127.0.0.1:${port}`
      let ready = false
      const deadline = Date.now() + READY_TIMEOUT_MS
      while (Date.now() < deadline && child.exitCode === null) {
        ready = await fetch(`${origin}/api/v1/profile-auth`, { signal: AbortSignal.timeout(1_000) })
          .then((response) => response.ok).catch(() => false)
        if (ready) {
          // HTTP readiness precedes loading the profile's context.
          const paths = await fs.readFile(context, 'utf8')
          if (paths.includes(path.resolve(runtime.root, serverSource))) {
            break
          }
          ready = false
        }
        await delay(100)
      }
      assert(ready, `Packaged server did not load its current source path: ${diagnostics}`)

      // A working API alone cannot tell us whether owners can open the packaged web app.
      const page = await fetch(origin, { redirect: 'error', signal: AbortSignal.timeout(READY_TIMEOUT_MS) })
      assert(page.ok && (await page.text()).includes(`id="${PROFILE_AUTH_BOOTSTRAP_ID}"`),
        'The packaged web app did not load at the server root')

      let installedBytes = 0
      let allocatedBytes = 0
      const measure = async (directory) => {
        for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
          const file = path.join(directory, entry.name)
          if (entry.isDirectory()) {
            await measure(file)
          } else if (entry.isFile()) {
            const info = await fs.stat(file)
            installedBytes += info.size
            allocatedBytes += (info.blocks ?? 0) * 512
          }
        }
      }
      started = performance.now()
      await measure(runtime.root)
      await measure(path.join(installation, 'binaries'))
      timer.log('Measured installed size', performance.now() - started)
      const result = { schemaVersion: 1, version: metadata.version, platform: asset.platform,
        sha256: asset.sha256, bytes: asset.bytes, runId: process.env.GITHUB_RUN_ID ?? null, commit: process.env.GITHUB_SHA ?? null,
        isolatedStartup: true, installedBytes, allocatedBytes }
      await fs.writeFile(path.join(directory, 'runtime-verification.json'), JSON.stringify(result, null, 2) + '\n')
      return result
    } finally {
      started = performance.now()
      child.kill('SIGTERM')
      await closed
      timer.log('Stopped server', performance.now() - started)
    }
  } finally {
    started = performance.now()
    await fs.rm(home, { recursive: true, force: true })
    timer.log('Removed test installation', performance.now() - started)
  }
}

if (process.argv[1] && await fs.realpath(process.argv[1]) === await fs.realpath(fileURLToPath(import.meta.url))) {
  console.log(JSON.stringify(await verifyRuntime(path.resolve(process.argv[2])), null, 2))
}
