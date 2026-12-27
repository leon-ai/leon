import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, expect, it, vi } from 'vitest'

import setupToolsDependencies from '@@/scripts/setup/setup-tools-dependencies'
import {
  getProjectVenvPythonPath,
  getPythonProjectSyncFingerprint,
  isPythonProjectSyncCurrent
} from '@@/scripts/setup/setup-python-project-env'

const fixture = vi.hoisted(() => ({
  codebase: '',
  builtIn: '',
  profile: '',
  node: vi.fn(),
  python: vi.fn()
}))

vi.mock('@/constants', () => ({
  get CODEBASE_PATH(): string {
    return fixture.codebase
  },
  get TOOLS_PATH(): string {
    return fixture.builtIn
  },
  get PROFILE_TOOLS_PATH(): string {
    return fixture.profile
  }
}))
vi.mock('@@/scripts/setup/sync-source-dependencies', () => ({
  syncNodejsSourceDependencies: fixture.node,
  syncPythonSourceDependencies: fixture.python
}))

let directory = ''
afterEach(async () => {
  if (directory) {
    await fs.rm(directory, { recursive: true, force: true })
  }
})

it('invalidates Python dependency stamps after source, policy, location or installation changes', async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'leon-python-dependencies-'))
  fixture.codebase = directory

  const original = path.join(directory, 'original')
  const moved = path.join(directory, 'moved')
  const stamp = '.last-source-deps-sync'
  const python = getProjectVenvPythonPath(original)
  const policy = path.join(directory, 'uv.toml')

  await fs.writeFile(policy, 'exclude-newer = "36 hours"')
  await fs.mkdir(path.dirname(python), { recursive: true })
  await fs.writeFile(python, '')
  await fs.writeFile(path.join(original, 'pyproject.toml'), '')
  await fs.writeFile(
    path.join(original, stamp),
    await getPythonProjectSyncFingerprint(original)
  )
  expect(await isPythonProjectSyncCurrent(original, stamp)).toBe(true)

  const syncedAt = (await fs.stat(path.join(original, stamp))).mtime

  await fs.writeFile(policy, 'exclude-newer = "48 hours"')
  await fs.utimes(policy, syncedAt, syncedAt)
  expect(await isPythonProjectSyncCurrent(original, stamp)).toBe(false)
  await fs.writeFile(
    path.join(original, stamp),
    await getPythonProjectSyncFingerprint(original)
  )
  expect(await isPythonProjectSyncCurrent(original, stamp)).toBe(true)

  await fs.writeFile(path.join(original, 'pyproject.toml'), '[project]')
  await fs.utimes(path.join(original, 'pyproject.toml'), syncedAt, syncedAt)
  expect(await isPythonProjectSyncCurrent(original, stamp)).toBe(false)
  await fs.writeFile(
    path.join(original, stamp),
    await getPythonProjectSyncFingerprint(original)
  )
  expect(await isPythonProjectSyncCurrent(original, stamp)).toBe(true)

  await fs.rename(original, moved)
  expect(await isPythonProjectSyncCurrent(moved, stamp)).toBe(false)
  await fs.writeFile(path.join(moved, stamp), `${Date.now()}`)
  expect(await isPythonProjectSyncCurrent(moved, stamp)).toBe(false)
  await fs.rm(path.join(moved, stamp))
  expect(await isPythonProjectSyncCurrent(moved, stamp)).toBe(false)
})

it('uses both existing dependency installers for nested built-in and profile tool sources', async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'leon-tool-dependencies-'))
  fixture.builtIn = path.join(directory, 'built-in')
  fixture.profile = path.join(directory, 'profile')
  const tools = [
    path.join(fixture.builtIn, 'browser_use', 'browser-use'),
    path.join(fixture.builtIn, 'video_streaming', 'ffmpeg'),
    path.join(fixture.profile, 'weather', 'custom')
  ]
  for (const tool of tools) {
    await fs.mkdir(tool, { recursive: true })
    await fs.writeFile(path.join(tool, 'tool.json'), JSON.stringify({ name: 'Browser Use' }))
  }
  // A toolkit-root manifest must not be treated as another tool.
  await fs.writeFile(path.join(fixture.builtIn, 'browser_use', 'tool.json'), '{}')
  const progress = vi.fn()
  fixture.node.mockImplementationOnce((_source, options) => {
    options.onInstall()
  })
  await setupToolsDependencies(progress)
  expect(progress).toHaveBeenCalledWith('Checking Browser Use tool (1/3)')
  expect(progress).toHaveBeenCalledWith('Installing Node.js dependencies for Browser Use tool (1/3)')
  for (const tool of tools) {
    for (const language of ['nodejs', 'python']) {
      const source = path.join(tool, 'src', language)
      const installOptions = expect.objectContaining({
        onInstall: expect.any(Function),
        stdio: ['ignore', 'inherit', ['pipe', 'inherit']]
      })

      expect(fixture.node).toHaveBeenCalledWith(source, installOptions)
      expect(fixture.python).toHaveBeenCalledWith(source, installOptions)
    }
  }
  expect(fixture.node).toHaveBeenCalledTimes(6)
  expect(fixture.python).toHaveBeenCalledTimes(6)
})

it('limits prebuilt installs and settles active tools before reporting a failure', async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'leon-tool-install-'))
  fixture.builtIn = directory
  fixture.node.mockReset()
  for (const name of ['first', 'second', 'third']) {
    const tool = path.join(directory, 'kit', name)
    await fs.mkdir(tool, { recursive: true })
    await fs.writeFile(path.join(tool, 'tool.json'), '{}')
  }

  const pending = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const failure = new Error('Install failed')
  fixture.node.mockImplementationOnce(() => pending.promise)
  fixture.node.mockImplementationOnce(() => {
    started.resolve()
    throw failure
  })
  const setup = setupToolsDependencies(undefined, { staging: true, prebuilt: true })
  await started.promise
  expect(fixture.node).toHaveBeenCalledTimes(2)
  pending.resolve()

  await expect(setup).rejects.toBe(failure)
  expect(fixture.node).toHaveBeenCalledTimes(3)
})
