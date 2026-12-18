import fs from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

import { FileDownloader } from '../../server/dist/bridges/runtime/nodejs/file-downloader.js'
import { currentRuntime, installRuntimeArchive, activateRuntime, runtimeEnvironment, writeRuntimeJSON, acquireRuntimeLock } from '../distribution/runtime.js'
import { runSetupProcess } from './setup-process.js'
import { recordUpdateProgress, finishUpdateProgress } from './progress.js'
import { UpdatePhase } from '../../bridges/runtime/contracts/update-status.js'

const PROGRESS_INTERVAL_MS = 250

/**
 * Applies an exact reviewed asset while the server is stopped. A failed extraction or
 * migration never selects the candidate; executable files stay version-local.
 */
export async function runRuntimeUpdate(statePath) {
  const job = JSON.parse(await fs.readFile(statePath, 'utf8'))
  const release = await acquireRuntimeLock(`${statePath}.lock`)
  let activated = false
  try {
    if (job.kind !== 'runtime' || job.phase !== UpdatePhase.Scheduled ||
      (await currentRuntime(job.installation)).manifest.version !== job.expectedVersion) {
      throw new Error('My installed runtime changed. Check for updates again.')
    }
    job.phase = UpdatePhase.Installing
    await writeRuntimeJSON(statePath, job)
    let lastProgressAt = 0
    let writing = Promise.resolve()
    let writeError
    const runtime = await installRuntimeArchive({ installation: job.installation, asset: job.asset,
      download: FileDownloader.downloadFile.bind(FileDownloader),
      onProgress(progress) {
        if (Date.now() - lastProgressAt < PROGRESS_INTERVAL_MS && progress.downloadedBytes !== progress.totalBytes) {
          return
        }
        lastProgressAt = Date.now()
        job.progress = { phase: 'downloading', downloadedBytes: progress.downloadedBytes, totalBytes: progress.totalBytes }
        const snapshot = { ...job }
        writing = writing.then(() => writeRuntimeJSON(statePath, snapshot)).catch((error) => {
          writeError = error
        })
      } })
    await writing
    if (writeError) {
      throw writeError
    }
    recordUpdateProgress(job, 'preparing')
    await writeRuntimeJSON(statePath, job)
    const environment = runtimeEnvironment(runtime, job.installation, { ...process.env, LEON_PROFILE: job.profile })
    await runSetupProcess(runtime, runtime.setup, environment, (detail) => {
      recordUpdateProgress(job, 'preparing', { detail })
      const snapshot = structuredClone(job)
      writing = writing.then(() => writeRuntimeJSON(statePath, snapshot)).catch((error) => {
        writeError = error
      })
    })
    await writing
    if (writeError) {
      throw writeError
    }
    await activateRuntime(job.installation, job.version)
    activated = true
    job.phase = UpdatePhase.Restarting
    recordUpdateProgress(job, 'restarting')
    await writeRuntimeJSON(statePath, job)
  } catch (error) {
    if (activated) {
      await activateRuntime(job.installation, job.expectedVersion)
    }
    job.phase = UpdatePhase.Failed
    finishUpdateProgress(job)
    job.error = error instanceof Error ? error.message : String(error)
    await writeRuntimeJSON(statePath, job)
    throw error
  } finally {
    await release()
  }
}

if (process.argv[1] && await fs.realpath(process.argv[1]) === await fs.realpath(fileURLToPath(import.meta.url))) {
  runRuntimeUpdate(process.argv[2]).catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
}
