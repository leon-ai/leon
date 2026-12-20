import type { CuaToolResult } from '../../../types'
import { execa } from 'execa'

import { asRecord, getFrontWindow, hasText, isVisibleWindow, isWindowId } from '../../../utils'

const CONTROL_TIMEOUT_MS = 3_000
const SELECTION_SETTLE_MS = 200

// The SDK can return a process-wide AT-SPI walk when an app has multiple
// top-levels. A native window ID is not an AT-SPI ordinal. Resolve the
// focused frame again for every operation and never export a reusable ID.
const GNOME_CONTROLS = `
const A = imports.gi.Atspi
const input = new imports.gi.Gio.DataInputStream({
  base_stream: new imports.gi.GioUnix.InputStream({ fd: 0 })
})
const { pid, title, width, height, click } = JSON.parse(input.read_line_utf8(null)[0])
const MAX_NODES = 2_000
const MAX_DEPTH = 64
const actions = new Set(['click', 'clickAncestor', 'press'])
A.init()
A.set_timeout(500, 500)

function children(node) {
  const count = node.get_child_count()
  if (count < 0 || count > MAX_NODES) {
    throw new Error('Incomplete accessibility tree')
  }
  return Array.from({ length: count }, (_, i) => node.get_child_at_index(i))
}

function matchesFrame(frame) {
  if (frame.get_name() !== title || frame.get_process_id() !== pid) {
    return false
  }
  const box = frame.get_extents(A.CoordType.WINDOW)
  return box.width === width && box.height === height
}

function available(node) {
  const state = node.get_state_set()
  return state.contains(A.StateType.SHOWING) && state.contains(A.StateType.VISIBLE) &&
    state.contains(A.StateType.ENABLED) && !state.contains(A.StateType.DEFUNCT)
}

function focused(frame) {
  return matchesFrame(frame) && available(frame) && frame.get_state_set().contains(A.StateType.ACTIVE)
}

const frames = children(A.get_desktop(0))
  .filter(app => app && app.get_process_id() === pid)
  .flatMap(children).filter(matchesFrame)
if (frames.length !== 1 || !focused(frames[0])) {
  throw new Error('No unique focused accessibility frame')
}

const controls = []
const dropdowns = new Map()
let remaining = MAX_NODES

function addControl(node, index, label, owner = node, dropdown) {
  if (!owner || !available(owner) || controls.some(c => c.owner === owner && c.label === label)) {
    return
  }
  controls.push({
    node, index, action: node.get_action_name(index), name: node.get_name(),
    label, role: owner.get_role_name(), owner, dropdown
  })
}

function visit(node, depth, ancestors) {
  if (!node || --remaining < 0 || depth > MAX_DEPTH) {
    throw new Error('Incomplete accessibility tree')
  }
  const label = node.get_name()
  if (node.get_role() === A.Role.COMBO_BOX && available(node)) {
    dropdowns.set(node, {
      index: dropdowns.size,
      expanded: node.get_state_set().contains(A.StateType.EXPANDED)
    })
  }
  if (label && available(node)) {
    for (let index = 0; index < node.get_n_actions(); index++) {
      const action = node.get_action_name(index)
      if (action === 'select' && node.get_role() === A.Role.MENU_ITEM) {
        // A closed combo box exposes its current value as a child. Open
        // the combo first and only select from a visible expanded menu.
        const combo = ancestors.findLast(item => item.get_role() === A.Role.COMBO_BOX)
        const dropdown = dropdowns.get(combo)
        if (dropdown) {
          // The parent can preview a highlighted option until the separate
          // popup closes. Only the collapsed control proves a selection.
          if (dropdown.expanded) {
            if (node.get_state_set().contains(A.StateType.FOCUSED)) {
              dropdown.highlighted = label
            }
            addControl(node, index, label, node, dropdown.index)
          } else if (node.get_state_set().contains(A.StateType.SELECTED) &&
              combo.get_action_name(0) === 'open') {
            dropdown.value = label
            addControl(combo, 0, label)
          }
        }
        break
      }
      if (!actions.has(action)) {
        continue
      }
      // A text label can delegate its click to an enclosing section.
      const owner = action === 'clickAncestor'
        ? ancestors.findLast(item => item.get_n_actions() && item.get_action_name(0) === 'click')
        : node
      if (owner) {
        addControl(node, index, label, owner)
      }
      break
    }
  }
  for (const child of children(node)) {
    visit(child, depth + 1, [...ancestors, node])
  }
}
visit(frames[0], 0, [])

if (click) {
  const matches = controls.filter(c => c.label === click.name && (!click.role || c.role === click.role))
  const [control] = matches
  if (matches.length !== 1 || (click.menuOnly && control.action !== 'select') ||
      control.dropdown !== click.dropdown ||
      !focused(frames[0]) || !available(control.node) ||
      !available(control.owner) || control.node.get_name() !== control.name ||
      control.node.get_action_name(control.index) !== control.action) {
    throw new Error('A unique enabled control is required')
  }
  const sent = control.node.do_action(control.index)
  if (sent && control.dropdown !== undefined) {
    // Some toolkits select the item but leave the popup open. Let the
    // accessibility events settle, then toggle only that same expanded
    // combo if its focused item is now selected. Never replay the choice.
    const GLib = imports.gi.GLib
    const loop = new GLib.MainLoop(null, false)
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, ${SELECTION_SETTLE_MS}, () => {
      loop.quit()
      return GLib.SOURCE_REMOVE
    })
    loop.run()

    const combo = [...dropdowns.keys()][control.dropdown]
    try {
      if (focused(frames[0]) && available(combo) &&
          combo.get_state_set().contains(A.StateType.EXPANDED) && available(control.node)) {
        const state = control.node.get_state_set()
        if (state.contains(A.StateType.SELECTED) && state.contains(A.StateType.FOCUSED) &&
            control.node.get_name() === control.name && combo.get_action_name(0) === 'open') {
          combo.do_action(0)
        }
      }
    } catch {
      // Closing a popup may destroy its nodes. Preserve delivery and
      // let the next observation determine the committed value.
    }
  }
  print(JSON.stringify(sent))
} else {
  print(JSON.stringify({
    controls: controls.map(({ label, role, dropdown }) => ({ label, role, dropdown })),
    dropdowns: [...dropdowns.values()]
  }))
}
`

export interface GnomeClick {
  name: string
  role: string
  title: string
  dropdown?: number
  menuOnly?: boolean
}

/**
 * Keep native accessibility queries outside Shell. The script is constant
 * and window titles and control names are passed only as data.
 */
export async function gnomeControls(
  window: Record<string, unknown>,
  click?: GnomeClick,
  signal?: AbortSignal
): Promise<unknown> {
  const pid = window['pid']
  const title = window['window_title'] ?? window['title']
  const bounds = asRecord(window['window_bounds'] ?? window['bounds'])
  const width = bounds?.['width']
  const height = bounds?.['height']

  if (!isWindowId(pid) || !hasText(title) || !isWindowId(width) || !isWindowId(height)) {
    return null
  }

  const payload = JSON.stringify({ pid, title, width, height, click })
  const result = await execa('gjs', ['-c', GNOME_CONTROLS], {
    input: payload,
    timeout: CONTROL_TIMEOUT_MS,
    ...(signal ? { cancelSignal: signal } : {}),
    reject: false
  })
  signal?.throwIfAborted()

  return result.failed ? null : JSON.parse(result.stdout)
}

/**
 * Require both the compositor's foreground window and the active AT-SPI
 * frame to agree. Never convert an application-wide row into a click.
 */
export async function clickGnomeControl(
  windows: Record<string, unknown>[],
  parameters: Record<string, unknown>,
  control: GnomeClick,
  signal?: AbortSignal
): Promise<CuaToolResult> {
  const target = asRecord(parameters['target']) ?? parameters
  const visible = windows.filter(isVisibleWindow)
  const top = getFrontWindow(visible)
  // A Wayland combo menu can own a separate untitled surface. Only
  // allow a live selection inside the active frame directly below it.
  const menuOnly = top?.['pid'] === target['pid'] && top?.['title'] === ''
  const front = menuOnly ? getFrontWindow(visible.filter((window) => window !== top)) : top
  if (!front || front['pid'] !== target['pid'] || front['window_id'] !== target['window_id'] ||
      front['title'] !== control.title ||
      windows.some((other) => other !== front && other['pid'] === front['pid'] &&
        other['title'] === front['title'])) {
    throw new Error('I could not verify a unique focused window. No click was sent.')
  }

  const clicked = await gnomeControls(front, { ...control, menuOnly }, signal)
  if (clicked !== true) {
    throw new Error('I could not confirm the named control action. Inspect the window before continuing.')
  }
  const receipt = JSON.stringify({ route: 'atspi', effect: 'unverifiable', input_sent: true })
  return {
    rawJson: receipt, structuredJson: receipt, text: '', images: [], isError: false, degraded: false
  }
}
