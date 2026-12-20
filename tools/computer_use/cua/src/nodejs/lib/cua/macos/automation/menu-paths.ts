import { MACOS_ACCESSIBILITY, runAutomationScript } from './automation'

// Observations stop at immediate commands. For a requested path, descend
// only through exact parents without opening menus or returning siblings.
const MACOS_MENU_PATHS = `${MACOS_ACCESSIBILITY}
function children(parent) {
  const items = parent && read(parent, 'AXChildren')
  return items ? Array.from({ length: Number(items.count) }, (_, index) => items.objectAtIndex(index)) : []
}
function run([processId, request]) {
  const pid = Number(processId)
  if ($.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier !== pid) return
  const bar = children(read($.AXUIElementCreateApplication(pid), 'AXMenuBar'))
  if (request) {
    const path = JSON.parse(request)
    let level = bar
    for (const label of path.slice(0, -1)) {
      const matches = level.filter(item => ObjC.unwrap(read(item, 'AXTitle')) === label)
      if (matches.length !== 1) return
      level = children(children(matches[0])[0])
    }
    const leaf = path[path.length - 1]
    const matches = level.filter(item => {
      const title = ObjC.unwrap(read(item, 'AXTitle'))
      return title === leaf || title === leaf + '…' || title === leaf + '...'
    })
    if (matches.length !== 1 || !ObjC.unwrap(read(matches[0], 'AXEnabled'))) return
    path[path.length - 1] = ObjC.unwrap(read(matches[0], 'AXTitle'))
    return JSON.stringify([path])
  }
  const paths = []
  for (const item of bar) {
    const menu = ObjC.unwrap(read(item, 'AXTitle'))
    if (!menu) continue
    for (const command of children(children(item)[0])) {
      const title = ObjC.unwrap(read(command, 'AXTitle'))
      if (title && ObjC.unwrap(read(command, 'AXEnabled'))) paths.push([menu, title])
    }
  }
  return JSON.stringify(paths)
}
`

/** Discover exact command paths even when the window tree stops at the menu bar. */
export async function readMenuPaths(pid: number, signal?: AbortSignal, requested?: string[]): Promise<string[][]> {
  const args = [String(pid)]
  if (requested) {
    args.push(JSON.stringify(requested))
  }
  const output = await runAutomationScript(MACOS_MENU_PATHS, args, signal)
  return output ? JSON.parse(output) : []
}
