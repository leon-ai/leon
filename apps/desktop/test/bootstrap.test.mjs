import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import semver from 'semver'
import { create } from 'tar'
import { runtimePaths } from '../../../scripts/distribution/runtime.js'

const CLEANUP_MAX_RETRIES = 3
const temporary = await mkdtemp(path.join(os.tmpdir(), 'leon-desktop-bootstrap-'))
process.env.LEON_HOME = path.join(temporary, 'home')
process.env.LEON_PROFILE = 'desktop-test'
await mkdir(process.env.LEON_HOME)
const { createBootstrap, coreReady } = await import('../.generated/src/bootstrap.js')
const { createProgressStore, SetupPhase } = await import('../.generated/src/progress.js')
const { controlCore, createCoreService, serviceDefinition, stopCoreAndWait } = await import('../.generated/src/service.js')
const { runCommand } = await import('../.generated/src/process.js')
const { activateRuntime, currentRuntime, FileDownloader, getProfilePaths, runtimePlatform, startSetupReporting } = await import('../.generated/runtime/bootstrap-runtime.mjs')
const { default: contract } = await import('../.generated/runtime/bootstrap-contract.mjs')
const { DESKTOP_CORE_PROTOCOL_VERSION } = await import('../../../bridges/runtime/contracts/distribution.js')
const { CORE_READY_EVENT } = await import('../../../bridges/runtime/contracts/update-status.js')
const root = fileURLToPath(new URL('../', import.meta.url))
after(async () => {
  // Windows can briefly report a non-empty profile directory as handles close.
  await rm(temporary, { recursive: true, force: true, maxRetries: CLEANUP_MAX_RETRIES })
})

async function until(probe, label) {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const value = await probe()
    if (value) {
      return value
    }
    await delay(25)
  }
  throw new Error(`Timed out: ${label}`)
}

async function httpServer(handler) {
  const server = createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { origin: `http://127.0.0.1:${server.address().port}`, async close() {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  } }
}

async function withManagedProfile(run) {
  const home = process.env.LEON_HOME
  const profile = process.env.LEON_PROFILE
  const config = getProfilePaths().config
  const previousCodebase = process.env.LEON_CODEBASE_PATH
  const gate = await httpServer((_request, response) => response.end())
  const port = Number(new URL(gate.origin).port)

  await gate.close()
  await mkdir(path.dirname(config), { recursive: true })
  await writeFile(config, `server:\n  port: ${port}\n`)
  delete process.env.LEON_CODEBASE_PATH

  try {
    await run({ home, profile, port, origin: gate.origin })
  } finally {
    const service = await readFile(path.join(home, 'desktop/service/core.json'), 'utf8').then(JSON.parse).catch(() => null)
    if (service) {
      await stopCoreAndWait(service)
    }
    await rm(path.join(home, 'desktop'), { recursive: true, force: true })
    await rm(config, { force: true })
    delete process.env.LEON_CODEBASE_PATH
    if (previousCodebase !== undefined) {
      process.env.LEON_CODEBASE_PATH = previousCodebase
    }
  }
}

async function writeFiles(directory, files) {
  for (const [name, content] of Object.entries(files)) {
    const filename = path.join(directory, name)

    await mkdir(path.dirname(filename), { recursive: true })
    await writeFile(filename, content)
  }
}

function coreEntry(port, version, start = '') {
  return `import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
${start}
createServer((_request, response) => response.end(JSON.stringify({ authenticated: false, profile_name: null,
  version: ${JSON.stringify(version)}, desktop_protocol_version: ${DESKTOP_CORE_PROTOCOL_VERSION} }))).listen(${port}, '127.0.0.1', () => {
  process.send?.({ kind: ${JSON.stringify(CORE_READY_EVENT)}, version: ${JSON.stringify(version)} })
})\n`
}

async function coreVersion(origin) {
  return fetch(new URL('/api/v1/profile-auth', origin)).then((response) => response.json()).then((value) => value.version).catch(() => null)
}

test('slow progress clients get only the newest pending snapshot on drain', async () => {
  const { streamState } = await import('../.generated/src/state-stream.js')
  const source = { events: new EventEmitter(), state: { progress: 1 } }
  const received = []
  const response = Object.assign(new EventEmitter(), {
    writeHead() {},
    write(chunk) {
      received.push(JSON.parse(chunk.slice('data: '.length)).progress)
      return false
    }
  })

  streamState(response, source)
  response.emit('drain')
  assert.deepEqual(received, [1])
  for (const progress of [2, 3, 4]) {
    source.state.progress = progress
    source.events.emit('change')
  }
  assert.deepEqual(received, [1, 2])
  response.emit('drain')
  response.emit('drain')
  assert.deepEqual(received, [1, 2, 4])
  response.emit('close')
  source.events.emit('change')
  assert.deepEqual(received, [1, 2, 4])
})

test('setup details stay bounded and redact inherited and profile secrets', async () => {
  const store = createProgressStore({ LEON_API_KEY: 'private-environment-value' })
  store.addSecrets({ PROVIDER_SECRET: 'private-profile-value' })
  store.step('setup', 'Install')
  for (let index = 0; index < 200; index += 1) {
    store.detail('setup', `${index} private-environment-value private-profile-value ${'a'.repeat(10_000)}`)
  }
  assert.equal(store.state.steps[0].details.length, 100)
  const serialized = JSON.stringify(store.state)
  assert.ok(serialized.length < 220_000)
  assert.ok(!serialized.includes('private-environment-value'))
  assert.ok(!serialized.includes('private-profile-value'))
  store.close()
})

test('cancelling setup terminates an owned command and releases output pipes', async () => {
  const controller = new AbortController()
  const running = runCommand(process.execPath, ['-e', 'console.log("ready"); setInterval(() => {}, 1000)'], {
    signal: controller.signal, onLine: () => controller.abort(new Error('cancelled-by-owner'))
  })
  await assert.rejects(running, /cancelled-by-owner/)
})

test('readiness accepts server authentication without hardware or session requests', async () => {
  const requests = []
  const server = await httpServer((request, response) => {
    requests.push(request.url)
    response.end(JSON.stringify({ success: true, status: 200, authenticated: false, profile_name: null,
      version: contract.sourceVersion, desktop_protocol_version: DESKTOP_CORE_PROTOCOL_VERSION }))
  })
  try {
    assert.equal(await coreReady(server.origin), true)
    assert.deepEqual(requests, ['/api/v1/profile-auth'])
  } finally {
    await server.close()
  }
})

test('resuming model setup stays compact until the first conversation begins', async () => {
  await withManagedProfile(async () => {
    const { onboarding } = getProfilePaths()
    try {
      for (const state of [{}, { step: 'name' }]) {
        await writeFile(onboarding, JSON.stringify(state))
        const controller = await createBootstrap({})
        try {
          assert.equal(controller.configuring, !state.step)
          assert.equal(controller.store.state.firstRun, undefined)
        } finally {
          await controller.close()
        }
      }
    } finally {
      await rm(onboarding, { force: true })
    }
  })
})

test('new installs report retries under one installation while diagnostics and CI stay silent', async (context) => {
  const events = []
  const previousCI = process.env.CI
  context.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    events.push(JSON.parse(body))
    return new Response(null, { status: 204 })
  })

  const version = contract.sourceVersion
  const platform = runtimePlatform()
  const name = `leon-server-${version}-${platform}.tar.gz`
  context.mock.method(FileDownloader, 'downloadFile', async (_url, archive) => {
    await writeFile(archive, 'bad')
  })
  let attempt = 0
  const dependencies = {
    probe: async () => false,
    asset: async () => {
      if (++attempt % 2) {
        throw new TypeError('private download error', { cause: { code: 'ENOTFOUND' } })
      }
      return { name, platform, version, bytes: 3, sha256: '0'.repeat(64), url: 'https://example.invalid/' + name }
    }
  }
  try {
    for (const { diagnostics, ci } of [
      { diagnostics: true, ci: false }, { diagnostics: false, ci: true }, { diagnostics: false, ci: false }
    ]) {
      process.env.CI = String(ci)
      const controller = await createBootstrap({ dependencies, diagnostics })
      try {
        assert.equal(events.length, 0)
        await controller.start()
        assert.equal(controller.store.state.logAvailable, true)
        assert.match(controller.store.state.error, /internet connection/)
        assert.match(await readFile(controller.log, 'utf8'), /private download error/)
        await controller.start()
        assert.equal(controller.store.state.phase, SetupPhase.Failed)
        assert.match(controller.store.state.error, /fresh copy/)
        assert.match(await readFile(controller.log, 'utf8'), /checksum/)
        if (!diagnostics && !ci) {
          await until(() => events.filter((event) => event.outcome === 'failed').length === 2, 'setup failures')
          assert.equal(events.filter((event) => event.step === 'setup' && event.outcome === 'started').length, 2)
          // Reports are sent independently, so their arrival order can differ from the attempts.
          assert.deepEqual(events.filter((event) => event.outcome === 'failed').map((event) => event.reason).sort(),
            ['archive_verification', 'connection'])
          assert.equal(new Set(events.map((event) => event.installation)).size, 1)
          const metadata = JSON.parse(await readFile(path.join(process.env.LEON_HOME, 'leon.json'), 'utf8'))
          assert.ok(!JSON.stringify(events).includes(metadata.instanceID))
          assert.ok(!JSON.stringify(events).includes('private'))
        } else {
          assert.equal(events.length, 0)
          await assert.rejects(readFile(path.join(process.env.LEON_HOME, '.telemetry-key.json')), { code: 'ENOENT' })
        }
      } finally {
        await controller.close()
      }
    }
  } finally {
    if (previousCI === undefined) {
      delete process.env.CI
    } else {
      process.env.CI = previousCI
    }
  }
})

test('setup recovery uses only the current subprocess failure even with reporting disabled', async () => {
  const installation = path.join(process.env.LEON_HOME, 'runtimes/core')
  const version = contract.sourceVersion
  const directory = path.join(installation, 'versions', version)
  const runtime = runtimePaths(directory)
  const controller = await createBootstrap({ diagnostics: true, dependencies: { probe: async () => false } })

  try {
    await writeFiles(directory, {
      'package.json': JSON.stringify({ version }),
      'leon-runtime.json': JSON.stringify({ schemaVersion: 1, version, platform: runtimePlatform(),
        desktopProtocolVersion: DESKTOP_CORE_PROTOCOL_VERSION, links: [] }),
      [path.relative(directory, runtime.entry)]: '',
      [path.relative(directory, runtime.pnpm)]: '',
      'apps/web/dist/index.html': ''
    })
    await mkdir(path.dirname(runtime.node), { recursive: true })
    await copyFile(process.execPath, runtime.node)

    for (const [reason, guidance] of [['registry', /package registry/], ['private path', /exited/]]) {
      await writeFile(runtime.setup, `
        console.log(JSON.stringify({ kind: 'leon:setup', phase: 'configuration', id: 'tools' }))
        console.log(JSON.stringify({ kind: 'leon:setup', phase: 'failed', reason: ${JSON.stringify(reason)} }))
        process.exitCode = 1
      `)
      await activateRuntime(installation, version)
      await controller.start()
      assert.equal(controller.store.state.phase, SetupPhase.Failed)
      assert.match(controller.store.state.error, guidance)
      assert.doesNotMatch(controller.store.state.error, /private path/)
    }
  } finally {
    await controller.close()
    await rm(installation, { recursive: true, force: true })
  }
})

test('a fresh installation cannot adopt another server on its assigned port', async () => {
  const server = await httpServer((_request, response) => {
    response.end(JSON.stringify({ authenticated: false, profile_name: null,
      version: contract.sourceVersion, desktop_protocol_version: DESKTOP_CORE_PROTOCOL_VERSION }))
  })
  const initialPort = Number(new URL(server.origin).port)
  const controller = await createBootstrap({ dependencies: { initialPort } })
  try {
    assert.ok(controller.store.state.firstRun)
    assert.equal(controller.store.state.phase, SetupPhase.Idle)
    await controller.start()
    assert.equal(controller.store.state.phase, SetupPhase.Failed)
    assert.match(controller.store.state.error, /using the test port/)
    assert.equal(controller.store.state.external, undefined)
  } finally {
    await controller.close()
    await server.close()
  }
})

test('a compatible running external server is connected without executing setup', async () => {
  const controller = await createBootstrap({ dependencies: {
    probe: async () => true,
    command: async () => {
      throw new Error('An existing server must not run setup')
    }
  } })
  try {
    await controller.start()
    assert.equal(controller.store.state.phase, SetupPhase.Complete)
    assert.equal(controller.store.state.external, true)
    assert.equal(controller.store.state.firstRun, undefined)
    assert.match(controller.store.state.server, /^http:\/\/127.0.0.1:/)
    await assert.rejects(controller.setStartup(true), /managed local instance/)
    await assert.rejects(controller.stop(), /only the server/)
    assert.throws(() => {
      controller.start({ restart: true })
    }, /only the server/)
  } finally {
    await controller.close()
  }
})

test('a responding incompatible server is rejected rather than treated as an offline server', async () => {
  const server = await httpServer((_request, response) => {
    response.end(JSON.stringify({ authenticated: false, profile_name: null,
      version: contract.sourceVersion, desktop_protocol_version: DESKTOP_CORE_PROTOCOL_VERSION + 1 }))
  })
  try {
    await assert.rejects(coreReady(server.origin), /compatible Leon server/)
    const controller = await createBootstrap({ origin: server.origin, dependencies: {
      command: async () => {
        throw new Error('An incompatible server must never start setup')
      }
    } })
    try {
      await controller.start()
      assert.equal(controller.store.state.phase, SetupPhase.Failed)
      assert.match(controller.store.state.error, /compatible Leon server/)
    } finally {
      await controller.close()
    }
  } finally {
    await server.close()
  }
})

test('a saved source path cannot redirect a release launch to a checkout', async () => {
  await withManagedProfile(async ({ home }) => {
    await writeFiles(home, {
      'desktop/installation.json': JSON.stringify({ codebase: path.join(temporary, 'old-checkout') })
    })
    const controller = await createBootstrap({ dependencies: {
      asset: async () => {
        throw new Error('Release feed unavailable')
      }
    } })
    try {
      await controller.start()
      assert.match(controller.store.state.error, /Release feed unavailable/)
    } finally {
      await controller.close()
    }
  })
})

test('a failed server pre-check ends the readiness wait and leaves logs available', { timeout: 10_000 }, async () => {
  await withManagedProfile(async () => {
    const codebase = path.join(temporary, 'failed-precheck')
    await writeFiles(codebase, {
      'package.json': JSON.stringify({ type: 'module', version: contract.sourceVersion }),
      'server/dist/index.js': '',
      'server/dist/pre-check.js': 'process.exit(1)',
      'apps/web/dist/index.html': '',
      'scripts/run-with-managed-node.js': 'await import(new URL(\'../\' + process.argv[2], import.meta.url))'
    })
    process.env.LEON_CODEBASE_PATH = codebase
    const controller = await createBootstrap({ dependencies: {
      service: (options) => createCoreService({ ...options, node: process.execPath })
    } })

    try {
      await controller.start()
      assert.equal(controller.store.state.phase, SetupPhase.Failed)
      assert.match(controller.store.state.error, /exited during startup/)
      assert.equal(controller.store.state.logAvailable, true)
    } finally {
      await controller.close()
    }
  })
})

test('a managed checkout reuses its server unless restart is requested or compatibility requires it', async () => {
  await withManagedProfile(async ({ home, profile, port, origin }) => {
    const codebase = path.join(temporary, 'rebuilt-checkout')
    const older = `${semver.major(contract.minimumVersion)}.0.0-0`
    const entry = path.join(codebase, 'server/dist/index.js')
    await writeFiles(codebase, {
      'package.json': JSON.stringify({ type: 'module', version: contract.sourceVersion }),
      'server/dist/index.js': coreEntry(port, contract.minimumVersion),
      'server/dist/pre-check.js': '',
      'apps/web/dist/index.html': '',
      'scripts/run-with-managed-node.js': 'await import(new URL(\'../\' + process.argv[2], import.meta.url))\n'
    })
    let service = await createCoreService({ home, codebase, node: process.execPath, profile })
    await service.start()
    await until(() => coreVersion(origin), 'supported server readiness')
    const running = await controlCore(service.configuration)
    const release = await createBootstrap()
    try {
      await release.start()
      assert.equal(release.store.state.phase, SetupPhase.Failed)
      assert.match(release.store.state.error, /left the other server running/)
      assert.equal((await controlCore(service.configuration)).pid, running.pid)
    } finally {
      await release.close()
    }
    process.env.LEON_CODEBASE_PATH = codebase
    const compatible = await createBootstrap()
    try {
      await compatible.start()
      assert.equal(compatible.store.state.phase, SetupPhase.Complete, compatible.store.state.error)
      assert.equal(compatible.store.state.external, false)
      assert.equal((await controlCore(service.configuration)).pid, running.pid)
      await compatible.start({ restart: true })
      assert.equal(compatible.store.state.phase, SetupPhase.Complete, compatible.store.state.error)
      assert.notEqual((await controlCore(service.configuration)).pid, running.pid)
      assert.equal(await compatible.deviceOwnerCredential(origin), undefined)
      const credentialFile = getProfilePaths(profile).dotEnv
      await writeFile(credentialFile, 'LEON_PROFILE_TOKEN=device-pairing-fixture\n')
      try {
        assert.equal(await compatible.deviceOwnerCredential(origin), profile + ':device-pairing-fixture')
        assert.equal(await compatible.deviceOwnerCredential('https://another-core.example'), undefined)
      } finally {
        await rm(credentialFile)
      }
    } finally {
      await compatible.close()
    }

    await stopCoreAndWait(service.configuration)
    await writeFile(entry, coreEntry(port, older))
    service = await createCoreService({ home, codebase, node: process.execPath, profile })
    await service.start()
    assert.equal(await until(() => coreVersion(origin), 'older server readiness'), older)
    const oldRunner = await controlCore(service.configuration)
    await writeFile(entry, coreEntry(port, contract.sourceVersion))

    const external = await createBootstrap({ origin })
    try {
      await external.start()
      assert.equal(external.store.state.phase, SetupPhase.Failed)
      assert.equal((await controlCore(service.configuration)).pid, oldRunner.pid)
      assert.equal(await coreVersion(origin), older)
    } finally {
      await external.close()
    }

    const recovering = await createBootstrap()
    try {
      await recovering.start()
      assert.equal(recovering.store.state.phase, SetupPhase.Complete, recovering.store.state.error)
      assert.notEqual((await controlCore(service.configuration)).pid, oldRunner.pid)
      assert.equal(await coreVersion(origin), contract.sourceVersion)
    } finally {
      await recovering.close()
    }
    delete process.env.LEON_CODEBASE_PATH
    const switching = await createBootstrap({ dependencies: {
      confirmServerSwitch: async (toSource) => !toSource,
      asset: async () => {
        throw new Error('Release feed unavailable')
      }
    } })
    try {
      await switching.start()
      assert.match(switching.store.state.error, /Release feed unavailable/)
      assert.equal(await until(() => coreVersion(origin), 'restored checkout'), contract.sourceVersion)
    } finally {
      await switching.close()
    }
  })
})

test('a failed managed runtime upgrade restores the previous running server and can be retried', async () => {
  await withManagedProfile(async ({ home, profile, port, origin }) => {
    const installation = path.join(home, 'runtimes/core')
    const previous = `${semver.major(contract.minimumVersion)}.0.0-0`
    const version = contract.sourceVersion
    const platform = runtimePlatform()
    const previousRoot = path.join(installation, 'versions', previous)
    const payload = path.join(temporary, 'next-runtime')
    const blocked = path.join(temporary, 'candidate-unavailable')
    const runtimeLauncher = new URL('../../../scripts/run-runtime.js', import.meta.url).href
    const node = process.platform === 'win32' ? 'runtime/node/node.exe' : 'runtime/node/bin/node'
    const pnpm = process.platform === 'win32' ? 'runtime/pnpm/pnpm.exe' : 'runtime/pnpm/pnpm'
    for (const [directory, release] of [[previousRoot, previous], [payload, version]]) {
      const start = directory === payload
        ? `import { existsSync } from 'node:fs'\nif (existsSync(${JSON.stringify(blocked)})) { process.exit(1) }`
        : ''
      await writeFiles(directory, {
        'package.json': JSON.stringify({ type: 'module', version: release }),
        'leon-runtime.json': JSON.stringify({ schemaVersion: 1, version: release, platform,
          desktopProtocolVersion: DESKTOP_CORE_PROTOCOL_VERSION, links: [] }),
        'scripts/run-with-managed-node.js': `import { runRuntime } from ${JSON.stringify(runtimeLauncher)}\nawait runRuntime(process.env.LEON_RUNTIME_HOME)\n`,
        'server/dist/index.js': coreEntry(port, release, start),
        'server/dist/pre-check.js': '',
        'server/dist/distribution-setup.js': '',
        'apps/web/dist/index.html': '',
        [pnpm]: ''
      })
      const binary = path.join(directory, node)
      await mkdir(path.dirname(binary), { recursive: true })
      await copyFile(process.execPath, binary)
    }
    await writeFile(blocked, '')
    await activateRuntime(installation, previous)
    const service = await createCoreService({ home, profile, runtimeHome: installation, codebase: previousRoot,
      node: path.join(previousRoot, node), pnpm: path.join(previousRoot, pnpm) })
    await service.start()
    assert.equal(await until(() => coreVersion(origin), 'previous runtime readiness'), previous)

    const name = `leon-server-${version}-${platform}.tar.gz`
    const archive = path.join(temporary, name)
    await create({ file: archive, cwd: payload, gzip: true, portable: true }, ['package.json', 'leon-runtime.json', 'scripts', 'server', 'apps', 'runtime'])
    const bytes = await readFile(archive)
    const servingDuringDownload = []
    const assets = await httpServer(async (request, response) => {
      servingDuringDownload.push(await coreVersion(origin))
      response.writeHead(200, { 'content-length': bytes.length })
      response.end(request.method === 'HEAD' ? undefined : bytes)
    })
    const asset = { name, version, platform, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
      url: new URL(name, assets.origin).href }
    const controller = await createBootstrap({ dependencies: { asset: async () => asset } })
    try {
      await controller.start()
      assert.equal(controller.store.state.phase, SetupPhase.Failed)
      assert.match(controller.store.state.error, /runtime did not finish startup/)
      assert.equal((await currentRuntime(installation)).manifest.version, previous)
      assert.equal(await until(() => coreVersion(origin), 'restored runtime readiness'), previous)
      assert.ok(servingDuringDownload.length > 0)
      assert.ok(servingDuringDownload.every((release) => release === previous))

      await rm(blocked)
      await controller.start()
      assert.equal(controller.store.state.phase, SetupPhase.Complete, controller.store.state.error)
      assert.equal((await currentRuntime(installation)).manifest.version, version)
      assert.equal(await coreVersion(origin), version)
    } finally {
      await controller.close()
      await assets.close()
    }
  })
})

test('a managed server survives its desktop owner and is reused without a second process', async () => {
  const home = path.join(temporary, 'service-home')
  const codebase = path.join(temporary, 'fixture-checkout')
  const marker = path.join(temporary, 'server-starts')
  const gate = await httpServer((_request, response) => response.end())
  const port = Number(new URL(gate.origin).port)
  await gate.close()
  await mkdir(path.join(codebase, 'scripts'), { recursive: true })
  await mkdir(path.join(codebase, 'server/dist'), { recursive: true })
  await mkdir(home)
  // Exercise a real detached Node process with the same launcher invocation contract.
  await writeFile(path.join(codebase, 'scripts/run-with-managed-node.js'), `import { spawn } from 'node:child_process'
const child = spawn(process.execPath, process.argv.slice(2), { stdio: 'inherit' })
process.on('SIGTERM', () => child.kill('SIGTERM'))
child.on('exit', (code) => process.exit(code ?? 0))\n`)
  await writeFile(path.join(codebase, 'package.json'), '{"type":"module"}')
  await writeFile(path.join(codebase, 'server/dist/pre-check.js'), '')
  await writeFile(path.join(codebase, 'server/dist/index.js'), `import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { appendFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(marker)}, 'started\\n')
if (process.platform === 'linux') {
  appendFileSync(${JSON.stringify(marker)}, JSON.stringify({
    display: process.env.WAYLAND_DISPLAY, desktop: process.env.XDG_CURRENT_DESKTOP,
    unrelated: process.env.LEON_FIXTURE_PRIVATE_VALUE ?? null
  }) + '\\n')
}
createServer((_request, response) => response.end(JSON.stringify({ authenticated: false, profile_name: null, version: '${contract.sourceVersion}', desktop_protocol_version: ${DESKTOP_CORE_PROTOCOL_VERSION} }))).listen(${port}, '127.0.0.1')\n`)
  const service = await createCoreService({ home, codebase, node: process.execPath, pnpm: process.execPath,
    profile: 'fixture' })
  try {
    await runCommand(process.execPath, ['--input-type=module', '-e', `
      const { createCoreService } = await import(${JSON.stringify(new URL('../.generated/src/service.js', import.meta.url).href)});
      const service = await createCoreService({
        ...${JSON.stringify({ home, codebase, node: process.execPath, pnpm: process.execPath, profile: 'fixture' })},
        environment: { ...process.env, WAYLAND_DISPLAY: 'wayland-fixture',
          XDG_CURRENT_DESKTOP: 'GNOME', LEON_FIXTURE_PRIVATE_VALUE: 'excluded' }
      });
      await service.start();
    `])
    assert.ok(await until(() => coreReady(`http://127.0.0.1:${port}`), 'detached server readiness'))
    const first = await controlCore(service.configuration)
    assert.ok(first?.pid)
    if (process.platform === 'linux') {
      const name = await readFile(`/proc/${first.pid}/comm`, 'utf8')
      assert.equal(name.trim(), 'leon-service')
    }
    const reopened = await createCoreService({ home, codebase: codebase + path.sep + 'server' + path.sep + '..', node: process.execPath,
      pnpm: process.execPath, profile: 'fixture' })
    await reopened.start()
    assert.equal((await controlCore(reopened.configuration)).pid, first.pid)
    const output = (await readFile(marker, 'utf8')).trimEnd().split('\n')
    assert.equal(output[0], 'started')
    if (process.platform === 'linux') {
      assert.deepEqual(JSON.parse(output[1]), {
        display: 'wayland-fixture', desktop: 'GNOME', unrelated: null
      })
    }
    // Authenticating a control connection must not grant another local client access.
    assert.equal(await controlCore({ ...service.configuration, controlToken: 'wrong-token' }, 'stop'), null)
    assert.equal(await coreReady(`http://127.0.0.1:${port}`), true)
  } finally {
    await controlCore(service.configuration, 'stop')
    await until(async () => !await controlCore(service.configuration), 'server shutdown')
    await until(async () => !await coreReady(`http://127.0.0.1:${port}`), 'server process exit')
  }
})

test('startup definitions preserve paths with spaces and platform-specific escaping', async () => {
  const input = { id: 'ai.getleon.test', node: '/Users/Owner & Co/Node/node', runner: '/data/Leon\'s Core/runner.mjs',
    configurationPath: '/data/100% $safe/core.json', directory: '/data/100% $safe', log: '/data/log',
    home: '/Users/Owner & Co', username: 'DOMAIN\\Owner', uid: 501, windowsRoot: 'D:\\Windows' }
  const mac = serviceDefinition({ ...input, platform: 'darwin' })
  assert.ok(mac.content.includes('Owner &amp; Co'))
  assert.ok(mac.content.includes('Leon&apos;s Core'))
  const linux = serviceDefinition({ ...input, platform: 'linux' })
  assert.ok(linux.content.includes('100%% $$safe'))
  const windows = serviceDefinition({ ...input, platform: 'win32' })
  assert.ok(windows.content.includes('D:\\Windows\\System32\\conhost.exe'))
  assert.ok(windows.content.includes('--headless'))
  // Validate XML locally without installing a login item on the owner's machine.
  if (process.platform === 'darwin') {
    const file = path.join(temporary, 'service.plist')
    await writeFile(file, mac.content)
    await runCommand('plutil', ['-lint', file])
  }
})

// The copied downloader must remain usable without server, SDK or bridge packages.
test('bootstrap runtime imports only Node built-ins after bundling', async () => {
  const destination = path.join(temporary, 'isolated-runtime.mjs')
  await writeFile(destination, await readFile(path.join(root, '.generated/runtime/bootstrap-runtime.mjs')))
  await runCommand(process.execPath, ['--input-type=module', '-e',
    `const runtime = await import(${JSON.stringify(new URL(`file://${destination}`).href)}); if (!runtime.FileDownloader || !runtime.getProfilePaths) process.exit(1)`],
  { cwd: temporary, env: { ...process.env, LEON_HOME: path.join(temporary, 'isolated-home') } })
  assert.equal(typeof FileDownloader.downloadFile, 'function')
})

test('preparation batches prioritize failures and exclude private output and installation identity', async (context) => {
  const batches = []
  context.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const report = JSON.parse(body)
    if (report.kind === 'preparation') {
      batches.push(report)
    }
    return new Response(null, { status: 204 })
  })

  const report = startSetupReporting(contract.sourceVersion)
  const sample = {
    kind: 'package', tool: 'a'.repeat(64), dependency: 'b'.repeat(64),
    operation: 'fetch', direct: true, manager: 'pnpm', outcome: 'completed'
  }
  for (let ms = 1; ms <= 200; ms++) {
    report.preparation.record({ ...sample, ms })
  }
  report.preparation.record({ ...sample, ms: 1, outcome: 'failed' })
  report.preparation.record({ ...sample, ms: 999, path: 'private' })
  report.preparation.task('setupToolsDependencies', false)
  report.preparation.installing(sample.tool, 'uv')
  report('tools', 'cancelled')
  await until(() => batches.length === 1, 'preparation batch')

  const [batch] = batches
  assert.equal(batch.installation, undefined)
  assert.ok(Buffer.byteLength(JSON.stringify(batch)) < 65_536)
  assert.ok(!JSON.stringify(batch).includes('private'))
  assert.deepEqual(batch.samples.filter((row) => row.outcome === 'cancelled').map((row) => row.kind), ['task', 'tool'])
  const packages = batch.samples.filter((row) => row.kind === 'package')
  assert.equal(packages.length, 40)
  assert.equal(packages[0].outcome, 'failed')
  assert.equal(packages[1].ms, 200)
})
