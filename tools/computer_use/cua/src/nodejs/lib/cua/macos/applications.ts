import type { ComputerUseDriver, CuaToolResult } from '../../types'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { findApplicationPaths } from './automation/application-names'
import { readMenuPaths } from './automation/menu-paths'
import { localizeFolderTitle } from './automation/folder-title'
import { readNewDocumentButton } from './automation/new-document'
import { waitForTableRows } from './automation/table-rows'
import { readSavedDocument } from './automation/saved-document'
import { readSheetFocus, replaceSheetValue } from './automation/sheet-focus'
import { popoverTimes } from './automation/popover-time'

const MACOS_OPEN_PATH = '/usr/bin/open'
const MACOS_OPEN_TIMEOUT_MS = 5_000
const CUA_PERMISSION_HOST_BUNDLE_IDS = new Set(['com.trycua.driver', 'com.trycua.driver.local'])
const execFileAsync = promisify(execFile)

/**
 * Apply the same permission-host exclusion to activation and launch.
 */
export function assertOpenableBundle(bundleId: string): void {
  if (bundleId.startsWith('-') || CUA_PERMISSION_HOST_BUNDLE_IDS.has(bundleId.toLowerCase())) {
    throw new Error('This application cannot be opened through computer use.')
  }
}

/**
 * Asks LaunchServices to open or activate one registered app.
 */
async function openRegisteredApplication(bundleId: string, signal?: AbortSignal): Promise<void> {
  assertOpenableBundle(bundleId)

  // LaunchServices reuses a running instance by default. Passing only a
  // registered bundle ID keeps file, URL and process arguments out of this path.
  await execFileAsync(MACOS_OPEN_PATH, ['-b', bundleId], { signal, timeout: MACOS_OPEN_TIMEOUT_MS })
}

/**
 * Only the macOS adapter provides LaunchServices and AppKit actions.
 */
export function attachMacActions(driver: ComputerUseDriver): void {
  if (driver.nativePointer) {
    // Desktop hovers and scrolls bypass the macOS agent cursor. Untargeted
    // moves address only the overlay. Never forward the input's scope.
    driver.moveAgentPointer = (session, x, y): Promise<CuaToolResult> => {
      return driver.callTool('move_cursor', JSON.stringify({ session, x, y }))
    }
  }
  driver.findApplicationPaths = findApplicationPaths
  driver.openRegisteredApplication = openRegisteredApplication
  driver.readSavedDocument = readSavedDocument
  driver.popoverTimes = popoverTimes
  driver.readSheetFocus = readSheetFocus
  driver.replaceSheetValue = replaceSheetValue
  driver.localizeFolderTitle = localizeFolderTitle
  driver.readNewDocumentButton = readNewDocumentButton
  driver.readMenuPaths = readMenuPaths
  driver.waitForTableRows = waitForTableRows
}
