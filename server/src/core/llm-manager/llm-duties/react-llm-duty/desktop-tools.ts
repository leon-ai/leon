import { ToolConcurrency } from '@/types'
import type { AgentToolTranscriptMessage, OpenAITool, OpenAIToolCall } from '@/core/llm-manager/types'
import { COMPUTER_USE_DEVICE_TOOL, COMPUTER_USE_TOOL_ID, COMPUTER_USE_TOOLKIT_ID } from '@@/bridges/runtime/contracts/device-execution'
import {
  COMPUTER_USE_CAPTURE_ACTIONS, COMPUTER_USE_FOCUSED_SEQUENCE_NAME, COMPUTER_USE_DRAG_ELEMENTS_NAME, COMPUTER_USE_OPEN_APP_NAME, COMPUTER_USE_WINDOW_BATCHES,
  COMPUTER_USE_BUTTONS_NAME, COMPUTER_USE_SAVE_PANEL_NAME, expandKeyboardStep
} from '@@/tools/computer_use/cua/src/nodejs/lib/action-contract'
import type { SequenceStep } from '@@/tools/computer_use/cua/src/nodejs/lib/computer-use-action-sequence'
import { hasText, parseJsonRecord } from '@@/tools/computer_use/cua/src/nodejs/lib/utils'
import {
  COMPUTER_USE_FOCUSED_SEQUENCE_LIMIT, COMPUTER_USE_ACTION_SEQUENCE_NAME, COMPUTER_USE_CAPTURE_AFTER_PARAMETER,
  COMPUTER_USE_OBSERVATION_SETTLE_MAX_MS
} from '@@/tools/computer_use/cua/src/nodejs/lib/constants'

import { AGENT_TOOLKIT_LOADER_NAME, AGENT_TOOL_CALL_TITLE_ARGUMENT_NAME } from './agent-constants'
import { getLoadedToolkitId, getToolkitIdFromFunctionName, UI_TOOLKIT_IDS } from './agent-context-budget'
import type { AgentCallableFunction, AgentToolCatalog } from './agent-loop'
import { asRecord, parseToolCallArguments } from './agent-utils'
import { BROWSER_INSPECT } from './browser-evidence'

export const CUA_TOOL_PREFIX = `${COMPUTER_USE_TOOLKIT_ID}__${COMPUTER_USE_TOOL_ID}__`
const FOCUSED_ACT = CUA_TOOL_PREFIX + COMPUTER_USE_FOCUSED_SEQUENCE_NAME
const PREPARE_SAVE = CUA_TOOL_PREFIX + COMPUTER_USE_SAVE_PANEL_NAME
const PRESS_BUTTONS = CUA_TOOL_PREFIX + COMPUTER_USE_BUTTONS_NAME
const OPEN_APP = CUA_TOOL_PREFIX + COMPUTER_USE_OPEN_APP_NAME
const BRING_TO_FRONT = CUA_TOOL_PREFIX + 'bring_to_front'
const ACT_ARGUMENT_FIELDS = new Set([
  'target', 'steps', 'finish_if_verified', COMPUTER_USE_CAPTURE_AFTER_PARAMETER, AGENT_TOOL_CALL_TITLE_ARGUMENT_NAME
])
const DESKTOP_INPUTS = new Set([
  ...COMPUTER_USE_CAPTURE_ACTIONS, COMPUTER_USE_ACTION_SEQUENCE_NAME, COMPUTER_USE_FOCUSED_SEQUENCE_NAME
].map((name) => CUA_TOOL_PREFIX + name))
const FOCUSED_DISCOVERY = 'Call alone to switch toolkits or discover more functions with the full conversation. Use supplied functions directly.'
const WORDS = new Intl.Segmenter(undefined, { granularity: 'word' })
const DESKTOP_MENU = `${COMPUTER_USE_DEVICE_TOOL}.invoke_menu`
const DESKTOP_ACT = `${COMPUTER_USE_DEVICE_TOOL}.${COMPUTER_USE_FOCUSED_SEQUENCE_NAME}`
export const DESKTOP_OBSERVE = `${COMPUTER_USE_DEVICE_TOOL}.observe`
export const DESKTOP_OPEN_APP = `${COMPUTER_USE_DEVICE_TOOL}.${COMPUTER_USE_OPEN_APP_NAME}`
export const DESKTOP_WINDOW_FUNCTIONS = [DESKTOP_OPEN_APP, DESKTOP_OBSERVE]
// Advertise the core actions first. Window interaction also loads the
// specialized shortcuts without requiring another discovery round.
export const DESKTOP_PRIMARY_FUNCTIONS = [...DESKTOP_WINDOW_FUNCTIONS, DESKTOP_ACT, DESKTOP_MENU]
export const DESKTOP_ENTRY_FUNCTIONS = [
  ...DESKTOP_PRIMARY_FUNCTIONS,
  ...COMPUTER_USE_WINDOW_BATCHES.map((name) => `${COMPUTER_USE_DEVICE_TOOL}.${name}`),
  `${COMPUTER_USE_DEVICE_TOOL}.${COMPUTER_USE_DRAG_ELEMENTS_NAME}`
]

/** Only these UI calls can share a decision with unrelated reads. */
export function isInteractionInspection(fn?: AgentCallableFunction): boolean {
  return fn?.qualifiedName === DESKTOP_OBSERVE || fn?.qualifiedName === BROWSER_INSPECT
}

/**
 * One passive observation can overlap independent foreground lookups.
 * Device workers still serialize access to their own session.
 */
export function isIndependentInspectionBatch(
  calls: OpenAIToolCall[],
  functions: AgentToolCatalog['functionsByToolName']
): boolean {
  let inspecting = false
  for (const call of calls) {
    const fn = functions.get(call.function.name)
    if (!fn || fn.functionConfig.background) {
      return false
    }
    if (isInteractionInspection(fn)) {
      if (inspecting) {
        return false
      }
      inspecting = true
    } else if (fn.concurrency === ToolConcurrency.Serial || fn.functionConfig.read_only !== true ||
        UI_TOOLKIT_IDS.some((id) => id === fn.toolkitId)) {
      return false
    }
  }

  return inspecting
}

/**
 * Check both word boundaries, including in scripts without spaces.
 */
export function mentionsName(text: string, names: string[]): boolean {
  const matches = names.filter((name) => name && text.includes(name))
  if (!matches.length) {
    return false
  }
  const boundaries = new Set(Array.from(WORDS.segment(text), (word) => word.index))
  boundaries.add(text.length)
  return matches.some((name) => {
    for (let i = text.indexOf(name); i >= 0; i = text.indexOf(name, i + 1)) {
      if (boundaries.has(i) && boundaries.has(i + name.length)) {
        return true
      }
    }
    return false
  })
}

/** Only offer the smaller window catalog when it covers every explicit native call. */
export function requestsDesktopWindowTools(segments: Intl.Segments): boolean {
  // Intl.Segmenter keeps qualified function names together as a single word.
  let requested = false
  for (const { segment } of segments) {
    if (!segment.startsWith(COMPUTER_USE_DEVICE_TOOL + '.')) continue
    if (!DESKTOP_WINDOW_FUNCTIONS.includes(segment)) return false
    requested = true
  }
  return requested
}

/**
 * Identifies proposals that can use the current desktop evidence directly.
 */
export function isDesktopAgentToolCall(call: OpenAIToolCall): boolean {
  return call.function.name.startsWith(CUA_TOOL_PREFIX) ||
    (call.function.name === AGENT_TOOLKIT_LOADER_NAME &&
      getLoadedToolkitId(call.function.arguments) === COMPUTER_USE_TOOLKIT_ID)
}

// Cua captures the final step by default. An input receipt alone would
// force another model decision just to request the missing window state.
function projectDesktopAction(tool: OpenAITool, dedicated: boolean, omitMac: boolean): OpenAITool {
  const name = tool.function.name
  const input = DESKTOP_INPUTS.has(name)
  if (!input && !(omitMac && (name === OPEN_APP || name === PRESS_BUTTONS))) return tool
  const parameters = tool.function.parameters
  const properties = asRecord(parameters?.['properties'])
  if (!properties) return tool
  const compact = { ...properties }
  if (input) delete compact[COMPUTER_USE_CAPTURE_AFTER_PARAMETER]
  if (omitMac && name === OPEN_APP) {
    delete compact['menu_destination']
    delete compact['new_document']
    delete compact['wait_for_rows']
  }
  if (omitMac && name === PRESS_BUTTONS) {
    delete compact['finish_if_saved']
    delete compact['finish_if_number']
  }
  if (omitMac && name === FOCUSED_ACT) {
    delete compact['select']
    delete compact['open_path']
    delete compact['file_panel']
    const steps = asRecord(compact['steps'])
    const items = asRecord(steps?.['items'])
    const fields = asRecord(items?.['properties'])
    if (fields?.['wait_for_folder_sheet']) {
      const portable = { ...fields }
      delete portable['wait_for_folder_sheet']
      compact['steps'] = { ...steps, items: { ...items, properties: portable } }
    }
  }
  if (dedicated && name === FOCUSED_ACT) {
    delete compact['buttons']
    delete compact['file_panel']
  }
  return { ...tool, function: { ...tool.function, parameters: { ...parameters, properties: compact } } }
}

function hasWindowIds(target: Record<string, unknown>): boolean {
  return Number.isSafeInteger(target['pid']) && Number(target['pid']) > 0 &&
    Number.isSafeInteger(target['window_id']) && Number(target['window_id']) > 0
}

/**
 * Canonicalize equivalent inputs on one explicit target. Recovery can
 * propose the same action outside focus, so do this before validation and
 * retry matching in the shared loop. Leave mixed forms for Cua to reject.
 */
export function normalizeDesktopAction(call: OpenAIToolCall): OpenAIToolCall {
  if (call.function.name === BRING_TO_FRONT) {
    const args = parseJsonRecord(call.function.arguments)
    // With an exact window, activation already captures a fresh frame.
    // Never discard an opt-out or infer approval to activate a window.
    if (!args || args['include_screenshot'] !== true || !hasWindowIds(args)) return call
    const { pid, window_id, include_screenshot, [AGENT_TOOL_CALL_TITLE_ARGUMENT_NAME]: title, ...extra } = args
    if (Object.keys(extra).length) return call
    const input = { pid, window_id, [COMPUTER_USE_CAPTURE_AFTER_PARAMETER]: include_screenshot,
      [AGENT_TOOL_CALL_TITLE_ARGUMENT_NAME]: title }
    return { ...call, function: { ...call.function, arguments: JSON.stringify(input) } }
  }
  if (call.function.name !== FOCUSED_ACT) return call
  const args = parseJsonRecord(call.function.arguments)
  const steps = args?.['steps']
  if (!args || !Array.isArray(steps) || !steps.length || steps.length > COMPUTER_USE_FOCUSED_SEQUENCE_LIMIT ||
      Object.keys(args).some((key) => !ACT_ARGUMENT_FIELDS.has(key))) return call

  const target = asRecord(args['target'])
  if (!target) return call

  const window = target['kind'] === 'window' && Object.keys(target).length === 3 && hasWindowIds(target)
  const desktop = target['kind'] === 'desktop' && Object.keys(target).length === 2 && hasText(target['display_id'])
  if (!window && !desktop) return call

  if (steps.length > 1) {
    if (!window) return call
    // Keep the batch intact for Cua's all-step validation. Moving a
    // pixel click into focus could reorder the inputs.
    const normalized = steps.map((value: unknown) => {
      const step = asRecord(value)
      if (!step || 'parameters' in step) return value
      if (step['action'] === 'click' && 'x' in step) return value
      return normalizeInputStep(step) ?? value
    })
    if (normalized.every((step, index) => step === steps[index])) return call
    args['steps'] = normalized
  } else {
    const step = asRecord(steps[0])
    if (!step) return call
    const normalized = normalizeInputStep(step)
    if (!normalized) return call
    if (normalized.action === 'click' && 'x' in normalized.parameters) {
      // Cua checks the screenshot and maps pixels within the original target.
      args['focus'] = normalized.parameters
      delete args['steps']
    } else {
      if (!window) return call
      args['steps'] = [normalized]
    }
  }

  return { ...call, function: { ...call.function, arguments: JSON.stringify(args) } }
}

/** Resolve one unambiguous input without changing its target or conditions. */
function normalizeInputStep(step: Record<string, unknown>): SequenceStep | null {
  // Accept one argument location only. Moving an explicit observation delay
  // must never drop a condition, override another delay or change the target.
  const { action, parameters, settle_ms: outerDelay, ...inline } = step
  const nested = asRecord(parameters)
  if (parameters !== undefined && (!nested || Object.keys(inline).length)) return null
  if (outerDelay !== undefined && nested && 'settle_ms' in nested) return null
  const { settle_ms: delay = outerDelay, ...fields } = nested ?? inline
  if (delay !== undefined && (typeof delay !== 'number' || !Number.isInteger(delay) ||
      delay < 0 || delay > COMPUTER_USE_OBSERVATION_SETTLE_MAX_MS)) return null
  const input = delay === undefined ? fields : { ...fields, settle_ms: delay }

  if (action === 'click' && Object.keys(fields).length === 2 &&
      Number.isFinite(fields['x']) && Number(fields['x']) >= 0 &&
      Number.isFinite(fields['y']) && Number(fields['y']) >= 0) {
    return { action, parameters: input }
  }

  // Rewrap only one explicit selector and its value. Extra fields can
  // carry a condition or target override and must stay with the step.
  const named = hasText(fields['name'])
  if (!nested && (named || hasText(fields['element_token']))) {
    const selectorFields = named && hasText(fields['role']) ? 2 : 1
    if (action === 'click') {
      // A double-click must be unmodified. Never drop a modifier to make it fit.
      const { count = 1, modifier, ...selector } = fields
      if (Object.keys(selector).length !== selectorFields || (count !== 1 && count !== 2)) return null
      if (modifier !== undefined && (count !== 1 || !Array.isArray(modifier) || !modifier.every(hasText))) return null
      return { action, parameters: input }
    }
    if (action === 'set_value' && Object.keys(fields).length === selectorFields + 1 && typeof fields['value'] === 'string') {
      return { action, parameters: input }
    }
  }

  // Already valid compact steps and guarded steps keep their original form.
  if (nested && outerDelay === undefined) return null
  const { modifiers, ...keyFields } = fields
  if (action === undefined && (nested || (delay === undefined && modifiers === undefined))) return null
  if (Object.keys(keyFields).length !== 1) return null
  const keyboard = expandKeyboardStep(keyFields)
  if (!keyboard || keyboard === keyFields || !hasText(keyboard['action']) ||
      (action !== undefined && action !== keyboard['action'])) return null
  if (modifiers !== undefined && (keyboard['action'] !== 'press_key' ||
      !Array.isArray(modifiers) || !modifiers.every(hasText))) return null
  return { action: keyboard['action'], parameters: input }
}

/** Ignore a stale capture opt-out copied from an earlier, unrestricted action. */
export function withDesktopObservation(call: OpenAIToolCall): OpenAIToolCall {
  if (!DESKTOP_INPUTS.has(call.function.name)) return call
  const args = parseToolCallArguments(call.function.arguments)
  if (args?.[COMPUTER_USE_CAPTURE_AFTER_PARAMETER] !== false) return call
  delete args[COMPUTER_USE_CAPTURE_AFTER_PARAMETER]
  return { ...call, function: { ...call.function, arguments: JSON.stringify(args) } }
}

/** Keep discovery and other built-in controls alongside the active UI toolkit. */
export function projectDesktopTools(
  tools: OpenAITool[],
  transcript: AgentToolTranscriptMessage[],
  canRead?: (name: string) => boolean
): OpenAITool[] {
  const latest = transcript.findLast((message) =>
    message.role === 'tool' && Boolean(getToolkitIdFromFunctionName(message.toolName))
  )
  if (latest?.role !== 'tool') return tools
  const active = getToolkitIdFromFunctionName(latest.toolName)
  if (!UI_TOOLKIT_IDS.some((id) => id === active)) return tools
  // Only narrow the model view when the executing worker identified its OS.
  // Older Satellites and saved transcripts may have no platform metadata.
  const data = active === COMPUTER_USE_TOOLKIT_ID ? asRecord(parseJsonRecord(latest.content)?.['data']) : null
  const output = asRecord(data?.['output'])
  const platform = asRecord(output?.['result'])?.['platform'] ?? output?.['platform']
  const omitMac = platform === 'win32' || platform === 'linux'
  if (omitMac) tools = tools.filter((tool) => tool.function.name !== PREPARE_SAVE)

  // Eager and forced catalogs cannot rediscover hidden tools.
  const loader = tools.find((tool) => tool.function.name === AGENT_TOOLKIT_LOADER_NAME)
  if (!loader) {
    return active === COMPUTER_USE_TOOLKIT_ID ? tools.map((tool) => projectDesktopAction(tool, false, omitMac)) : tools
  }
  // Keep a direct switch to the other interface. Budget unrelated reads
  // against the space freed by shortening discovery.
  let remaining = (loader.function.description?.length ?? 0) - FOCUSED_DISCOVERY.length
  const focused = tools.filter((tool) => {
    const name = tool.function.name
    const toolkit = getToolkitIdFromFunctionName(name)
    if (!toolkit || toolkit === active) return true
    if (!canRead?.(name)) return false
    if (UI_TOOLKIT_IDS.some((id) => id === toolkit)) return true
    if (remaining <= 0) return false
    const size = JSON.stringify(tool).length + 1
    if (size > remaining) return false
    remaining -= size
    return true
  })
  // Keep only one spelling for a batch when dedicated calls are available.
  // The execution schema and eager or restricted catalogs remain unchanged.
  const dedicated = COMPUTER_USE_WINDOW_BATCHES.every((name) =>
    (omitMac && name === COMPUTER_USE_SAVE_PANEL_NAME) ||
    focused.some((tool) => tool.function.name === CUA_TOOL_PREFIX + name))

  return focused.map((tool) => {
    // Keep the toolkit IDs and selection arguments. The full function index
    // is available again immediately after switching out of desktop focus.
    if (tool.function.name === AGENT_TOOLKIT_LOADER_NAME &&
        (tool.function.description?.length ?? 0) > FOCUSED_DISCOVERY.length) {
      return { ...tool, function: { ...tool.function, description: FOCUSED_DISCOVERY } }
    }
    return active === COMPUTER_USE_TOOLKIT_ID ? projectDesktopAction(tool, dedicated, omitMac) : tool
  })
}
