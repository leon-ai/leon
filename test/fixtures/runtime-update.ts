import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { create } from 'tar'
import { copyRuntimeDependencies, runtimeDependencyLinks } from '../../scripts/distribution/dependencies.js'

import { DESKTOP_CORE_PROTOCOL_VERSION } from '../../bridges/runtime/contracts/distribution.js'
import { RUNTIME_MANIFEST, runtimePlatform } from '../../scripts/distribution/runtime.js'

/**
 * Builds an isolated release with observable readiness and failure behavior.
 * Launcher scenarios use a Node shim. Provisioning scenarios supply their own pins.
 */
export async function createRuntimeArchive(directory: string, version: string, {
  broken = false, escape = false, dependencyFailure = false, binaries
}: { broken?: boolean, escape?: boolean, dependencyFailure?: boolean, binaries?: Record<string, { version: string, sha256: string }> } = {}): Promise<{
  archive: string
  asset: { name: string, version: string, platform: string, bytes: number, sha256: string, url: string }
}> {
  const root = path.join(directory, `source-${version}`)
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ type: 'module', version }),
    ...(binaries ? {} : {
      [process.platform === 'win32' ? 'runtime/node/node.exe' : 'runtime/node/bin/node']: `#!/bin/sh\nexec '${process.execPath.replaceAll('\'', '\'\\\'\'')}' "$@"\n`,
      [process.platform === 'win32' ? 'runtime/pnpm/pnpm.exe' : 'runtime/pnpm/pnpm']: '#!/bin/sh\nexit 91\n'
    }),
    'server/dist/pre-check.js': '',
    'server/dist/distribution-dependencies.js': dependencyFailure ? 'process.exit(1)' : `import { writeFileSync } from 'node:fs'
writeFileSync('dependencies-ready', process.env.LEON_PROFILE)`,
    'server/dist/distribution-setup.js': 'if (process.stdin.isTTY) process.exit(92)',
    'apps/web/dist/index.html': `<main>${version}</main>`,
    'server/dist/index.js': broken ? 'throw new Error("Cannot boot candidate")' : `import http from 'node:http'
const version = ${JSON.stringify(version)}
process.send?.({ kind: 'leon:core-ready', version })
http.createServer((request,response) => {
  if(request.url === '/update') { response.end('updating'); process.exit(78) }
  response.end(version)
}).listen(Number(process.env.FIXTURE_PORT), '127.0.0.1')`
  }
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(root, name)
    await fs.mkdir(path.dirname(file), { recursive: true })
    if (name === 'runtime/node/node.exe') {
      await fs.copyFile(process.execPath, file)
    } else {
      await fs.writeFile(file, content, { mode: 0o755 })
    }
  }
  for (const file of ['scripts/distribution/runtime.js', 'scripts/distribution/release-version.js', 'scripts/runtime/binaries.js', 'scripts/distribution/signatures.js', 'scripts/run-runtime.js', 'scripts/update/paths.js',
    'scripts/update/run-runtime-update.js', 'scripts/update/progress.js', 'scripts/update/setup-process.js', 'bridges/runtime/contracts/update-status.js', 'bridges/runtime/contracts/distribution.js',
    'bridges/runtime/nodejs/process-name.js']) {
    const target = path.join(root, file)
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.copyFile(path.resolve(file), target)
  }
  const hostRuntime = 'server/dist/bridges/runtime/nodejs'
  await fs.cp(hostRuntime, path.join(root, hostRuntime), { recursive: true })

  const dependencies = path.join(directory, 'dependency-source')
  await fs.mkdir(dependencies, { recursive: true })
  await fs.writeFile(path.join(dependencies, 'package.json'), JSON.stringify({ dependencies: { tar: '*', semver: '*', 'tree-kill': '*' } }))
  await fs.symlink(path.resolve('node_modules'), path.join(dependencies, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') {
      throw error
    }
  })
  await copyRuntimeDependencies(dependencies, path.join(root, 'node_modules'))
  const links = await runtimeDependencyLinks(root)
  if (escape) {
    links.push({ path: '../../../../profiles/owner/private', target: 'package.json', directory: false })
  }
  await fs.writeFile(path.join(root, RUNTIME_MANIFEST), JSON.stringify({ schemaVersion: 1, version,
    desktopProtocolVersion: DESKTOP_CORE_PROTOCOL_VERSION, platform: runtimePlatform(), links, binaries }))
  const name = `leon-server-${version}-${runtimePlatform()}.tar.gz`
  const archive = path.join(directory, name)
  await create({
    file: archive,
    cwd: root,
    gzip: true,
    portable: true,
    strict: true,
    filter: (_name, info) => 'isSymbolicLink' in info && !info.isSymbolicLink()
  }, await fs.readdir(root))
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(archive)) {
    hash.update(chunk)
  }
  return { archive, asset: { name, version, platform: runtimePlatform(), bytes: (await fs.stat(archive)).size,
    sha256: hash.digest('hex'), url: '' } }
}

/**
 * Gives each runtime scenario a private home and installation store.
 */
export async function runtimeFixtureHome(): Promise<{ home: string, installation: string }> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'leon-runtime-update-'))
  return { home, installation: path.join(home, 'runtimes/core') }
}
