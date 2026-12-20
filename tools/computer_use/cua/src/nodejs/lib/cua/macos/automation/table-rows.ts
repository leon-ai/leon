import { COMPUTER_USE_DIALOG_POLL_INTERVAL_MS, COMPUTER_USE_WINDOW_MAX_ELEMENTS } from '../../../constants'
import { MACOS_ACCESSIBILITY, runAutomationScript } from './automation'

// Only sample row counts in a single-window app. A fresh Cua observation
// of the requested window still supplies the actual values and sort order.
const MACOS_TABLE_ROWS = `${MACOS_ACCESSIBILITY}
function run([processId, timeout]) {
  const app = $.AXUIElementCreateApplication(Number(processId))
  const end = Date.now() + Number(timeout)
  const windows = read(app, 'AXWindows')
  if (!windows || Number(windows.count) !== 1) return
  const queue = [windows.objectAtIndex(0)]
  for (let index = 0; index < queue.length && Date.now() < end; index++) {
    const element = queue[index]
    const role = ObjC.unwrap(read(element, 'AXRole'))
    if (role === 'AXTable' || role === 'AXOutline') {
      const count = Ref()
      while (Date.now() < end) {
        if ($.AXUIElementGetAttributeValueCount(element, $('AXRows'), count) !== 0) return
        if (Number(count[0]) > 0) return 'ready'
        delay(${COMPUTER_USE_DIALOG_POLL_INTERVAL_MS / 1_000})
      }
      return
    }
    const children = read(element, 'AXChildren')
    if (!children) continue
    for (let i = 0; i < children.count && queue.length < ${COMPUTER_USE_WINDOW_MAX_ELEMENTS}; i++) {
      queue.push(children.objectAtIndex(i))
    }
  }
}
`

/** Avoid repeated tree captures when the platform exposes table readiness. */
export async function waitForTableRows(pid: number, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
  const output = await runAutomationScript(MACOS_TABLE_ROWS, [String(pid), String(timeoutMs)], signal, { timeout: timeoutMs })
  return output === 'ready'
}
