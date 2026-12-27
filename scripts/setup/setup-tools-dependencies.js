import fs from 'node:fs'
import path from 'node:path'

import { PROFILE_TOOLS_PATH, TOOLS_PATH } from '@/constants'
import { isCatalogInstalled } from '@/core/catalog/activation'

import { dependencyMeasurements } from './dependency-measurements'
import { createSetupStatus } from './setup-status'
import { SetupUI } from './setup-ui'
import {
  syncNodejsSourceDependencies,
  syncPythonSourceDependencies
} from './sync-source-dependencies'

const NODEJS_SOURCE_PATH = path.join('src', 'nodejs')
const PYTHON_SOURCE_PATH = path.join('src', 'python')

const getTools = async (toolsPath) => {
  if (!fs.existsSync(toolsPath)) {
    return []
  }

  const toolkitEntries = await fs.promises.readdir(toolsPath, {
    withFileTypes: true
  })
  const tools = []

  for (const toolkitEntry of toolkitEntries) {
    if (!toolkitEntry.isDirectory()) {
      continue
    }

    const toolkitPath = path.join(toolsPath, toolkitEntry.name)
    const toolEntries = await fs.promises.readdir(toolkitPath, {
      withFileTypes: true
    })

    for (const toolEntry of toolEntries) {
      if (!toolEntry.isDirectory()) {
        continue
      }

      const toolPath = path.join(toolkitPath, toolEntry.name)
      if (!fs.existsSync(path.join(toolPath, 'tool.json'))) {
        continue
      }

      const manifest = JSON.parse(await fs.promises.readFile(path.join(toolPath, 'tool.json'), 'utf8'))
      if (manifest.source || toolsPath === TOOLS_PATH && !isCatalogInstalled(manifest.distribution,
        path.join(PROFILE_TOOLS_PATH, toolkitEntry.name, toolEntry.name))) {
        continue
      }
      const publicId = toolsPath === TOOLS_PATH && manifest.maintenance === 'official'
        ? [toolkitEntry.name, toolEntry.name].join('.')
        : undefined
      tools.push({ toolPath, name: manifest.name || toolEntry.name, publicId })
    }
  }

  return tools
}

/**
 * Sync tool dependencies next to each tool source folder.
 * @param {(label: string) => void} [onProgress]
 * @param {{staging?: boolean, measure?: boolean}} [options]
 */
export default async function setupToolsDependencies(onProgress, { staging = false, measure = false } = {}) {
  const status = createSetupStatus('Setting up tool dependencies...').start()

  try {
    const tools = [
      ...(await getTools(TOOLS_PATH)),
      ...(staging ? [] : await getTools(PROFILE_TOOLS_PATH))
    ]

    for (const [index, { toolPath, name, publicId }] of tools.entries()) {
      const label = `${name} tool (${index + 1}/${tools.length})`
      const progress = `Tool dependencies: ${label}`
      const getInstallOptions = (language, manager) => ({
        measurements: measure && publicId ? dependencyMeasurements(publicId, manager) : undefined,
        // Preserve live installer output while keeping stderr available for diagnosis.
        stdio: ['ignore', 'inherit', ['pipe', 'inherit']],
        onInstall() {
          // Installer output owns the terminal while downloads and builds run.
          onProgress?.(`Installing ${language} dependencies for ${label}`)
          status.pause()
          SetupUI.aside(`${progress} (installing ${language} dependencies...)`)
        }
      })

      onProgress?.(`Checking ${label}`)
      status.text = `${progress} (checking...)`
      status.start()

      for (const sourceFolder of [NODEJS_SOURCE_PATH, PYTHON_SOURCE_PATH]) {
        const sourcePath = path.join(toolPath, sourceFolder)

        // A Node.js wrapper may depend on a Python CLI; manifests determine what to install.
        for (const [sync, language, manager] of [
          [syncNodejsSourceDependencies, 'Node.js', 'pnpm'],
          [syncPythonSourceDependencies, 'Python', 'uv']
        ]) {
          const options = getInstallOptions(language, manager)

          try {
            await sync(sourcePath, options)
          } catch (error) {
            options.measurements?.finish('failed')
            throw error
          }
        }
      }
    }

    status.succeed('Tool dependencies: ready')
  } catch (e) {
    status.fail('Failed to set up tool dependencies')
    throw e
  }
}
