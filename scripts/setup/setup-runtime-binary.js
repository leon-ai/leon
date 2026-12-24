import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'

import { FileHelper } from '@/helpers/file-helper'
import { SystemHelper } from '@/helpers/system-helper'

import { runtimeChecksum, stageRuntimeBinary } from '../runtime/binaries.js'
import { createSetupStatus } from './setup-status'

const LOCKED_PATH_ERROR_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])

function readManifest(manifestPath) {
  if (!fs.existsSync(manifestPath)) {
    return null
  }

  try {
    return JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  } catch {
    return null
  }
}

/**
 * Require a pinned digest for the selected platform and, if needed, asset variant.
 */
export function readRuntimeChecksum(versionsPath, platform, variant = undefined) {
  const versions = JSON.parse(fs.readFileSync(versionsPath, 'utf8'))
  return runtimeChecksum(versions, platform, variant)
}

/**
 * Install a portable runtime into Leon's managed `bin/` directory from either
 * an archive asset or a direct executable download.
 */
export async function setupRuntimeBinary({
  name,
  version,
  basePath,
  manifestPath,
  executable,
  downloadURL,
  versionsPath,
  signal,
  archiveFileName = null
}) {
  const status = createSetupStatus(`Downloading and setting up ${name}...`).start()
  const manifest = readManifest(manifestPath)

  if (manifest?.version === version && fs.existsSync(path.join(basePath, executable))) {
    status.succeed(`${name}: ${version}`)

    return
  }

  const relative = (filename) => {
    const value = path.relative(basePath, filename)
    assert(!value.startsWith('..') && !path.isAbsolute(value), 'Runtime files must stay within their installation')

    return value
  }
  let staging
  let preserveBackup = false

  try {
    const { cpuArchitecture } = SystemHelper.getInformation()
    const platform = SystemHelper.getBinariesFolderName(cpuArchitecture)
    const sha256 = readRuntimeChecksum(versionsPath, platform)

    await fs.promises.mkdir(path.dirname(basePath), { recursive: true })
    // Keep downloads and extraction beside the live runtime. A failed download
    // must leave the executable available to both the server and its recovery worker.
    staging = await fs.promises.mkdtemp(path.join(path.dirname(basePath), `.${path.basename(basePath)}-`))
    const backup = path.join(staging, 'previous')
    status.pause()

    const candidate = await stageRuntimeBinary({
      staging, downloadURL, archiveFileName, executable, sha256,
      download: FileHelper.downloadFile.bind(FileHelper),
      signal, cliProgress: !signal,
      onDownloaded() {
        status.text = archiveFileName ? `Installing ${name}...` : `Finalizing ${name}...`
        status.start()
      }
    })

    const versions = path.join(basePath, 'versions.json')
    if (fs.existsSync(versions)) {
      await fs.promises.copyFile(versions, path.join(candidate, 'versions.json'))
    }
    await FileHelper.createManifestFile(path.join(candidate, relative(manifestPath)), name.toLowerCase(), version, {
      os: SystemHelper.getInformation().type,
      architecture: SystemHelper.getInformation().cpuArchitecture
    })

    const previous = fs.existsSync(basePath)
    if (previous) {
      await fs.promises.rename(basePath, backup)
      preserveBackup = true
    }
    try {
      await fs.promises.rename(candidate, basePath)
      preserveBackup = false
    } catch (error) {
      if (previous) {
        await fs.promises.rename(backup, basePath)
        preserveBackup = false
      }
      throw error
    }

    status.succeed(`${name}: ${version}`)
  } catch (error) {
    status.fail(`Failed to set up ${name}`)

    throw Object.assign(new Error(`Failed to set up ${name}: ${error}`, { cause: error }), {
      setupReason: 'runtime_provisioning'
    })
  } finally {
    if (staging && !preserveBackup) {
      // Windows can retain a running executable in the old directory until its
      // installer exits. A locked backup must not turn a valid install into failure.
      await fs.promises.rm(staging, { recursive: true, force: true }).catch((error) => {
        if (!LOCKED_PATH_ERROR_CODES.has(error.code)) {
          throw error
        }
      })
    }
  }
}
