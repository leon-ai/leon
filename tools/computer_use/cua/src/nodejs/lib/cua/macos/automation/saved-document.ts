import { createHash } from 'node:crypto'
import { userInfo } from 'node:os'
import { fileURLToPath } from 'node:url'

import type { ComputerUseDriver } from '../../../types'
import { MACOS_ACCESSIBILITY, runAutomationScript } from './automation'

// A closed sheet leaves the document title visible, but the title alone
// cannot verify its folder. Only inspect an unambiguous foreground document.
const MACOS_SAVED_DOCUMENT = `${MACOS_ACCESSIBILITY}
function run([processId, verify]) {
  const pid = Number(processId)
  if ($.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier !== pid) return
  const app = $.AXUIElementCreateApplication(pid)
  const windows = read(app, 'AXWindows')
  const window = read(app, 'AXFocusedWindow')
  if (!window || !windows || Number(windows.count) !== 1 || !$.CFEqual(window, windows.objectAtIndex(0))) return
  const close = read(window, 'AXCloseButton')
  if (!close || ObjC.unwrap(read(close, 'AXEdited')) !== false) return
  const title = ObjC.unwrap(read(window, 'AXTitle'))
  const url = ObjC.unwrap(read(window, 'AXDocument'))
  const field = verify === 'true' && read(app, 'AXFocusedUIElement')
  // A selected fragment or a truncated tree cannot verify a whole document.
  if (field && ObjC.unwrap(read(field, 'AXRole')) === 'AXTextArea' && !ObjC.unwrap(read(field, 'AXProtectedContent'))) {
    const owner = read(field, 'AXWindow')
    const text = ObjC.unwrap(read(field, 'AXValue'))
    if (owner && $.CFEqual(window, owner) && typeof text === 'string' &&
        text.length === ObjC.unwrap(read(field, 'AXNumberOfCharacters')) &&
        ObjC.unwrap(read(close, 'AXEdited')) === false && ObjC.unwrap(read(window, 'AXDocument')) === url) {
      return JSON.stringify({ title, url, text })
    }
  }
  return JSON.stringify({ title, url })
}
`

/** Return the on-disk location only if the focused document matches the captured title. */
export const readSavedDocument: NonNullable<ComputerUseDriver['readSavedDocument']> = async (
  pid, title, verifyContent, signal
) => {
  const output = await runAutomationScript(MACOS_SAVED_DOCUMENT, [String(pid), String(verifyContent)], signal)
  if (!output) return null
  const document = JSON.parse(output)
  if (document.title !== title || typeof document.url !== 'string') return null
  const url = new URL(document.url)
  if (url.protocol !== 'file:' || url.host) return null
  const path = fileURLToPath(url)
  if (typeof document.text !== 'string') return { path }

  // Compare on the device's account, independent of Leon's profile or host.
  const home = userInfo().homedir
  return {
    path,
    textDigest: createHash('sha256').update(document.text).digest('hex'),
    ...(path.startsWith(home + '/') ? { homeRelativePath: '~' + path.slice(home.length) } : {})
  }
}
