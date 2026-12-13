import { MACOS_ACCESSIBILITY, runAutomationScript } from './automation'

// Read immediate menu commands only. Do not open menus or traverse submenus
// such as recent documents. The window observation filters these locally.
const MACOS_MENU_PATHS = `${MACOS_ACCESSIBILITY}
function children(parent) {
  const items = parent && read(parent, 'AXChildren')
  return items ? Array.from({ length: Number(items.count) }, (_, index) => items.objectAtIndex(index)) : []
}
function run([processId]) {
  const pid = Number(processId)
  if ($.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier !== pid) return
  const paths = []
  for (const item of children(read($.AXUIElementCreateApplication(pid), 'AXMenuBar'))) {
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
export async function readMenuPaths(pid: number, signal?: AbortSignal): Promise<string[][]> {
  const output = await runAutomationScript(MACOS_MENU_PATHS, [String(pid)], signal)
  return output ? JSON.parse(output) : []
}
