import { COMPUTER_USE_DIALOG_POLL_INTERVAL_MS } from '../../../constants'

// AppKit identifiers are independent of the application and UI language.
export const OPEN_PANEL_ID = 'open-panel'
export const FOLDER_SHEET_ID = 'GoToWindow'
export const FOLDER_FIELD_ID = 'PathTextField'
export const SAVE_PANEL_ID = 'save-panel'
export const SAVE_NAME_ID = 'saveAsNameTextField'

// AppKit exposes stable accessibility identifiers independent of the app
// and system language. The tag editor is another enabled text field.
export const MACOS_SAVE_PANEL = `
function focusSaveName(app, panel, bounds) {
  if (ObjC.unwrap(read(panel, 'AXIdentifier')) !== '${SAVE_PANEL_ID}') return false
  const position = unpack(panel, 'AXPosition', 1, '{CGPoint=dd}')
  const size = unpack(panel, 'AXSize', 2, '{CGSize=dd}')
  if (!position || !size || position.pointValue.x !== bounds.x || position.pointValue.y !== bounds.y ||
      size.sizeValue.width !== bounds.width || size.sizeValue.height !== bounds.height) return false
  const fields = []
  function visit(node, depth) {
    const children = read(node, 'AXChildren')
    for (let index = 0; children && index < Number(children.count); index++) {
      const child = children.objectAtIndex(index)
      const role = ObjC.unwrap(read(child, 'AXRole'))
      if (role === 'AXTextField' && ObjC.unwrap(read(child, 'AXIdentifier')) === '${SAVE_NAME_ID}') {
        fields.push(child)
      }
      if (depth && (role === 'AXGroup' || role === 'AXSplitGroup')) visit(child, depth - 1)
    }
  }
  visit(panel, 3)
  const field = fields[0]
  if (fields.length !== 1 || !ObjC.unwrap(read(field, 'AXEnabled')) ||
      ObjC.unwrap(read(field, 'AXProtectedContent')) || read(field, 'AXSubrole')) return false
  const active = read(app, 'AXFocusedWindow')
  if (!active || !$.CFEqual(active, panel)) return false
  function hasFocus() {
    const focused = read(app, 'AXFocusedUIElement')
    const current = read(app, 'AXFocusedWindow')
    return focused && current && $.CFEqual(current, panel) && $.CFEqual(focused, field)
  }
  if (hasFocus()) return true
  if ($.AXUIElementSetAttributeValue(field, $('AXFocused'), $(true)) !== 0) return false
  // AppKit can dismiss tag suggestions on the next event loop turn.
  if (!hasFocus()) delay(${COMPUTER_USE_DIALOG_POLL_INTERVAL_MS / 1_000})
  return hasFocus()
}
`
