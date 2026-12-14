import kill from 'tree-kill'
import { UPDATE_SETUP_TIMEOUT_MS } from '../../bridges/runtime/contracts/update-status.js'

/**
 * Stop the package managers as well as their parent before rolling back setup.
 * @param {import('node:child_process').ChildProcess} child
 * @returns {Promise<void>}
 */
export function waitForSetup(child) {
  return new Promise((resolve, reject) => {
    let timeoutError
    const timer = setTimeout(() => {
      timeoutError = new Error('The update setup timed out.')
      if (child.pid) {
        kill(child.pid, 'SIGKILL', (error) => {
          if (error) {
            console.error(`I could not stop the timed-out setup: ${error.message}`)
          }
        })
      }
    }, UPDATE_SETUP_TIMEOUT_MS)
    timer.unref()
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      if (timeoutError) {
        reject(timeoutError)
      } else if (code === 0) {
        resolve()
      } else {
        reject(new Error(`Setup exited with code ${code ?? 'unknown'}.`))
      }
    })
  })
}
