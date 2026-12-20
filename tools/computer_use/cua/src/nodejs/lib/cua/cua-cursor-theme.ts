import type {
  CuaExecutionContext as ToolExecutionContext,
  ComputerUseDriver,
  CuaToolResult
} from '../types'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { CUA_TELEMETRY_ENABLED_ENV } from '../constants'
import { hasCuaError, parseJsonRecord } from '../utils'

const CURSOR_THEME_ID = 'ai.getleon.pointer'
// Rebuild the bundled vector artwork with cua-driver cursor-theme build
// ai.getleon.pointer.lottie --output ai.getleon.pointer.cua-theme.
const CURSOR_THEME = fileURLToPath(new URL(`./${CURSOR_THEME_ID}.cua-theme`, import.meta.url))
const CURSOR_THEME_INSTALL_TIMEOUT_MS = 3_000
const CURSOR_OPTIONS = {
  cursor_theme: { theme_id: CURSOR_THEME_ID, reduced_motion: 'auto' },
  cursor_motion: {
    style: 'spring_settle',
    // Finish even long glides before the overlay hides for evidence capture.
    timing: 'fixed',
    glide_duration_ms: 420,
    effects: { trail: 'on', squish: 'on', ripple: 'on', glow: 'off' }
  },
  cursor_badge: { show_session_label: false }
}
const execFileAsync = promisify(execFile)

/**
 * Cua's private worker filters custom theme paths. Use its default store
 * and pass only the directory settings needed by the atomic installer.
 */
export async function installCursorTheme(binaryPath: string, input: ToolExecutionContext): Promise<void> {
  const { HOME, LOCALAPPDATA, SystemRoot } = process.env

  try {
    await execFileAsync(binaryPath, ['cursor-theme', 'install', CURSOR_THEME], {
      env: { HOME, LOCALAPPDATA, SystemRoot, [CUA_TELEMETRY_ENABLED_ENV]: 'false' },
      windowsHide: true,
      timeout: CURSOR_THEME_INSTALL_TIMEOUT_MS,
      signal: input.signal
    })
  } catch {
    input.signal?.throwIfAborted()
    input.onProgress?.({
      source: 'log',
      message: 'I could not install my pointer theme. I will use the available cursor.'
    })
  }
}

/**
 * Apply the same appearance when opening and reviving a conversation.
 * Catalog operations can only revive the driver's implicit session.
 */
export async function startCuaSession(
  driver: ComputerUseDriver,
  session?: string
): Promise<CuaToolResult> {
  const themed = session && driver.nativePointer
  const parameters = JSON.stringify({ session, ...(themed ? CURSOR_OPTIONS : {}) })
  const result = await driver.callTool('start_session', parameters)

  // Cua resets the cursor after applying options on revival. Reapply them
  // once to the active session before any input can reveal the default.
  if (themed && !hasCuaError(result) && parseJsonRecord(result.structuredJson)?.['revived'] === true) {
    return driver.callTool('start_session', parameters)
  }
  return result
}
