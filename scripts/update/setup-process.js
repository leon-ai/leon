import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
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

/**
 * Run one candidate setup stage with the same timeout and progress handling.
 * @param {{node: string, root: string}} runtime
 * @param {string} script
 * @param {NodeJS.ProcessEnv} environment
 * @param {(detail: string) => void} [onDetail]
 */
export async function runSetupProcess(runtime, script, environment, onDetail) {
  const child = spawn(runtime.node, [script], { cwd: runtime.root,
    env: { ...environment, LEON_SETUP_PROGRESS: 'json' },
    stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true })
  const lines = createInterface({ input: child.stdout })
  lines.on('line', (line) => {
    try {
      const event = JSON.parse(line)
      if (event.kind === 'leon:setup' && event.label) {
        onDetail?.(String(event.label))
      }
    } catch {
      // Ordinary subprocess output belongs in host logs, not public receipts.
    }
    console.log(line)
  })
  try {
    await waitForSetup(child)
  } catch (cause) {
    throw new Error('I could not prepare the new runtime. Open my server logs for details.', { cause })
  } finally {
    lines.close()
  }
}
