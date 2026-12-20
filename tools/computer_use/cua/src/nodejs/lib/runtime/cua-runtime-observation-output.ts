import type { ComputerUseImageTransform, ComputerUseSetOfMarkAnnotation } from '../types'
import { COMPUTER_USE_MODEL_OUTPUT_MAX_CHARS } from '../constants'
import { getComputerUseSetOfMarkKey } from '../computer-use-set-of-mark'
import { asRecord, hasText } from '../utils'

const WINDOW_CHROME_ROLES = new Set(['AXWindow', 'AXGroup', 'AXMenuBar', 'AXMenuBarItem'])

/**
 * Detect apps exposing only the window frame and menus, even when the
 * menu bar contributes dozens of rows to the accessibility tree.
 */
export function hasOnlyWindowChrome(state: Record<string, unknown> | null): boolean {
  const elements = state?.['elements']
  if (!Array.isArray(elements) || !elements.some((item) => asRecord(item)?.['role'] === 'AXWindow')) {
    return false
  }
  return elements.every((value) => {
    const item = asRecord(value)
    const role = item?.['role']
    return (hasText(role) && WINDOW_CHROME_ROLES.has(role)) ||
      (role === 'AXButton' && !hasText(item?.['label']) && !hasText(item?.['value']))
  })
}

/**
 * Limit the model preview while retaining usable controls and the original artifact.
 */
export function boundWindowObservation(output: Record<string, unknown>): Record<string, unknown> {
  const field = asRecord(output['post_action_state'])?.['elements']
    ? 'post_action_state' : 'result'
  const result = asRecord(output[field])
  if (!result || !Array.isArray(result['elements'])) {
    return output
  }
  const elements = result['elements']
  const bounded = {
    ...result,
    elements: [] as unknown[],
    returned_element_count: 0,
    omitted_element_count: elements.length,
    elements_complete: false,
    hint: 'Use current window tokens. Query omitted controls; increase walk limits only for matching truncation reasons. For missing exact text, the next extraction step is Copy; use OCR only if Copy fails.'
  }
  // Include paths, metadata and envelope in the budget, not just AX elements.
  // Reserve the worst-case counter width so counters cannot overflow it.
  const budgetBase = { ...bounded, returned_element_count: elements.length }
  let remaining = COMPUTER_USE_MODEL_OUTPUT_MAX_CHARS -
    JSON.stringify({ ...output, [field]: budgetBase }).length
  for (const element of elements) {
    const cost = JSON.stringify(element).length + 1
    if (cost > remaining) {
      continue
    }
    bounded.elements.push(element)
    remaining -= cost
  }
  const omitted = elements.length - bounded.elements.length
  bounded.returned_element_count = bounded.elements.length
  bounded.omitted_element_count = omitted + Number(result['omitted_element_count'] || 0)
  bounded.elements_complete = omitted === 0 && result['elements_complete'] !== false
  return { ...output, [field]: bounded }
}

/**
 * Project control bounds into the exact image attached to this turn.
 */
export function describeModelCoordinateSpace(
  result: Record<string, unknown>,
  transform: ComputerUseImageTransform | null,
  setOfMark: ComputerUseSetOfMarkAnnotation[] = []
): Record<string, unknown> {
  const bounds = asRecord(result['window_bounds'])
  const marks = new Map(setOfMark.map(({ key, mark }) => [key, mark]))
  const elements = Array.isArray(result['elements'])
    ? result['elements'].map((value: unknown) => {
        const element = asRecord(value)
        if (!element) {
          return value
        }
        const { screen_frame: screenFrame, ...compact } = element
        const key = getComputerUseSetOfMarkKey(element)
        const mark = key ? marks.get(key) : undefined
        if (mark !== undefined) {
          compact['som_mark'] = mark
        }
        const frame = asRecord(screenFrame)
        if (!transform || !bounds || !frame) {
          return compact
        }
        const x = Number(frame['x']) + Number(frame['w']) / 2 - Number(bounds['x'])
        const y = Number(frame['y']) + Number(frame['h']) / 2 - Number(bounds['y'])
        const width = Number(bounds['width'])
        const height = Number(bounds['height'])
        if (
          ![x, y, width, height].every(Number.isFinite) ||
          Number(frame['w']) <= 1 || Number(frame['h']) <= 1 ||
          width <= 0 || height <= 0 ||
          x < 0 || y < 0 || x >= width || y >= height
        ) {
          return compact
        }
        return {
          ...compact,
          pixel_center: {
            x: Math.round(x / width * (transform.model.width - 1)),
            y: Math.round(y / height * (transform.model.height - 1))
          },
          pixel_bounds: {
            x: Math.round(Math.max(0, x - Number(frame['w']) / 2) / width * (transform.model.width - 1)),
            y: Math.round(Math.max(0, y - Number(frame['h']) / 2) / height * (transform.model.height - 1)),
            width: Math.round((Math.min(width, x + Number(frame['w']) / 2) - Math.max(0, x - Number(frame['w']) / 2)) / width * (transform.model.width - 1)),
            height: Math.round((Math.min(height, y + Number(frame['h']) / 2) - Math.max(0, y - Number(frame['h']) / 2)) / height * (transform.model.height - 1))
          }
        }
      })
    : undefined

  const observation = {
    ...result,
    ...(elements ? {
      elements,
      hint: [
        result['hint'],
        setOfMark.length > 0
          ? 'Numbered labels in the attached image match elements[].som_mark.'
          : '',
        'pixel_center uses the attached image\'s pixels; use it if AX activation has no effect. Raw log frames are not click coordinates.'
      ].filter(Boolean).join(' ')
    } : {})
  }
  if (!transform) {
    return observation
  }

  return {
    ...observation,
    screenshot_width: transform.model.width,
    screenshot_height: transform.model.height,
    source_screenshot_width: transform.source.width,
    source_screenshot_height: transform.source.height,
    coordinate_space: 'attached_model_image',
    image_kind: transform.fromZoom ? 'zoom_crop' : bounds ? 'full_window' : 'desktop',
    ...(!transform.fromZoom && !bounds ? {
      capture_target: { kind: 'desktop', display_id: 'primary' },
      text_extraction_hint: 'Use this desktop image to locate the source, not to transcribe exact text or URLs. Next inspect accessibility with get_window_state(include_screenshot=false), then if the text is missing right-click the source using these desktop pixels and target={kind:"desktop",display_id:"primary"}; inspect the menu and use copy_text on Copy. A failed window capture does not prevent this desktop Copy path. OCR is the fallback after accessibility and copying fail, not the next step after this screenshot.'
    } : {}),
    ...(transform.fromZoom ? {
      zoomed: true,
      zoom_hint: 'This is a window crop. When present, yellow x/y guides label actual crop pixels, not controls. Locate the target center against these guides before clicking; do not guess from the earlier image. Pass crop pixels directly with the same pid/window_id, including inside copy_text. Do not calculate scale/offset or convert to window coordinates; Leon already maps the crop. For unsupported pixel actions or another zoom, first get a full-window screenshot.'
    } : {}),
    coordinate_hint: `Use only this attached image's pixels: x=0..${transform.model.width - 1}, y=0..${transform.model.height - 1}. Use current elements or pixel_center; never source dimensions, old images or normalized coordinates.`,
    // Ground uncertain positions before delivery rather than relying on
    // post-action no-op detection to correct a guessed click.
    ...(!transform.fromZoom && bounds ? {
      grounding_hint: 'Locate controls in this image; layout changes invalidate old positions. Re-locate ineffective typing before retrying. Use zoom for small controls, not as the default text-extraction step; pass crop pixels with capture_target directly without conversion.'
    } : {})
  }
}
