import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

import { execa } from 'execa'

import type { ToolRuntimeResult } from '@sdk/tool-runtime-types'
import { isFilePanelPath } from '../../../action-contract'
import { getFrontWindow, isVisibleWindow, isWindowId, parseJsonRecord } from '../../../utils'
import { COMPUTER_USE_OPEN_APP_POLL_INTERVAL_MS } from '../../../constants'

const FILE_MANAGER = 'org.freedesktop.FileManager1'
const FILE_MANAGER_PATH = '/org/freedesktop/FileManager1'
const DESKTOP_PORTAL = 'org.freedesktop.portal.Desktop'
const REQUEST_ROOT = '/org/freedesktop/portal/desktop/request/'
const REQUEST_TIMEOUT_MS = 750
const CALL_TIMEOUT_MS = 3_000
const VERIFY_TIMEOUT_MS = 2_000

/**
 * A file chooser can be hosted by a separate process. Both the desktop
 * portal and the file manager export the same pending request under the
 * initiating application's unique bus name. Never infer it from a title.
 */
export async function hasPortalRequest(
  ownerPid: number,
  dialogPid: number | undefined,
  signal?: AbortSignal
): Promise<boolean> {
  const options = { timeout: REQUEST_TIMEOUT_MS, ...(signal ? { cancelSignal: signal } : {}) }
  const requests = async (service: string): Promise<string[]> => {
    const response = await execa('busctl', [
      '--user', '--auto-start=no', '--list', 'tree', service
    ], options)
    return response.stdout.split('\n').filter((path) =>
      path.startsWith(REQUEST_ROOT) && path.slice(REQUEST_ROOT.length).includes('/')
    )
  }
  const pending = await requests(DESKTOP_PORTAL)
  if (!pending.length) {
    return false
  }

  const list = await execa('busctl', ['--user', '--json=short', 'list'], options)
  const connections = JSON.parse(list.stdout) as Array<{ name: string, pid: number }>
  const senders = connections.filter((entry) => entry.pid === ownerPid && entry.name.startsWith(':'))
    .map((entry) => entry.name.slice(1).replaceAll('.', '_'))
  const owned = pending.filter((path) => senders.some((sender) =>
    path.startsWith(REQUEST_ROOT + sender + '/')
  ))
  // The request can precede the file manager's first frame. It can
  // extend a wait, but it cannot establish a destination by itself.
  if (dialogPid === undefined) {
    return owned.length > 0
  }
  if (!owned.length || !connections.some((entry) => entry.name === FILE_MANAGER && entry.pid === dialogPid)) {
    return false
  }

  const dialogs = await requests(FILE_MANAGER)
  const [request] = dialogs
  return dialogs.length === 1 && !!request && owned.includes(request)
}

/**
 * Ask the session file manager to show a directory. Opening an existing
 * tab may leave the process alive indefinitely, so check its location list.
 */
export async function openLinuxFolder(folder: unknown, signal?: AbortSignal): Promise<ToolRuntimeResult> {
  if (process.platform !== 'linux' || !isFilePanelPath(folder)) {
    throw new Error('I need an absolute Linux folder path or one beginning with ~/.')
  }

  const path = folder.startsWith('~/') ? resolve(homedir(), folder.slice(2)) : resolve(folder)
  if (!(await stat(path)).isDirectory()) {
    throw new Error('I can only open a directory with folder_path.')
  }

  const uri = pathToFileURL(path).href
  const options = { timeout: CALL_TIMEOUT_MS, ...(signal ? { cancelSignal: signal } : {}) }
  const service = [FILE_MANAGER, FILE_MANAGER_PATH, FILE_MANAGER]

  await execa('busctl', [
    '--user', 'call', ...service, 'ShowFolders', 'ass', '1', uri, ''
  ], options)

  // OpenLocations is optional. A successful handoff is still meaningful
  // when the file manager cannot confirm it. Never launch a second copy.
  const deadline = performance.now() + VERIFY_TIMEOUT_MS
  let verified = false
  do {
    const response = await execa('busctl', [
      '--user', '--auto-start=no', '--json=short', 'get-property', ...service, 'OpenLocations'
    ], { ...options, reject: false })
    signal?.throwIfAborted()
    const locations = parseJsonRecord(response.stdout)?.['data']

    if (!Array.isArray(locations)) {
      break
    }
    if (locations.includes(uri)) {
      verified = true
      break
    }
    await delay(COMPUTER_USE_OPEN_APP_POLL_INTERVAL_MS, undefined, { signal })
  } while (performance.now() < deadline)

  return {
    success: true,
    message: verified ? 'I verified the folder is open.' : 'I requested the folder but could not verify its location.',
    output: { result: { folder_path: path, open_requested: true, location_verified: verified } }
  }
}

/**
 * GTK can delegate a file panel to another process. Only observe a
 * unique foreground candidate with a matching pending portal request.
 */
export async function findGnomeFileChooser(
  owner: Record<string, unknown>,
  windows: Record<string, unknown>[],
  previousIds?: Set<unknown>,
  signal?: AbortSignal
): Promise<{ pid: number, window_id: number } | undefined> {
  const visible = windows.filter(isVisibleWindow)
  const front = getFrontWindow(visible)
  const pid = front?.['pid']
  const windowId = front?.['window_id']
  if (!isWindowId(pid) || !isWindowId(windowId) || pid === owner['pid'] ||
      !isWindowId(owner['pid']) || !isWindowId(owner['window_id']) ||
      previousIds?.has(windowId)) {
    return
  }

  const candidates = visible.filter((item) =>
    item['pid'] === pid && !previousIds?.has(item['window_id'])
  )
  if (candidates.length !== 1 || !await hasPortalRequest(owner['pid'], pid, signal).catch(() => false)) {
    return
  }

  return { pid, window_id: windowId }
}
