import { MACOS_ACCESSIBILITY, runAutomationScript } from './automation'

// Resolve the localized label from AppKit identifiers. An ordinary document,
// a Save sheet or a button with the same title cannot opt into this shortcut.
const MACOS_NEW_DOCUMENT = `${MACOS_ACCESSIBILITY}
function run([processId]) {
  const pid = Number(processId)
  if ($.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier !== pid) return
  const app = $.AXUIElementCreateApplication(pid)
  const windows = read(app, 'AXWindows')
  const panel = read(app, 'AXFocusedWindow')
  if (!panel || !windows || Number(windows.count) !== 1 || !$.CFEqual(panel, windows.objectAtIndex(0)) ||
      ObjC.unwrap(read(panel, 'AXIdentifier')) !== 'open-panel') return
  const matches = []
  function visit(parent, depth) {
    const children = read(parent, 'AXChildren')
    for (let i = 0; children && i < Number(children.count); i++) {
      const child = children.objectAtIndex(i)
      const role = ObjC.unwrap(read(child, 'AXRole'))
      if (role === 'AXButton' && ObjC.unwrap(read(child, 'AXIdentifier')) === 'NewDocumentButton' &&
          ObjC.unwrap(read(child, 'AXEnabled'))) matches.push(ObjC.unwrap(read(child, 'AXTitle')))
      if (depth && (role === 'AXGroup' || role === 'AXSplitGroup')) visit(child, depth - 1)
    }
  }
  visit(panel, 3)
  if (matches.length === 1) return matches[0]
}
`

/** Identify the New Document command in a single focused native open panel. */
export async function readNewDocumentButton(pid: number, signal?: AbortSignal): Promise<string | null> {
  const output = await runAutomationScript(MACOS_NEW_DOCUMENT, [String(pid)], signal)
  return output || null
}
