import { COMPUTER_USE_WINDOW_MAX_DEPTH } from '../../../constants'
import type { SheetFocus } from '../../../types'
import { MACOS_ACCESSIBILITY, runAutomationScript } from './automation'
import { MACOS_SAVE_PANEL } from './save-panel'

// Cua's AX tree does not expose keyboard focus or the selection range for
// sheets. Never return field text. Any replacement must match the Cua read.
const MACOS_SHEET_FOCUS = `${MACOS_ACCESSIBILITY}
${MACOS_SAVE_PANEL}
// CGPoint, CGSize and CFRange each contain two 64-bit components on macOS.
function unpack(field, attribute, type, encoding) {
  const value = read(field, attribute)
  const data = $.NSMutableData.dataWithLength(16)
  if (!value || $.AXValueGetType(value) !== type || !$.AXValueGetValue(value, type, data.mutableBytes)) return null
  return $.NSValue.valueWithBytesObjCType(data.bytes, encoding)
}
function run([processId, operation, bounds]) {
  const pid = Number(processId)
  if ($.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier !== pid) return
  const app = $.AXUIElementCreateApplication(pid)
  const window = read(app, 'AXFocusedWindow')
  if (!window || ObjC.unwrap(read(window, 'AXRole')) !== 'AXSheet') return
  // Distinguish an unverified sheet from an ordinary window. Only the latter
  // can safely fall back to foreground typing.
  const unverified = JSON.stringify(false)
  if (operation === 'filename' && !focusSaveName(app, window, JSON.parse(bounds))) return unverified
  const field = read(app, 'AXFocusedUIElement')
  const writable = Ref()
  if (!field || ObjC.unwrap(read(field, 'AXRole')) !== 'AXTextField' ||
      read(field, 'AXSubrole') || !ObjC.unwrap(read(field, 'AXEnabled')) ||
      ObjC.unwrap(read(field, 'AXProtectedContent')) ||
      $.AXUIElementIsAttributeSettable(field, $('AXValue'), writable) !== 0 || !writable[0]) return unverified

  // AXWindow can be the parent document. Check the actual sheet ancestry.
  let parent = field
  for (let i = 0; i < ${COMPUTER_USE_WINDOW_MAX_DEPTH} && parent && !$.CFEqual(parent, window); i++) parent = read(parent, 'AXParent')
  if (!parent || !$.CFEqual(parent, window)) return unverified
  const position = unpack(field, 'AXPosition', 1, '{CGPoint=dd}')
  const size = unpack(field, 'AXSize', 2, '{CGSize=dd}')
  const selection = unpack(field, 'AXSelectedTextRange', 4, '{_NSRange=QQ}')
  if (!position || !size || !selection) return unverified
  const { x, y } = position.pointValue
  const { width, height } = size.sizeValue
  const { location, length } = selection.rangeValue
  const focus = { x, y, w: width, h: height, start: Number(location), length: Number(length) }
  if (operation !== 'replace') return JSON.stringify(focus)

  // Keep document data off the command line and out of generated source.
  const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile
  const request = JSON.parse(ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding)))
  const currentField = read(app, 'AXFocusedUIElement')
  const currentWindow = read(app, 'AXFocusedWindow')
  if (Object.keys(focus).some(key => focus[key] !== request.focus[key]) ||
      ObjC.unwrap(read(field, 'AXValue')) !== request.previous ||
      $.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier !== pid ||
      !currentField || !currentWindow || !$.CFEqual(field, currentField) || !$.CFEqual(window, currentWindow)) return unverified
  return $.AXUIElementSetAttributeValue(field, $('AXValue'), $(request.value)) === 0 ? 'written' : unverified
}
`

/**
 * Identify an editable, non-secure field. Only explicit panel preparation
 * may restore filename focus, and only in the matching system Save sheet.
 */
export async function readSheetFocus(
  pid: number, signal?: AbortSignal, savePanel?: Record<string, unknown>
): Promise<SheetFocus | null> {
  const args = savePanel ? [String(pid), 'filename', JSON.stringify(savePanel)] : [String(pid)]
  const output = await runAutomationScript(MACOS_SHEET_FOCUS, args, signal)
  const focus = output ? JSON.parse(output) : null
  if (focus === false) throw new Error('The active sheet has no verified editable field. Inspect the sheet before continuing.')
  return focus
}

/**
 * Replace a verified sheet field without selecting text, typing keys or ending editing.
 * The caller independently checks the resulting value before any further input.
 */
export async function replaceSheetValue(
  pid: number, focus: SheetFocus, previous: string, value: string, signal?: AbortSignal
): Promise<void> {
  const output = await runAutomationScript(MACOS_SHEET_FOCUS, [String(pid), 'replace'], signal, {
    input: JSON.stringify({ focus, previous, value })
  })
  if (output !== 'written') {
    throw new Error('The sheet field changed or refused the edit. Inspect it before continuing.')
  }
}
