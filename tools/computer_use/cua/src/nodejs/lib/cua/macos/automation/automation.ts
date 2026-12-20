import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const AUTOMATION_TIMEOUT_MS = 1_500

// Shared JavaScript for Automation prelude. A missing AX attribute is a
// missing observation, so callers must verify it before sending input.
export const MACOS_ACCESSIBILITY = `
ObjC.import('AppKit')
ObjC.import('ApplicationServices')
function read(element, attribute) {
  const result = Ref()
  if ($.AXUIElementCopyAttributeValue(element, $(attribute), result) !== 0) return null
  return ObjC.castRefToObject(result[0])
}
`

/** Run a fixed macOS script with separate arguments and an optional private payload. */
export async function runAutomationScript(
  source: string,
  args: string[],
  signal?: AbortSignal,
  { timeout = AUTOMATION_TIMEOUT_MS, input }: { timeout?: number, input?: string } = {}
): Promise<string> {
  const execution = execFileAsync('/usr/bin/osascript', [
    '-l', 'JavaScript', '-e', source, ...args
  ], { signal, timeout })
  if (input !== undefined) {
    // A refused edit can close the pipe before the payload is consumed.
    execution.child.stdin?.on('error', () => execution.child.kill())
    execution.child.stdin?.end(input)
  }
  return (await execution).stdout.trim()
}
