import { win32 } from 'node:path'
import { COMPUTER_USE_FOCUSED_SEQUENCE_NAME } from '@@/tools/computer_use/cua/src/nodejs/lib/action-contract'
import { parseJsonRecord } from '@@/tools/computer_use/cua/src/nodejs/lib/utils'

import type { AgentToolTranscriptMessage, OpenAIToolCall } from '@/core/llm-manager/types'
import { AGENT_CLARIFICATION_TOOL_NAME } from '@/core/aurora/agent-ui-contract'
import { CATALOG_SEARCH_TOOL_NAME } from '@/core/tool-manager/catalog/agent-catalog'
import { OLDER_UI_OBSERVATION_MAX_CHARS } from '@/constants'

import { AGENT_PLAN_TOOL_NAME, AGENT_SKILL_TOOL_NAME, AGENT_TOOLKIT_LOADER_NAME } from './agent-constants'
import {
  boundOlderUIObservations,
  buildRetainedToolObservation,
  createAgentTextPreview,
  findCompletedToolExchanges,
  getLoadedToolkitId,
  getToolkitIdFromFunctionName,
  UI_TOOLKIT_IDS
} from './agent-context-budget'
import { asRecord, parseToolCallArguments } from './agent-utils'
import {
  desktopState,
  hasFullElementCount,
  hasUsableAccessibilityTree,
  isCompleteWindow,
  nativeWindow,
  readWindowEvidence,
  type WindowEvidence
} from './desktop-evidence'
import { isBrowserControl } from './browser-evidence'
import { CUA_TOOL_PREFIX, isDesktopAgentToolCall } from './desktop-tools'

const RECENT_DESKTOP_RESULTS = 2

// Planning and discovery cannot move a window. Their results and any
// unfinished obligations stay in the transcript alongside device evidence.
function isBookkeeping(name: string): boolean {
  return name === AGENT_PLAN_TOOL_NAME || name === AGENT_SKILL_TOOL_NAME || name === CATALOG_SEARCH_TOOL_NAME
}

// The driver may compress the model copy to JPEG while retaining PNG
// evidence. Match the capture name against the actual device artifact.
function hasCapture(result: Record<string, unknown>, filename?: string): boolean {
  if (!filename) return false
  const output = asRecord(asRecord(result['data'])?.['output'])
  const artifacts = asRecord(output?.['result'])?.['artifacts'] ?? output?.['artifacts']
  const name = win32.parse(filename).name
  return Boolean(name && Array.isArray(artifacts) && artifacts.some((file) => {
    const artifact = asRecord(file)
    const path = artifact?.['path']
    return typeof path === 'string' && win32.parse(path).name === name &&
      typeof artifact?.['mime_type'] === 'string' && artifact['mime_type'].startsWith('image/')
  }))
}

/** Remove superseded, recoverable frames only from the model's working view. */
function projectWindowHistory(
  messages: AgentToolTranscriptMessage[],
  current?: WindowEvidence,
  keepPartialTrees = false,
  latest?: WindowEvidence,
  latestMessage?: AgentToolTranscriptMessage
): AgentToolTranscriptMessage[] {
  // A sheet can take focus after several observations of its parent. Keep
  // each window's latest full view, including when it is no longer in front.
  const replaced = new Set<string>()
  const partialViews = new Set<string>()
  const recentImages = new Set<string>()
  // Some drivers never mark a walk complete. Matching counts can retire
  // earlier partial trees, but never a complete baseline or a diff source.
  if (latest && hasFullElementCount(latest.state) && hasUsableAccessibilityTree(latest.result)) {
    const key = `${latest.pid}:${latest.windowId}`
    partialViews.add(key)
    // A fresh full-window image can retire the preceding model copy too.
    // Keep text, the persisted capture and any baseline needed by a diff.
    if (latest.state['screenshot_frame_valid'] === true && latestMessage?.role === 'tool' &&
        latestMessage.files?.some((file) => file.mediaType.startsWith('image/') && !file.inspectionPending &&
          file.dataBase64 && hasCapture(latest.result, file.filename))) {
      recentImages.add(key)
    }
  }
  if (current) replaced.add(`${current.pid}:${current.windowId}`)
  // Reuse short text prefixes in pairs. A superseded tree or screenshot
  // can cost another network round trip even on a cache hit.
  const keepPreviousText = messages.filter((message) => message.role === 'tool').length %
    RECENT_DESKTOP_RESULTS !== 0
  return messages.toReversed().map((message, index) => {
    if (message.role !== 'tool' ||
        message.files?.some((file) => file.inspectionPending || !file.mediaType.startsWith('image/'))) return message

    const previous = readWindowEvidence(message)
    if (!previous || (current && previous.pid !== current.pid)) return message
    const key = `${previous.pid}:${previous.windowId}`
    const { result, state } = previous
    const log = result['output_log_path'] ?? asRecord(result['data'])?.['output_log_path']
    // A delta can refer to a particular older partial tree. Keep its source intact.
    if (state['tree_diff']) keepPartialTrees = true
    const logged = typeof log === 'string' && log.length > 0
    // A warning is still evidence. Keep its text, result and recovery
    // instructions even if a newer image of this window is available.
    let projected = message
    if (message.files?.length && !keepPartialTrees && state['truncated'] === false &&
        hasUsableAccessibilityTree(result) && message.files.every((file) =>
          file.dataBase64.length > 0 && hasCapture(result, file.filename))) {
      if (recentImages.has(key) && logged) {
        projected = { ...message }
        delete projected.files
      }
      recentImages.add(key)
    }
    // Partial snapshots never retire a baseline. Trim only a logged
    // tree with a newer independent view, leaving warnings and effects intact.
    if (!keepPartialTrees && state['elements_complete'] === false &&
        state['truncated'] === false && hasUsableAccessibilityTree(result)) {
      const tree = state['tree_markdown']
      if (partialViews.has(key) && logged &&
          typeof tree === 'string' && tree.length > OLDER_UI_OBSERVATION_MAX_CHARS) {
        state['tree_markdown'] = createAgentTextPreview(tree, OLDER_UI_OBSERVATION_MAX_CHARS)
        // These instructions apply to the old frame only. Retain the
        // action, selected values, evidence paths and any recovery details.
        delete state['coordinate_hint']
        delete state['grounding_hint']
        if (!result['computer_use_convergence']) {
          delete state['input_hint']
        }
        projected = { ...projected, content: JSON.stringify(result) }
      }
      // A query may return only the matching controls. It cannot replace
      // the wider observation needed to resume the rest of the task.
      const total = state['total_element_count'] ?? state['element_count']
      if (!state['omitted_element_count'] && (state['returned_element_count'] ?? state['element_count']) === total) {
        partialViews.add(key)
      }
    }
    if (result['computer_use_convergence']) return projected
    if (!replaced.has(key)) {
      if (isCompleteWindow(previous) && state['elements_complete'] === true && hasUsableAccessibilityTree(result)) {
        replaced.add(key)
      }
      return projected
    }
    if (keepPreviousText && index === 0 && !message.files?.length &&
        previous.windowId === current?.windowId && message.content.length <= OLDER_UI_OBSERVATION_MAX_CHARS) return message

    if (typeof log !== 'string' || !log) return message

    const content = buildRetainedToolObservation({ ...result, output_log_path: log })
    projected = { ...message, content }
    delete projected.files
    return projected
  }).reverse()
}

// Use the same prefix on entry and continuation. The main loop still owns
// the complete transcript for a tool switch or reconsideration.
function desktopPrefix(prior: AgentToolTranscriptMessage[]): AgentToolTranscriptMessage[] {
  const priorAnswer = prior.findLast(
    (message) => message.role === 'assistant' && !message.toolCalls?.length && Boolean(message.content)
  )
  return prior.filter((message) => message.role === 'user' || message === priorAnswer)
}

/**
 * Project the live window history without changing the shared transcript.
 * Only an independent current frame can replace prior evidence.
 */
export function projectDesktopHistory(
  transcript: AgentToolTranscriptMessage[],
  current?: WindowEvidence
): AgentToolTranscriptMessage[] {
  const owner = transcript.findLastIndex((message) => message.role === 'user' && !message.runtimeContext)
  const latest = findCompletedToolExchanges(transcript).at(-1)
  if (owner < 0 || !latest || latest.startIndex <= owner) return [...transcript]

  const independent = current && isCompleteWindow(current) ? current : undefined
  const frame = latest.toolMessages.length === 1 ? nativeWindow(latest.toolMessages[0]) : undefined
  const hasDiff = latest.toolMessages.some((message) => nativeWindow(message)?.state['tree_diff'])
  const prior = transcript.slice(0, owner)
  return [
    ...(current && isNativeDesktopTurn(transcript) ? desktopPrefix(prior) : prior),
    ...projectWindowHistory(transcript.slice(owner, latest.startIndex), independent, hasDiff, frame, latest.toolMessages[0]),
    ...transcript.slice(latest.startIndex)
  ]
}

/**
 * Prepares a per-request view after a successful desktop observation.
 * Keep owner messages and current work available alongside the desktop evidence.
 */
export function projectDesktopAgentContext(
  transcript: AgentToolTranscriptMessage[]
): AgentToolTranscriptMessage[] | null {
  // Provider-native compaction can carry constraints that cannot be sliced.
  if (transcript.some((message) => message.role === 'assistant' && message.compactionContext)) {
    return null
  }

  const ownerIndex = transcript.findLastIndex((message) => message.role === 'user' && !message.runtimeContext)
  if (ownerIndex < 0) {
    return null
  }

  // A native screenshot cannot discharge obligations from a file, browser or
  // other tool. Recovery handles these turns separately and retains the evidence.
  const turn = transcript.slice(ownerIndex)
  const exchanges = findCompletedToolExchanges(turn)
  const latest = exchanges.findLast((exchange) =>
    exchange.assistantMessage.toolCalls.some((call) => call.function.name.startsWith(CUA_TOOL_PREFIX))
  )
  if (!latest || exchanges.some((exchange) =>
    !exchange.assistantMessage.toolCalls.every((call) => isBookkeeping(call.function.name) || isDesktopAgentToolCall(call)))) {
    return null
  }

  const observation = latest.toolMessages.findLast((message) => message.toolName.startsWith(CUA_TOOL_PREFIX))
  if (!observation) {
    return null
  }
  const current = nativeWindow(observation)
  for (const message of exchanges.flatMap((exchange) => exchange.toolMessages)) {
    if (message.toolName === AGENT_TOOLKIT_LOADER_NAME || isBookkeeping(message.toolName)) {
      continue
    }
    try {
      const result = asRecord(JSON.parse(message.content))
      const runtime = asRecord(asRecord(asRecord(result?.['data'])?.['output'])?.['result'])
      if (result?.['status'] !== 'success' || result['observed_tool_failure'] || runtime?.['success'] === false) {
        return null
      }

      // A stalled interaction needs the complete set of alternatives.
      if (!message.toolName.startsWith(CUA_TOOL_PREFIX) ||
          (message === observation && result['computer_use_convergence'])) return null
      // A degraded or unidentified snapshot needs the full context. Keep
      // this decision independent of whether the answer will be reviewed.
      if (message === observation && !current) {
        const state = desktopState(result)
        if (state?.['snapshot_id'] || state?.['visual_state_id']) {
          return null
        }
      }
      if (
        message === observation &&
        !message.files?.some((file) => file.mediaType.startsWith('image/') && !file.inspectionPending) &&
        !hasUsableAccessibilityTree(result)
      ) {
        return null
      }
    } catch {
      return null
    }
  }

  const retained = desktopPrefix(transcript.slice(0, ownerIndex))

  // A diff depends on its baseline. Keep the complete latest batch together,
  // including sibling observations from parallel calls.
  if (!current || !isCompleteWindow(current)) {
    // Incomplete snapshots still need their baseline, even beyond the recent pair.
    return [...retained, ...projectDesktopHistory(turn)]
  }
  if (current.state['tree_markdown'] || observation?.files?.length) {
    const projected = projectWindowHistory(turn.slice(0, latest.startIndex), current)
    // Keep the normal budget for older observations from other windows.
    return [
      ...retained,
      ...boundOlderUIObservations(projected, Math.max(0, RECENT_DESKTOP_RESULTS - latest.toolMessages.length)),
      ...turn.slice(latest.startIndex)
    ]
  }
  return boundOlderUIObservations([...retained, ...turn], RECENT_DESKTOP_RESULTS)
}

// Native history projection cannot discard browser evidence. Completion
// policy, however, can follow one task across both UI surfaces.
function interactionCalls(
  transcript: AgentToolTranscriptMessage[],
  finishingInstruction?: AgentToolTranscriptMessage
): OpenAIToolCall[] {
  // The loop sends its finishing instructions in a user message. Only a real
  // owner update should reset the scope of the work being judged.
  const owner = transcript.findLastIndex((message) =>
    message.role === 'user' && !message.runtimeContext && message !== finishingInstruction
  )
  if (owner < 0 || transcript.some((message) => message.role === 'assistant' && message.compactionContext)) {
    return []
  }

  return transcript.slice(owner + 1).flatMap((message) =>
    message.role === 'assistant' ? message.toolCalls ?? [] : []
  )
}

/** Keep one completion policy across UI switches, even after a bare input receipt. */
export function isInteractionTurn(
  transcript: AgentToolTranscriptMessage[],
  finishingInstruction?: AgentToolTranscriptMessage
): boolean {
  const calls = interactionCalls(transcript, finishingInstruction)
  return calls.some((call) => call.function.name.startsWith(CUA_TOOL_PREFIX) ||
    (call.function.name !== AGENT_TOOLKIT_LOADER_NAME && isBrowserControl(call))) &&
    calls.every((call) => isBookkeeping(call.function.name) || isDesktopAgentToolCall(call) || isBrowserControl(call))
}

/** Only native work can use the narrower native history projection. */
export function isNativeDesktopTurn(transcript: AgentToolTranscriptMessage[]): boolean {
  const calls = interactionCalls(transcript)
  return calls.some((call) => call.function.name.startsWith(CUA_TOOL_PREFIX)) &&
    calls.every((call) => isBookkeeping(call.function.name) || isDesktopAgentToolCall(call))
}

function stoppedOnWindow(
  previous: ReturnType<typeof findCompletedToolExchanges>[number] | undefined,
  window: WindowEvidence
): boolean {
  const action = previous?.assistantMessage.toolCalls[0]
  const failed = previous?.toolMessages[0]
  if (!action || !failed || previous.assistantMessage.toolCalls.length !== 1 || previous.toolMessages.length !== 1 ||
      action.function.name !== CUA_TOOL_PREFIX + COMPUTER_USE_FOCUSED_SEQUENCE_NAME ||
      failed.toolName !== action.function.name || failed.toolCallId !== action.id) return false

  const target = asRecord(parseToolCallArguments(action.function.arguments)?.['target'])
  const error = parseJsonRecord(failed.content)
  const result = asRecord(asRecord(asRecord(error?.['data'])?.['output'])?.['result'])
  return target?.['kind'] === 'window' && target['pid'] === window.pid && target['window_id'] === window.windowId &&
    error?.['status'] === 'error' && result?.['success'] === false && result['completed_action_count'] === 0
}

/**
 * Recover the next native decision without discarding earlier failures or
 * obligations from other tools. Only an independent current window qualifies.
 */
export function resumeDesktopContext(
  transcript: AgentToolTranscriptMessage[]
): AgentToolTranscriptMessage[] | null {
  const last = transcript.findLast((message) => message.role !== 'user' || !message.runtimeContext)
  const window = nativeWindow(last)
  if (!window || last?.role !== 'tool') return null

  const { state } = window
  const snapshot = state['snapshot_id']
  const complete = isCompleteWindow(window)
  const tree = (complete || hasFullElementCount(state)) && typeof snapshot === 'string' && snapshot.trim() &&
    hasUsableAccessibilityTree(window.result)

  const owner = transcript.findLastIndex((message) => message.role === 'user' && !message.runtimeContext)
  if (owner < 0 || transcript.some((message) => message.role === 'assistant' && message.compactionContext)) {
    return null
  }

  const turn = transcript.slice(owner)
  const exchanges = findCompletedToolExchanges(turn)
  const latest = exchanges.at(-1)
  const call = latest?.assistantMessage.toolCalls[0]
  if (!latest || !call || latest.assistantMessage.toolCalls.length !== 1 ||
      latest.toolMessages.length !== 1 || latest.toolMessages[0] !== last ||
      last.toolName !== call.function.name) {
    return null
  }

  const args = parseToolCallArguments(call.function.arguments)
  const target = asRecord(args?.['target'])
  if (!args || [args, target].some((value) =>
    (value?.['pid'] != null && value['pid'] !== window.pid) ||
    (value?.['window_id'] != null && value['window_id'] !== window.windowId)
  )) {
    return null
  }

  // A filtered read can guide the next decision after a stopped sequence.
  // It cannot retire the baseline, prove delivery or authorize a replay.
  const navigation = !tree && last.toolName === CUA_TOOL_PREFIX + 'observe' &&
    args['pid'] === window.pid && args['window_id'] === window.windowId &&
    typeof snapshot === 'string' && snapshot.trim() && state['truncated'] === false && !state['tree_diff'] &&
    hasUsableAccessibilityTree(window.result) && isNativeDesktopTurn(transcript) &&
    stoppedOnWindow(exchanges.at(-2), window)

  // A dialog may expose only pixels. Require a fresh device capture of
  // this window and keep earlier evidence, including the failed action.
  const visualId = state['visual_state_id']
  const frame = last.files?.[0]
  if (!tree && !navigation && (typeof visualId !== 'string' || !visualId.trim() || state['screenshot_frame_valid'] !== true ||
      state['tree_diff'] || last.files?.length !== 1 || !frame?.mediaType.startsWith('image/') ||
      frame.inspectionPending || !frame.dataBase64 || !hasCapture(window.result, frame.filename))) {
    return null
  }

  for (const exchange of exchanges.slice(0, -1)) {
    // Only an internal decision to continue retires an unasked question.
    // Keep the review feedback in view and never infer an owner's answer.
    const calls = exchange.assistantMessage.toolCalls
    const feedback = turn[exchange.endIndex + 1]
    if (calls.length === 1 && calls[0]?.function.name === AGENT_CLARIFICATION_TOOL_NAME &&
        exchange.toolMessages.length === 1 && exchange.toolMessages[0]?.toolName === AGENT_CLARIFICATION_TOOL_NAME &&
        feedback?.role === 'user' && feedback.runtimeContext?.['clarification_review_feedback']) continue

    for (const { function: fn } of calls) {
      if (isBookkeeping(fn.name)) continue
      const toolkit = fn.name === AGENT_TOOLKIT_LOADER_NAME
        ? getLoadedToolkitId(fn.arguments) : getToolkitIdFromFunctionName(fn.name)
      // Pixels alone cannot resolve obligations from a non-UI tool.
      if (!toolkit || (!tree && !UI_TOOLKIT_IDS.some((id) => id === toolkit))) return null
    }

    for (const message of exchange.toolMessages) {
      const prior = nativeWindow(message)
      if (prior?.pid === window.pid && prior.windowId === window.windowId &&
          ((snapshot && prior.state['snapshot_id'] === snapshot) ||
            (!tree && visualId && prior.state['visual_state_id'] === visualId))) {
        return null
      }
    }
  }

  if (!tree || !complete) {
    return isNativeDesktopTurn(transcript) ? projectDesktopHistory(transcript) : [...transcript]
  }

  return [
    ...transcript.slice(0, owner),
    ...projectWindowHistory(turn.slice(0, latest.startIndex), window),
    ...turn.slice(latest.startIndex)
  ]
}
