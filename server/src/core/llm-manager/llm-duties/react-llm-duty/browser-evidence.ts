import { isDeepStrictEqual } from 'node:util'

import type { AgentToolTranscriptMessage, OpenAITool, OpenAIToolCall } from '@/core/llm-manager/types'
import { BROWSER_USE_DEVICE_TOOL, BROWSER_USE_TOOL_ID, BROWSER_USE_TOOLKIT_ID } from '@@/bridges/runtime/contracts/device-execution'

import { AGENT_TOOLKIT_LOADER_NAME } from './agent-constants'
import { findCompletedToolExchanges, getLoadedToolkitId } from './agent-context-budget'
import type { ExecutionRecord } from './agent-types'
import { hasRepeatedBrowserFailure, hasRepeatedBrowserRead } from './computer-use-convergence'
import { asRecord, parseToolCallArguments } from './agent-utils'

const PREFIX = `${BROWSER_USE_TOOLKIT_ID}__${BROWSER_USE_TOOL_ID}__`
export const BROWSER_INSPECT = `${BROWSER_USE_DEVICE_TOOL}.inspect`
const INSPECT = PREFIX + 'inspect'
const NAVIGATE = PREFIX + 'navigate'
const ACT = PREFIX + 'act'
const RUN = PREFIX + 'run'
const SCREENSHOT = PREFIX + 'screenshot'

/**
 * Keep legacy selector calls executable, but teach only one action shape.
 * Older paired devices still need the single-action form for downloads.
 */
export function browserActionParameters(parameters: Record<string, unknown>): Record<string, unknown> {
  const fields = asRecord(parameters['properties'])
  const steps = asRecord(fields?.['steps'])
  const item = asRecord(steps?.['items'])
  const actions = asRecord(asRecord(item?.['properties'])?.['action'])?.['enum']
  if (!fields || !Array.isArray(actions) || !actions.includes('download')) return parameters
  return {
    ...parameters,
    properties: { tab_id: fields['tab_id'], steps, timeout: fields['timeout'] },
    required: ['tab_id', 'steps']
  }
}

/** Offer a fresh observation after unchanged reads or controls after failed scripts. */
export function projectBrowserRecoveryTools(tools: OpenAITool[], history: ExecutionRecord[]): OpenAITool[] {
  const last = history.at(-1)
  const inspected = last?.function === BROWSER_INSPECT && last.status === 'success'
  const failed = hasRepeatedBrowserFailure(inspected ? history.slice(-3, -1) : history)
  if (!failed && !hasRepeatedBrowserRead(history)) return tools

  // Without act, a screenshot can break a failed targeting loop. Restore
  // scripting after the next observation so the agent can use the evidence.
  const canInspect = tools.some((tool) => tool.function.name === INSPECT)
  const canRecover = failed && canInspect && tools.some((tool) => tool.function.name === ACT)
  const canRefresh = !inspected && ((!failed && canInspect) || tools.some((tool) => tool.function.name === SCREENSHOT))
  if (!canRecover && !canRefresh) return tools
  return tools.filter((tool) => tool.function.name !== RUN)
}

/** Restrict focused proposals to the browser session and its discovery call. */
export function isBrowserCall(call: OpenAIToolCall): boolean {
  return call.function.name.startsWith(PREFIX) ||
    (call.function.name === AGENT_TOOLKIT_LOADER_NAME &&
      getLoadedToolkitId(call.function.arguments) === BROWSER_USE_TOOLKIT_ID)
}

/** Scripts and recordings can hand research or artifacts back to general synthesis. */
export function isBrowserControl(call: OpenAIToolCall): boolean {
  return [INSPECT, NAVIGATE, ACT, SCREENSHOT].includes(call.function.name) ||
    (call.function.name === AGENT_TOOLKIT_LOADER_NAME && isBrowserCall(call))
}

/** Keep the extracted source ahead of script and recording metadata in review. */
export function browserReviewText(tool: string, result: Record<string, unknown> | null): string | undefined {
  if ((tool !== RUN && tool !== BROWSER_USE_DEVICE_TOOL + '.run') || result?.['status'] !== 'success' ||
      result['observed_tool_failure'] || result['execution']) return
  const runtime = browserResult(result)
  const text = runtime?.['stdout']
  if (runtime?.['success'] !== true || typeof text !== 'string' || !text.trim()) return
  return JSON.stringify({
    output_truncated: runtime['output_truncated'], full_output_path: runtime['full_output_path'],
    stdout: text, stderr: runtime['stderr'], browser_actions: runtime['browser_actions']
  })
}

function browserResult(result: Record<string, unknown>): Record<string, unknown> | null {
  return asRecord(asRecord(asRecord(result['data'])?.['output'])?.['result'])
}

interface BrowserPage {
  items: unknown[]
  args: Record<string, unknown>
  runtime: Record<string, unknown>
  url: string
  page: Record<string, unknown>
  result: Record<string, unknown>
}

function readPage(message: AgentToolTranscriptMessage, call: OpenAIToolCall): BrowserPage | undefined {
  if (message.role !== 'tool' || message.toolCallId !== call.id || message.toolName !== call.function.name) return
  if (message.toolName === SCREENSHOT) {
    const image = message.files?.[0]
    if (message.files?.length !== 1 || image?.mediaType !== 'image/png' || !image.dataBase64 || image.inspectionPending) return
  } else if (message.files?.length) return
  const result = parseToolCallArguments(message.content)
  if (!result || result['computer_use_convergence'] || result['execution'] || result['observation_compacted']) return
  const runtime = browserResult(result)
  if (!runtime || runtime['timed_out'] || runtime['output_truncated']) return
  const args = parseToolCallArguments(call.function.arguments)
  if (!args || (message.toolName === ACT && (args['action'] === 'download' || args['expect']))) return
  const payload = asRecord(runtime['result'])
  // A failed call can guide recovery only when the device proves which
  // inputs were never sent. Never infer that from arbitrary script output.
  const actions = runtime['browser_actions']
  const failed = Array.isArray(actions) && actions.length === 1 ? asRecord(actions[0]) : null
  const rejected = result['status'] === 'error' && runtime['success'] === false && runtime['effect'] === 'not_sent' &&
    ((message.toolName === ACT && args['tab_id'] && payload?.['completed'] === 0 && payload['error_code']) ||
      (message.toolName === RUN && failed?.['effect'] === 'not_sent' && failed['success'] === false &&
        failed['error_code'] && runtime['observation']))
  const partial = message.toolName === ACT && result['status'] === 'error' && runtime['success'] === false &&
    Array.isArray(args['steps']) && typeof payload?.['completed'] === 'number' && payload['completed'] > 0 &&
    typeof payload['remaining'] === 'number' && payload['remaining'] > 0
  if (!partial && !rejected && (result['status'] !== 'success' || result['observed_tool_failure'] || runtime['success'] !== true)) return
  let page = asRecord(runtime['observation'] ?? payload?.['observation'])
  // A batch can print a single structured page for the next decision. Do
  // not infer browser state from arbitrary text or JSON embedded in a report.
  if (!page && !rejected && message.toolName === RUN && typeof runtime['stdout'] === 'string') {
    try {
      page = asRecord(JSON.parse(runtime['stdout']))
    } catch {
      return
    }
  }
  const tab = page?.['tab_id']
  const state = page?.['state_id']
  const url = page?.['url']
  if (rejected && failed && (failed['tab_id'] !== tab || failed['state_id'] !== state)) return
  if (!page || page['dialog'] || page['ready'] === false || typeof tab !== 'string' || !tab.trim() ||
      typeof state !== 'string' || !state.trim() || typeof url !== 'string' || !url ||
      (args['tab_id'] && args['tab_id'] !== tab) || !Array.isArray(page['items']) ||
      !page['items'].some((item) => {
        const control = asRecord(item)
        const selector = control?.['selector']
        const ref = control?.['ref']
        const scope = control?.['scope']
        return (typeof selector === 'string' && selector.trim()) ||
          ((scope === 'frame' || scope === 'shadow' || scope === 'accessibility') &&
            typeof ref === 'string' && ref.trim())
      })) return
  const current = { url, page, items: page['items'], result, args, runtime }
  if (partial && !verifiedControls(current, true)) return
  return current
}

/** Require a matching device receipt for every executed input, including a stopped batch's prefix. */
function verifiedControls({ args, page, runtime }: BrowserPage, partial = false): boolean {
  const actions = runtime['browser_actions']
  const result = asRecord(runtime['result'])
  if (args['tab_id'] !== page['tab_id'] || !Array.isArray(actions) || !actions.length ||
      !result || (!partial && result['error_code']) || result['new_tabs'] || result['page_changed'] || result['control_focused']) return false
  const batch = args['steps'] !== undefined
  const steps = batch ? args['steps'] : [args]
  if (!Array.isArray(steps)) return false
  // The browser reports one receipt per move. Bound the mapping by the
  // actual receipts even if a restored transcript contains an invalid repeat.
  const expected: Record<string, unknown>[] = []
  let predicted = 0
  for (const value of steps) {
    const step = asRecord(value)
    if (!step) return false
    const count = step['repeat'] === undefined ? 1 : step['repeat']
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1) return false
    if ((step['move'] !== undefined || step['repeat'] !== undefined) &&
        (step['action'] !== 'click' || (step['move'] !== 'next' && step['move'] !== 'previous'))) return false
    predicted += count
    while (expected.length < predicted && expected.length < actions.length) expected.push(step)
  }
  const completed = partial ? result['completed'] : predicted
  if (!Number.isSafeInteger(predicted) || typeof completed !== 'number' || (batch && result['completed'] !== completed) ||
      (partial && result['remaining'] !== predicted - completed)) return false
  // Resolution can stop before an action record exists. A later refusal
  // must itself match the rejected step and the latest page exactly.
  if (partial && actions.length === completed) {
    if (result['error_code'] !== 'stale_target') return false
  } else if (partial && actions.length === completed + 1) {
    const failure = asRecord(actions[completed])
    if (!result['error_code'] || failure?.['error_code'] !== result['error_code'] ||
        failure?.['effect'] !== 'not_sent' || failure['success'] !== false || result['failed_effect'] !== 'not_sent') return false
  } else if (actions.length !== completed) return false

  return actions.every((value, index) => {
    const receipt = asRecord(value)
    const step = expected[index]
    if (!receipt || !step ||
        receipt['tab_id'] !== page['tab_id'] || receipt['action'] !== step['action'] ||
        !receipt['state_id'] || (index === actions.length - 1 && receipt['state_id'] !== page['state_id'])) return false
    if (batch) {
      if (!step['ref'] || step['ref'] !== receipt['ref']) return false
    } else if (!step['target'] || !isDeepStrictEqual(step['target'], receipt['target'])) return false

    if (partial && index === completed) return true
    if (receipt['success'] !== true || receipt['effect'] !== 'observed') return false
    // Successful batches require readback of every fill and selection.
    // A click can also merely focus a field, so require its own state change.
    switch (step['action']) {
      case 'append': return batch
      case 'fill': return batch || result['value_verified'] === true
      case 'select': return batch || result['selection_verified'] === true
      case 'click': return step['move'] ? batch && receipt['movement_verified'] === true
        : receipt['state_changed'] === true && (batch || result['state_changed'] === true)
      default: return false
    }
  })
}

/**
 * Browser focus requires fresh controls. Recovery also requires evidence
 * from the same page and cannot confirm completion. Only equivalent
 * inspections of the same page can replace each other.
 */
export function projectBrowserContext(transcript: AgentToolTranscriptMessage[]): {
  messages: AgentToolTranscriptMessage[]
  checkOutcome: boolean
  page?: { tabId: string, url: string }
} | null {
  const last = transcript.findLast((message) => message.role !== 'user' || !message.runtimeContext)
  if (last?.role !== 'tool' || !last.toolName.startsWith(PREFIX)) return null
  const owner = transcript.findLastIndex((message) => message.role === 'user' && !message.runtimeContext)
  if (owner < 0 || transcript.some((message) => message.role === 'assistant' && message.compactionContext)) return null
  const turn = transcript.slice(owner)
  const exchanges = findCompletedToolExchanges(turn)
  const latest = exchanges.at(-1)
  const call = latest?.assistantMessage.toolCalls[0]
  if (!call || latest?.assistantMessage.toolCalls.length !== 1 || latest.toolMessages.length !== 1 ||
      latest.toolMessages[0] !== last || ![INSPECT, NAVIGATE, ACT, RUN, SCREENSHOT].includes(last.toolName)) return null
  const current = readPage(last, call)
  if (!current) return null

  const messages = [...transcript]
  if (last.toolName === SCREENSHOT || current.runtime['success'] !== true) {
    // Keep the full transcript and image. A fresh view can guide recovery
    // on the same page, but cannot prove that the prior task succeeded.
    for (const exchange of exchanges.slice(0, -1).reverse()) {
      const request = exchange.assistantMessage.toolCalls[0]
      const response = exchange.toolMessages[0]
      if (!request || !response || exchange.assistantMessage.toolCalls.length !== 1 ||
          exchange.toolMessages.length !== 1 || !isBrowserCall(request)) return null
      const previous = readPage(response, request)
      if (!previous) continue
      if (previous.page['tab_id'] !== current.page['tab_id'] || previous.url !== current.url) return null
      return { messages, checkOutcome: true }
    }
    return null
  }
  // Keep device checks in the acting decision. A changed control alone
  // cannot establish the owner's requested outcome, such as a saved draft.
  const page = { tabId: current.page['tab_id'] as string, url: current.url }
  const checkOutcome = last.toolName === ACT && !verifiedControls(current)
  if (last.toolName === RUN) return { messages, checkOutcome, page }

  // A control's ref identifies it, but its checked state, options and
  // availability may have changed. Share only fully identical descriptors.
  const live = new Map<string, unknown>()
  for (const item of current.items) {
    const ref = asRecord(item)?.['ref']
    if (typeof ref === 'string' && ref) live.set(ref, item)
  }
  for (const exchange of exchanges) {
    const message = exchange.toolMessages[0]
    const request = exchange.assistantMessage.toolCalls[0]
    if (exchange.toolMessages.length !== 1 || exchange.assistantMessage.toolCalls.length !== 1 ||
        !message || !request || ![INSPECT, NAVIGATE, ACT].includes(message.toolName)) continue
    const snapshot = message === last ? current : readPage(message, request)
    if (!snapshot || snapshot.runtime['success'] !== true || snapshot.page['tab_id'] !== page.tabId ||
        snapshot.url !== page.url) continue

    let projected: Record<string, unknown>
    if (message !== last && isDeepStrictEqual(snapshot.page, current.page)) {
      projected = { identical_to_tool_call: call.id }
    } else {
      const items = snapshot.items.map((item) => {
        const control = asRecord(item)
        const ref = control?.['ref']
        if (!control || typeof ref !== 'string' || !ref) return item
        if (message !== last && isDeepStrictEqual(live.get(ref), item)) return { unchanged_ref: ref }
        // Only omit empty display metadata. False states, empty form
        // values and any new fields from paired devices remain evidence.
        const compact = { ...control }
        for (const key of ['role', 'label', 'text', 'context', 'href']) {
          if (compact[key] === null || compact[key] === '') delete compact[key]
        }
        return compact
      })
      projected = { ...snapshot.page, items }
    }
    // Only the focused model sees the projection. Receipts and the canonical
    // transcript retain every field for recovery or switching tools.
    const content = JSON.stringify(snapshot.result, (_, value) => value === snapshot.page ? projected : value)
    if (content.length < message.content.length) messages[owner + exchange.endIndex] = { ...message, content }
  }
  return { messages, checkOutcome, page }
}
