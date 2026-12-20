import { COMPUTER_USE_WINDOW_MAX_DEPTH } from '../../../constants'
import { MACOS_ACCESSIBILITY, runAutomationScript } from './automation'

export interface PopoverPicker {
  id: string
  frame: Record<string, unknown>
  timestamp?: number
  time?: string
}

// AppKit exposes an NSDate, while the driver's generic setter sends a string.
// Resolve the exact observed picker again and never type into the focused app.
const MACOS_POPOVER_TIME = `${MACOS_ACCESSIBILITY}
function run([processId]) {
  const pid = Number(processId)
  const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile
  const { fields, value } = JSON.parse(ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding)))
  const app = $.AXUIElementCreateApplication(pid)
  const window = read(app, 'AXFocusedWindow')
  function active() {
    const current = read(app, 'AXFocusedWindow')
    return $.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier === pid &&
      window && current && $.CFEqual(window, current)
  }
  function locate({ id, frame }) {
    const hit = Ref()
    if ($.AXUIElementCopyElementAtPosition(app, frame.x + frame.w / 2, frame.y + frame.h / 2, hit) !== 0) return
    const field = ObjC.castRefToObject(hit[0])
    const writable = Ref()
    if (ObjC.unwrap(read(field, 'AXRole')) !== 'AXDateTimeArea' ||
        ObjC.unwrap(read(field, 'AXIdentifier')) !== id || !ObjC.unwrap(read(field, 'AXEnabled')) ||
        Number(ObjC.unwrap(read(field, 'AXDateTimeComponents'))) !== Number($.NSDatePickerElementFlagHourMinute) ||
        $.AXUIElementIsAttributeSettable(field, $('AXValue'), writable) !== 0 || !writable[0]) return
    const bounds = read(field, 'AXFrame')
    const buffer = $.NSMutableData.dataWithLength(32)
    if (!bounds || !$.AXValueGetValue(bounds, $.kAXValueCGRectType, buffer.mutableBytes)) return
    const rect = $.NSValue.valueWithBytesObjCType(buffer.bytes, '{CGRect={CGPoint=dd}{CGSize=dd}}').rectValue
    if (rect.origin.x !== frame.x || rect.origin.y !== frame.y ||
        rect.size.width !== frame.w || rect.size.height !== frame.h) return
    let parent = read(field, 'AXParent')
    let popup = false
    for (let i = 0; parent && i < ${COMPUTER_USE_WINDOW_MAX_DEPTH}; i++) {
      if ($.CFEqual(parent, window)) return popup ? field : undefined
      if (ObjC.unwrap(read(parent, 'AXRole')) === 'AXPopover') popup = true
      parent = read(parent, 'AXParent')
    }
  }
  function clock(date) {
    return [date.getHours(), date.getMinutes()].map(n => ('0' + n).slice(-2)).join(':')
  }
  if (!active()) return
  return JSON.stringify(fields.map(item => {
    const field = locate(item)
    if (!field) return null
    const date = ObjC.unwrap(read(field, 'AXValue'))
    if (!(date instanceof Date)) return null
    if (value !== undefined) {
      if (fields.length !== 1 || date.getTime() !== item.timestamp) return null
      const updated = new Date(date.getTime())
      const parts = value.split(':')
      updated.setHours(Number(parts[0]), Number(parts[1]))
      // Reject invalid times, DST gaps and any rollover to another date.
      if (clock(updated) !== value || updated.toDateString() !== date.toDateString() || !active()) return null
      if (updated.getTime() !== date.getTime() &&
          $.AXUIElementSetAttributeValue(field, $('AXValue'), $.NSDate.dateWithTimeIntervalSince1970(updated.getTime() / 1000)) !== 0) return null
      const current = locate(item)
      if (!current || !$.CFEqual(field, current) || !active()) return null
      const actual = ObjC.unwrap(read(current, 'AXValue'))
      if (!(actual instanceof Date) || actual.getTime() !== updated.getTime()) return null
      return { time: clock(actual), timestamp: actual.getTime() }
    }
    return { time: clock(date), timestamp: date.getTime() }
  }))
}
`

/** Read time-only controls together, or replace one previously observed value with readback. */
export async function popoverTimes(
  pid: number, fields: PopoverPicker[], signal?: AbortSignal, value?: string
): Promise<Array<Pick<PopoverPicker, 'time' | 'timestamp'> | null>> {
  const output = await runAutomationScript(MACOS_POPOVER_TIME, [String(pid)], signal, {
    input: JSON.stringify({ fields, value })
  })

  return output ? JSON.parse(output) : []
}
