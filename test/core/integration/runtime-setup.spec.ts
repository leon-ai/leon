import fs from 'node:fs/promises'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'

import { create } from 'tar'
import { classifySetupFailure } from '@/core/onboarding/failure'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { BinaryFolderNames, SystemHelper } from '@/helpers/system-helper'
import { CPUArchitectures, OSTypes } from '@/types'

import { readRuntimeChecksum, setupRuntimeBinary } from '../../../scripts/setup/setup-runtime-binary'

const platform = SystemHelper.getBinariesFolderName(SystemHelper.getInformation().cpuArchitecture)

let home: string
let root: string
let binaryPath: string
let options: Parameters<typeof setupRuntimeBinary>[0]

async function pinAsset(assetPath: string, digest?: string): Promise<void> {
  const sha256 = digest ?? createHash('sha256').update(await fs.readFile(assetPath)).digest('hex')
  await fs.writeFile(options.versionsPath, JSON.stringify({ binaries: { [platform]: { sha256 } } }))
}

beforeEach(async () => {
  vi.stubEnv('LEON_SETUP_PROGRESS', 'json')
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'leon-runtime-setup-'))
  root = path.join(home, 'runtime')
  await fs.mkdir(root)
  binaryPath = path.join(root, 'runtime')
  await fs.writeFile(binaryPath, 'working executable')
  await fs.writeFile(path.join(root, 'manifest.json'), JSON.stringify({ version: '1.0.0' }))
  await fs.writeFile(path.join(root, 'versions.json'), 'retained version policy')
  options = {
    name: 'Runtime', version: '1.1.0', basePath: root,
    executable: path.basename(binaryPath), manifestPath: path.join(root, 'manifest.json'),
    downloadURL: path.join(home, 'unavailable'), versionsPath: path.join(home, 'versions.json')
  }
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await fs.rm(home, { recursive: true, force: true })
})

it('keeps the working executable and manifest when a replacement cannot be downloaded', async () => {
  await pinAsset(options.downloadURL, '0'.repeat(64))
  await expect(setupRuntimeBinary(options).catch(classifySetupFailure)).resolves.toBe('download')
  expect(await fs.readFile(binaryPath, 'utf8')).toBe('working executable')
  expect(JSON.parse(await fs.readFile(options.manifestPath, 'utf8')).version).toBe('1.0.0')
  expect((await fs.readdir(home)).sort()).toEqual(['runtime', 'versions.json'])
})

it('rejects an incomplete archive without changing the installed runtime', async () => {
  const source = path.join(home, 'source')
  await fs.mkdir(source)
  await fs.writeFile(path.join(source, 'unrelated'), 'not an executable')
  const archive = path.join(home, 'runtime.tar.gz')
  await create({ file: archive, gzip: true, cwd: source }, ['unrelated'])
  await pinAsset(archive)
  const replacement = setupRuntimeBinary({ ...options, downloadURL: archive, archiveFileName: 'runtime.tar.gz' })
  await expect(replacement.catch(classifySetupFailure)).resolves.toBe('archive_verification')
  expect(await fs.readFile(binaryPath, 'utf8')).toBe('working executable')
  expect(JSON.parse(await fs.readFile(options.manifestPath, 'utf8')).version).toBe('1.0.0')
})

it.each([false, true])('activates a verified replacement and retains version policy (archive: %s)', async (archive) => {
  const source = path.join(home, 'source')
  await fs.mkdir(source)
  const executable = path.join(source, 'runtime')
  await fs.writeFile(executable, 'new executable')
  let downloadURL = executable
  if (archive) {
    downloadURL = path.join(home, 'runtime.tar.gz')
    await create({ file: downloadURL, gzip: true, cwd: home }, ['source'])
  }
  await pinAsset(downloadURL)
  await setupRuntimeBinary({ ...options, downloadURL, ...(archive ? { archiveFileName: 'runtime.tar.gz' } : {}) })
  expect(await fs.readFile(binaryPath, 'utf8')).toBe('new executable')
  expect(JSON.parse(await fs.readFile(options.manifestPath, 'utf8')).version).toBe('1.1.0')
  expect(await fs.readFile(path.join(root, 'versions.json'), 'utf8')).toBe('retained version policy')
  expect((await fs.readdir(home)).some((name) => name.startsWith('.runtime-'))).toBe(false)
})

it('keeps the executable directory when the archive has no enclosing release folder', async () => {
  const executable = path.join('bin', 'runtime')
  const archiveFileName = 'runtime.tar.gz'
  const downloadURL = path.join(home, archiveFileName)

  await fs.mkdir(path.join(home, 'bin'))
  await fs.writeFile(path.join(home, executable), 'new executable')
  await create({ file: downloadURL, gzip: true, cwd: home }, ['bin'])
  await pinAsset(downloadURL)

  await setupRuntimeBinary({ ...options, executable, downloadURL, archiveFileName })

  expect(await fs.readFile(path.join(root, executable), 'utf8')).toBe('new executable')
})

it.each([false, true])('rejects a replacement with an incorrect digest (archive: %s)', async (archive) => {
  const source = path.join(home, 'source')
  await fs.mkdir(source)
  const executable = path.join(source, 'runtime')
  await fs.writeFile(executable, 'replacement executable')
  let downloadURL = executable
  if (archive) {
    downloadURL = path.join(home, 'runtime.tar.gz')
    await create({ file: downloadURL, gzip: true, cwd: home }, ['source'])
  }
  await pinAsset(downloadURL, '0'.repeat(64))
  const replacement = setupRuntimeBinary({
    ...options,
    downloadURL,
    ...(archive ? { archiveFileName: 'runtime.tar.gz' } : {})
  })
  await expect(replacement).rejects.toThrow('checksum')
  await expect(replacement.catch(classifySetupFailure)).resolves.toBe('archive_verification')
  expect(await fs.readFile(binaryPath, 'utf8')).toBe('working executable')
  expect(JSON.parse(await fs.readFile(options.manifestPath, 'utf8')).version).toBe('1.0.0')
  expect((await fs.readdir(home)).some((name) => name.startsWith('.runtime-'))).toBe(false)
})

it('requires a pin only when downloading a replacement', async () => {
  await fs.writeFile(options.versionsPath, JSON.stringify({ binaries: {} }))

  await setupRuntimeBinary({ ...options, version: '1.0.0' })
  await expect(setupRuntimeBinary(options)).rejects.toThrow('Missing or invalid SHA-256')
  expect(await fs.readFile(binaryPath, 'utf8')).toBe('working executable')
})

it('uses the ARM64 pin for a native Windows runtime', async () => {
  const contents = 'native Windows ARM64 executable'
  const downloadURL = path.join(home, 'release.exe')
  await fs.writeFile(downloadURL, contents)
  await fs.writeFile(options.versionsPath, JSON.stringify({
    binaries: {
      [BinaryFolderNames.Windows64Bit]: { sha256: '0'.repeat(64) },
      [BinaryFolderNames.WindowsARM64]: { sha256: createHash('sha256').update(contents).digest('hex') }
    }
  }))

  const host = SystemHelper.getInformation()
  vi.spyOn(SystemHelper, 'getInformation').mockReturnValue({
    ...host, type: OSTypes.Windows, cpuArchitecture: CPUArchitectures.ARM64
  })

  await setupRuntimeBinary({ ...options, downloadURL })
  expect(await fs.readFile(binaryPath, 'utf8')).toBe(contents)
})

it('requires a valid pin for the selected platform and variant', async () => {
  const versionsPath = path.join(home, 'versions.json')
  const digest = createHash('sha256').update('fixture').digest('hex')
  await fs.writeFile(versionsPath, JSON.stringify({
    binaries: {
      [BinaryFolderNames.Linux64Bit]: { cpu: { sha256: digest }, cuda: { sha256: '' } }
    }
  }))
  expect(readRuntimeChecksum(versionsPath, BinaryFolderNames.Linux64Bit, 'cpu')).toBe(digest)
  expect(() => readRuntimeChecksum(versionsPath, BinaryFolderNames.LinuxARM64, 'cpu')).toThrow('Missing or invalid SHA-256')
  expect(() => readRuntimeChecksum(versionsPath, BinaryFolderNames.Linux64Bit, 'cuda')).toThrow('Missing or invalid SHA-256')
})
