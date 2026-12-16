import type { AgentToolTranscriptMessage, OpenAITool, OpenAIToolCall } from '@/core/llm-manager/types'
import { COMPUTER_USE_DEVICE_TOOL, COMPUTER_USE_TOOL_ID, COMPUTER_USE_TOOLKIT_ID } from '@@/bridges/runtime/contracts/device-execution'
import {
  COMPUTER_USE_FOCUSED_SEQUENCE_NAME, COMPUTER_USE_OPEN_APP_NAME, COMPUTER_USE_WINDOW_BATCHES
} from '@@/tools/computer_use/cua/src/nodejs/lib/action-contract'

import { AGENT_TOOLKIT_LOADER_NAME } from './agent-constants'
import { getLoadedToolkitId, getToolkitIdFromFunctionName, UI_TOOLKIT_IDS } from './agent-context-budget'
import { asRecord } from './agent-utils'

export const CUA_TOOL_PREFIX = `${COMPUTER_USE_TOOLKIT_ID}__${COMPUTER_USE_TOOL_ID}__`
const FOCUSED_DISCOVERY = 'Call alone to switch toolkits or discover more functions with the full conversation. Use supplied functions directly.'
const WORDS = new Intl.Segmenter(undefined, { granularity: 'word' })
const DESKTOP_MENU = `${COMPUTER_USE_DEVICE_TOOL}.invoke_menu`
const DESKTOP_ACT = `${COMPUTER_USE_DEVICE_TOOL}.${COMPUTER_USE_FOCUSED_SEQUENCE_NAME}`
export const DESKTOP_OBSERVE = `${COMPUTER_USE_DEVICE_TOOL}.observe`
export const DESKTOP_WINDOW_FUNCTIONS = [`${COMPUTER_USE_DEVICE_TOOL}.${COMPUTER_USE_OPEN_APP_NAME}`, DESKTOP_OBSERVE]
export const DESKTOP_ENTRY_FUNCTIONS = [
  ...DESKTOP_WINDOW_FUNCTIONS,
  ...COMPUTER_USE_WINDOW_BATCHES.map((name) => `${COMPUTER_USE_DEVICE_TOOL}.${name}`),
  DESKTOP_ACT, DESKTOP_MENU
]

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

/** Keep discovery and other built-in controls alongside the active UI toolkit. */
export function projectDesktopTools(
  tools: OpenAITool[],
  transcript: AgentToolTranscriptMessage[],
  canRead?: (name: string) => boolean
): OpenAITool[] {
  // Eager and forced catalogs cannot rediscover hidden tools. Keep exactly
  // the choices the caller supplied when discovery is unavailable.
  const loader = tools.find((tool) => tool.function.name === AGENT_TOOLKIT_LOADER_NAME)
  if (!loader) {
    return tools
  }

  const latest = transcript.findLast((message) =>
    message.role === 'tool' && Boolean(getToolkitIdFromFunctionName(message.toolName))
  )
  if (latest?.role !== 'tool') return tools
  const active = getToolkitIdFromFunctionName(latest.toolName)
  if (!UI_TOOLKIT_IDS.some((id) => id === active)) return tools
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
    focused.some((tool) => tool.function.name === CUA_TOOL_PREFIX + name))

  return focused.map((tool) => {
    // Keep the toolkit IDs and selection arguments. The full function index
    // is available again immediately after switching out of desktop focus.
    if (tool.function.name === AGENT_TOOLKIT_LOADER_NAME &&
        (tool.function.description?.length ?? 0) > FOCUSED_DISCOVERY.length) {
      return { ...tool, function: { ...tool.function, description: FOCUSED_DISCOVERY } }
    }
    if (!dedicated || tool.function.name !== CUA_TOOL_PREFIX + COMPUTER_USE_FOCUSED_SEQUENCE_NAME) {
      return tool
    }
    const parameters = tool.function.parameters
    const properties = asRecord(parameters?.['properties'])
    if (!properties) return tool
    const compact = { ...properties }
    delete compact['buttons']
    delete compact['file_panel']
    return { ...tool, function: { ...tool.function, parameters: { ...parameters, properties: compact } } }
  })
}
