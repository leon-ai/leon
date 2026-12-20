import { createSatelliteExecutor } from '@/core/satellite/satellite-executor'
import type {
  DesktopExecutionCommand,
  DesktopExecutionEvent
} from '@/core/satellite/desktop-satellite-execution'

const EXECUTION_IDLE_MS = 60_000
const IDLE_RECHECK_MS = 5_000
let executor: ReturnType<typeof createSatelliteExecutor> | undefined
let idleTimer: NodeJS.Timeout | undefined
let stopping = false

function send(event: DesktopExecutionEvent): void {
  if (process.connected) {
    process.send?.(event, () => {})
  }
}

function scheduleIdleCheck(waitMs = EXECUTION_IDLE_MS): void {
  if (stopping) {
    return
  }

  clearTimeout(idleTimer)
  idleTimer = setTimeout(() => {
    if (executor?.isIdle()) {
      send({ type: 'idle' })
      return
    }

    // Tool workers can retain resources beyond the invocation that created them.
    scheduleIdleCheck(IDLE_RECHECK_MS)
  }, waitMs).unref()
}

async function stop(): Promise<void> {
  if (stopping) {
    return
  }
  stopping = true
  clearTimeout(idleTimer)

  await executor?.close()
  process.exit(0)
}

process.title = 'leon-device-run'
process.once('disconnect', () => void stop())
process.on('message', (command: DesktopExecutionCommand) => {
  if (stopping) {
    return
  }

  switch (command.type) {
    case 'initialize':
      executor ??= createSatelliteExecutor({
        localProfile: command.localProfile,
        manifest: command.manifest,
        onProgress: (payload) => send({ type: 'progress', payload }),
        onResult: (payload) => send({ type: 'result', payload })
      })
      scheduleIdleCheck()
      break
    case 'invoke':
      void executor?.invoke(command.invocation).finally(scheduleIdleCheck)
      break
    case 'cancel':
      executor?.cancel(command.cancellation)
      break
  }
})
