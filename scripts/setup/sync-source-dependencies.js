import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'

import { execa } from 'execa'
import YAML from 'yaml'
import {
  configureRegionalPnpm,
  getDownloadRegion,
  getRegionalInstallerEnvironment
} from '../../bridges/runtime/nodejs/download-region.js'

import {
  CODEBASE_PATH,
  PYTHON_RUNTIME_BIN_PATH,
  UV_RUNTIME_BIN_PATH
} from '@/constants'
import { RuntimeHelper } from '@/helpers/runtime-helper'

import { UV_PIN } from './dependency-measurements'
import { packageInstallFailed } from './installer-failure'
import {
  PYTHON_LOCK_FILE_NAME,
  getPyprojectDependencies,
  getPythonProjectSyncFingerprint,
  installPythonProjectDependencies,
  lockPythonProjectDependencies,
  isPythonProjectSyncCurrent
} from './setup-python-project-env'
import { isReleaseSource, releaseSourceLock } from './source-locks'

const PACKAGE_JSON_FILE_NAME = 'package.json'
const PNPM_WORKSPACE_FILE_NAME = 'pnpm-workspace.yaml'
const PNPM_HOOK_FILE_NAME = '.pnpmfile.mjs'
const PNPM_LOCK_FILE_NAME = 'pnpm-lock.yaml'
const PYPROJECT_FILE_NAME = 'pyproject.toml'
const SYNC_STAMP_FILE_NAME = '.last-source-deps-sync'
const NODE_MODULES_DIR_NAME = 'node_modules'
const VENV_DIR_NAME = '.venv'
// A Node.js wrapper and its Python CLI can share a single source directory.
const PYTHON_SYNC_STAMP = path.join(VENV_DIR_NAME, SYNC_STAMP_FILE_NAME)
const PNPM_POLICY_ENV_KEYS = {
  allowBuilds: 'pnpm_config_allow_builds',
  dangerouslyAllowAllBuilds: 'pnpm_config_dangerously_allow_all_builds',
  sideEffectsCache: 'pnpm_config_side_effects_cache',
  overrides: 'pnpm_config_overrides',
  minimumReleaseAge: 'pnpm_config_minimum_release_age',
  minimumReleaseAgeStrict: 'pnpm_config_minimum_release_age_strict',
  minimumReleaseAgeExclude: 'pnpm_config_minimum_release_age_exclude',
  registriesByScope: 'pnpm_config_registries_by_scope'
}

const isFileEmpty = async (filePath) => {
  const content = await fs.promises.readFile(filePath, 'utf8')

  return content.trim() === ''
}

const getSyncStampPath = (sourcePath) => {
  return path.join(sourcePath, SYNC_STAMP_FILE_NAME)
}

const isSyncCurrent = async (fingerprint, stampPath, dependencyPath) => {
  if (
    !fs.existsSync(stampPath) ||
    !fs.existsSync(dependencyPath)
  ) {
    return false
  }

  return await fs.promises.readFile(stampPath, 'utf8') === fingerprint
}

/**
 * Detect manifest, policy and hook edits even when timestamps have not advanced.
 */
const getSyncFingerprint = async (sourcePath, configPaths) => {
  const hash = createHash('sha256').update(sourcePath)

  for (const configPath of configPaths) {
    hash.update('\0').update(await fs.promises.readFile(configPath))
  }

  return hash.digest('hex')
}

/**
 * Combine shared build policy with source-owned configuration before installation.
 */
const getNodejsInstallEnvironment = async (
  pnpmPath,
  workspacePath,
  hookPath,
  fingerprint
) => {
  let config = YAML.parse(await fs.promises.readFile(workspacePath, 'utf8')) || {}
  const environment = await getRegionalInstallerEnvironment(RuntimeHelper.getManagedNodeEnvironment(), { python: false })

  if (await getDownloadRegion() === 'cn') {
    // Ask pnpm to resolve user/source .npmrc files before supplying defaults.
    // Replacing their registry through an environment variable would bypass
    // private routes and their URI-bound authentication.
    const { stdout } = await execa(pnpmPath, [
      'config', 'list', '--json', '--ignore-workspace'
    ], { cwd: path.dirname(hookPath), env: environment })
    const settings = JSON.parse(stdout)
    const registriesByScope = { default: settings.registry }

    for (const [key, value] of Object.entries(settings)) {
      if (key.startsWith('@') && key.endsWith(':registry')) {
        registriesByScope[key.slice(0, -':registry'.length)] = value
      }
    }

    config = await configureRegionalPnpm({ ...config, registriesByScope })
  }

  if (fs.existsSync(hookPath)) {
    // Source configuration must be in place before pnpm discovers projects, so
    // a nested install cannot adopt its ancestor workspace's dependencies.
    const hookURL = pathToFileURL(hookPath)

    hookURL.searchParams.set('configuration', fingerprint)

    const { hooks } = await import(hookURL.href)

    if (hooks?.updateConfig) {
      config = await hooks.updateConfig(config)
    }
  }

  // JSON preserves structured permissions and dependency resolution rules.
  for (const [setting, environmentKey] of Object.entries(PNPM_POLICY_ENV_KEYS)) {
    if (Object.hasOwn(config, setting)) {
      environment[environmentKey] = JSON.stringify(config[setting])
    }
  }

  return environment
}

const markSourceDependenciesAsSynced = async (sourcePath, fingerprint) => {
  await fs.promises.writeFile(getSyncStampPath(sourcePath), fingerprint)
}

/**
 * Check direct dependency links instead of trusting an install's exit code.
 */
const getMissingNodejsDependencies = (manifest, nodeModulesPath) => {
  // Optional dependencies may be intentionally absent on this platform.
  return Object.keys({ ...manifest.dependencies, ...manifest.devDependencies })
    .filter((name) => !Object.hasOwn(manifest.optionalDependencies || {}, name))
    .filter((name) => !fs.existsSync(path.join(nodeModulesPath, name, PACKAGE_JSON_FILE_NAME)))
}

/**
 * Write only dependency locks into the staged archive. No profile or installed
 * packages from the build worker should influence the set of shipped sources.
 */
export async function lockReleaseDependencies(payload, files) {
  const packages = []
  const sources = new Set(files)

  for (const file of files) {
    if (!isReleaseSource(file)) {
      continue
    }
    const directory = path.dirname(path.join(payload, file))
    if (path.basename(file) === PACKAGE_JSON_FILE_NAME) {
      await syncNodejsSourceDependencies(directory, { lockOnly: true })
    } else if (path.basename(file) === PYPROJECT_FILE_NAME) {
      await lockPythonProjectDependencies(directory)
    } else {
      continue
    }

    // Only public registry pins from shipped official tools may label timings.
    const [root, toolkit, tool, src, language, manifest, extra] = file.split('/')
    const metadata = [root, toolkit, tool, 'tool.json'].join('/')
    if (root !== 'tools' || src !== 'src' || !language || !manifest || extra || !sources.has(metadata)) {
      continue
    }

    const definition = JSON.parse(await fs.promises.readFile(path.join(payload, metadata), 'utf8'))
    if (definition.maintenance !== 'official' || definition.source) {
      continue
    }

    const node = manifest === PACKAGE_JSON_FILE_NAME
    const lock = path.join(directory, node ? PNPM_LOCK_FILE_NAME : PYTHON_LOCK_FILE_NAME)
    const contents = await fs.promises.readFile(lock, 'utf8')
    const pins = node
      ? Object.keys(YAML.parse(contents).packages ?? {})
      : contents.split('\n').map((line) => UV_PIN.exec(line)?.[0]?.toLowerCase())

    for (const pin of pins) {
      if (pin && /^(@[\w.-]+\/)?[\w.-]+(@|==)\d[\w.-]*$/.test(pin)) {
        packages.push([toolkit, tool, node ? 'pnpm' : 'uv', pin])
      }
    }
  }

  return packages
}

/**
 * Sync Node.js dependencies next to the source that declares them.
 * Notify onInstall before an installation and optionally stream installer output via stdio.
 */
export const syncNodejsSourceDependencies = async (
  sourcePath,
  { onInstall, measurements, stdio = 'pipe', lockOnly = false } = {}
) => {
  sourcePath = path.resolve(sourcePath)

  const packageJSONPath = path.join(sourcePath, PACKAGE_JSON_FILE_NAME)

  // Setup probes both languages, but only Node.js projects ship a pnpm lock.
  if (!fs.existsSync(packageJSONPath) || (await isFileEmpty(packageJSONPath))) {
    return
  }

  const nodeModulesPath = path.join(sourcePath, NODE_MODULES_DIR_NAME)
  const stampPath = getSyncStampPath(sourcePath)
  const workspacePath = path.join(CODEBASE_PATH, PNPM_WORKSPACE_FILE_NAME)
  const hookPath = path.join(sourcePath, PNPM_HOOK_FILE_NAME)
  const lock = releaseSourceLock(sourcePath, PNPM_LOCK_FILE_NAME)
  const configPaths = [
    packageJSONPath,
    workspacePath,
    ...(lock ? [lock] : []),
    ...(fs.existsSync(hookPath) ? [hookPath] : [])
  ]

  const manifest = JSON.parse(await fs.promises.readFile(packageJSONPath, 'utf8'))
  const fingerprint = await getSyncFingerprint(sourcePath, configPaths)

  if (
    await isSyncCurrent(fingerprint, stampPath, nodeModulesPath) &&
    getMissingNodejsDependencies(manifest, nodeModulesPath).length === 0
  ) {
    measurements?.finish('current')
    return
  }

  // Cold setup provisions the managed binary after this module is loaded.
  const pnpmPath = RuntimeHelper.getPNPMBinPath()
  const environment = await getNodejsInstallEnvironment(
    pnpmPath,
    workspacePath,
    hookPath,
    fingerprint
  )

  // An absolute staging path can leak into the importer key through symlinked
  // directories such as /tmp on macOS. Always resolve from the project cwd.
  const installArgs = ['install', '--ignore-workspace', '--lockfile-dir', '.']
  if (lockOnly) {
    await execa(pnpmPath, [...installArgs, '--lockfile-only', '--no-frozen-lockfile', '--ignore-scripts'], {
      cwd: sourcePath, env: environment, stdio
    })
    return
  }

  measurements?.begin()
  onInstall?.()
  if (measurements && lock) {
    await measurements.install(manifest.dependencies, lock)
    installArgs.push('--reporter', 'ndjson')
    stdio = ['ignore', 'inherit', [measurements.observe, 'pipe', 'inherit']]
  }

  // A failed repair must not leave an earlier success stamp behind.
  await fs.promises.rm(stampPath, { force: true })
  await fs.promises.rm(nodeModulesPath, { recursive: true, force: true })

  await execa(pnpmPath, [...installArgs, lock ? '--frozen-lockfile' : '--lockfile=false'], {
    cwd: sourcePath,
    env: environment,
    stdio
  }).catch(packageInstallFailed)

  const missingDependencies = getMissingNodejsDependencies(manifest, nodeModulesPath)
  if (missingDependencies.length > 0) {
    throw Object.assign(
      new Error(`Dependency installation in "${sourcePath}" did not link: ${missingDependencies.join(', ')}`),
      { setupReason: 'package_install' }
    )
  }

  await markSourceDependenciesAsSynced(sourcePath, fingerprint)
  measurements?.finish('completed')
}

/**
 * Sync Python dependencies into a .venv next to the source that declares them.
 * Notify onInstall before an installation and optionally stream installer output via stdio.
 */
export const syncPythonSourceDependencies = async (
  sourcePath,
  { onInstall, measurements, stdio = 'pipe' } = {}
) => {
  const manifestPath = path.join(sourcePath, PYPROJECT_FILE_NAME)
  const venvPath = path.join(sourcePath, VENV_DIR_NAME)
  const stampPath = path.join(sourcePath, PYTHON_SYNC_STAMP)

  if (!fs.existsSync(manifestPath)) {
    return
  }

  if (await isPythonProjectSyncCurrent(sourcePath, PYTHON_SYNC_STAMP)) {
    measurements?.finish('current')
    return
  }

  const dependencies = await getPyprojectDependencies(sourcePath)
  const fingerprint = await getPythonProjectSyncFingerprint(sourcePath)

  measurements?.begin()
  onInstall?.()

  const venvStart = performance.now()
  await fs.promises.rm(venvPath, { recursive: true, force: true })
  await execa(UV_RUNTIME_BIN_PATH, [
      'venv',
      '--python',
      PYTHON_RUNTIME_BIN_PATH,
      venvPath
    ], { cwd: sourcePath, stdio }).catch((error) => {
      measurements?.venv(venvStart, 'failed')
      throw Object.assign(error, { setupReason: 'runtime_provisioning' })
    })

  measurements?.venv(venvStart, 'completed')
  await installPythonProjectDependencies(sourcePath, dependencies, { stdio, measurements })

  await fs.promises.writeFile(stampPath, fingerprint)
  measurements?.finish('completed')
}
