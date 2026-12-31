import {
  COMPUTER_USE_CAPTURE_ACTIONS,
  COMPUTER_USE_FOCUSED_SEQUENCE_NAME,
  COMPUTER_USE_DRAG_ELEMENTS_NAME,
  COMPUTER_USE_WINDOW_BATCHES,
  LIVE_INPUT_NOT_SENT,
  TEXT_FOCUS_UNVERIFIED,
  getComputerUseWindowBatch,
  expandComputerUseSequenceSteps,
  expandKeyboardStep,
  isComputerUseEffectUncertain,
  resolveComputerUseSequenceParameters
} from '../../../../../../tools/computer_use/cua/src/nodejs/lib/action-contract'
import { expandFocusedSteps } from '../../../../../../tools/computer_use/cua/src/nodejs/lib/computer-use-action-sequence'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import { BROWSER_USE_DEVICE_TOOL, COMPUTER_USE_DEVICE_TOOL } from '@@/bridges/runtime/contracts/device-execution'

import { asRecord, hasText, parseJsonRecord } from '../../../../../../tools/computer_use/cua/src/nodejs/lib/utils'

import {
  AGENT_COMPUTER_USE_RECENT_ACTION_LIMIT,
  AGENT_COMPUTER_USE_POINT_PROXIMITY_PX,
  AGENT_COMPUTER_USE_UNVERIFIED_ACTION_THRESHOLD,
  AGENT_COMPUTER_USE_REPEATED_VISUAL_STATE_THRESHOLD,
  AGENT_COMPUTER_USE_SCROLL_REVERSAL_THRESHOLD
} from './agent-constants'
import type { ExecutionRecord } from './agent-types'
import { desktopState, hasFullElementCount } from './desktop-evidence'

interface ParsedComputerUseExecution {
  action: string
  backgroundUnavailable: boolean
  direction?: string
  frameOnlyAccessibility: boolean
  effectConfirmed: boolean
  effectUnverifiable: boolean
  failureCode?: string
  focusRecovered: boolean
  inputKey: string
  targetKey: string
  capture?: symbol
  navigation?: { label: string, tree: string, snapshot: string }
  tokenClick?: { token: string, snapshot: string }
  visualStateId?: string
  x?: number
  y?: number
}

const COMPUTER_USE_PROVIDER_ID = 'computer_use'

const COMPUTER_USE_ACTION_SEQUENCE_NAME = 'perform_actions'



const BROWSER_USE_FUNCTION_PREFIX = 'browser_use.playwright.'
const BROWSER_CLI_FUNCTION_PREFIX = `${BROWSER_USE_DEVICE_TOOL}.`
const BROWSER_RUN = `${BROWSER_CLI_FUNCTION_PREFIX}run`
const BROWSER_INSPECT = `${BROWSER_CLI_FUNCTION_PREFIX}inspect`
const BROWSER_LINK_RECOVERY = 'Check the current URL and open tabs first. For read-only navigation, switch to the destination or follow its already observed HTTP(S) link once if still on the source page. Otherwise inspect available controls and use act on a different verified target. Verify the requested result.'
const WINDOW_LIST = `${COMPUTER_USE_DEVICE_TOOL}.list_windows`
const WINDOW_READS = new Set([
  WINDOW_LIST, `${COMPUTER_USE_DEVICE_TOOL}.observe`, `${COMPUTER_USE_DEVICE_TOOL}.get_window_state`
])
const UI_OBSERVATIONS = new Set([
  ...WINDOW_READS, BROWSER_INSPECT, BROWSER_RUN
])
const UNCHANGED_OBSERVATION_LIMIT = 3
const OBSERVATION_BURST_MS = 20_000
// A legacy delivery_mode no longer changes the action or justifies another attempt.
const TARGET_AND_CAPTURE_FIELDS = new Set([
  'target', 'pid', 'window_id', 'display_id', 'scope', 'x', 'y', 'capture_after', 'settle_ms', 'tab_id', 'delivery_mode'
])
const COMPUTER_USE_RETRY_ACTIONS = new Set(
  [...COMPUTER_USE_CAPTURE_ACTIONS, 'browser_act', 'browser_navigate', 'browser_evaluate']
    .filter((action) => action !== 'hover')
)


function isInterfaceExecution(functionName: string): boolean {
  return functionName.startsWith(`${COMPUTER_USE_PROVIDER_ID}.`) ||
    functionName.startsWith(BROWSER_USE_FUNCTION_PREFIX) ||
    functionName.startsWith(BROWSER_CLI_FUNCTION_PREFIX)
}

/**
 * Normalize CLI outcomes into the same browser action contract used by the guard.
 */
function cliActionInput(input: Record<string, unknown>): Record<string, unknown> {
  const target = asRecord(input['target']) ?? { selector: input['target'] }
  return {
    tab_id: input['tab_id'], action: input['action'],
    ref: input['ref'] ?? JSON.stringify(['selector', 'text', 'tag', 'label', 'context'].map((key) => target[key] ?? '')),
    ...(input['action'] === 'fill' || input['action'] === 'append' ? {
      value_hash: input['value_hash'] ?? createHash('sha256').update(String(input['value'] ?? '')).digest('hex')
    } : {})
  }
}

/**
 * Includes mechanical batch actions without inventing intermediate captures.
 */
function parseComputerUseExecutions(
  execution: ExecutionRecord,
  proposed = false
): ParsedComputerUseExecution[] {
  if (execution.function.startsWith(BROWSER_CLI_FUNCTION_PREFIX)) {
    const input = parseJsonRecord(execution.requestedToolInput)
    if (proposed && execution.function.endsWith('.act') && input) {
      const steps = Array.isArray(input['steps']) ? input['steps'] : [input]
      return steps.flatMap((step) => parseComputerUseExecutions({
        ...execution, function: `${BROWSER_USE_FUNCTION_PREFIX}act`,
        requestedToolInput: JSON.stringify(cliActionInput({ tab_id: input['tab_id'], ...asRecord(step) }))
      }))
    }
    const output = parseJsonRecord(execution.observation)
    const actions = findNestedRecord(output, (record) => Array.isArray(record['browser_actions']))?.['browser_actions']
    if (Array.isArray(actions)) {
      return actions.flatMap((value) => {
        const action = asRecord(value)
        if (!action) return []
        return parseComputerUseExecutions({
          ...execution, function: `${BROWSER_USE_FUNCTION_PREFIX}act`,
          status: action['success'] === true ? 'success' : 'error',
          requestedToolInput: JSON.stringify(cliActionInput(action)),
          observation: JSON.stringify({ ...action,
            ...(action['state_id'] ? { post_action_state: { state_id: action['state_id'] } } : {}) })
        })
      })
    }
    const functionName = execution.function.slice(BROWSER_CLI_FUNCTION_PREFIX.length)
    if (functionName === 'inspect' || functionName === 'navigate') {
      return parseComputerUseExecutions({ ...execution, function: BROWSER_USE_FUNCTION_PREFIX + functionName })
    }
    return []
  }
  const parsed = parseComputerUseExecution(execution)
  if (!parsed) return []
  const focusedSequence = parsed.action === COMPUTER_USE_FOCUSED_SEQUENCE_NAME ||
    COMPUTER_USE_WINDOW_BATCHES.includes(parsed.action)
  if (parsed.action !== COMPUTER_USE_ACTION_SEQUENCE_NAME && !focusedSequence) return [parsed]

  const raw = parseJsonRecord(execution.requestedToolInput)
  const input = raw && (getComputerUseWindowBatch(parsed.action, raw) ?? raw)
  const steps = expandComputerUseSequenceSteps(
    input?.['steps'] ?? (focusedSequence ? [] : undefined),
    focusedSequence ? asRecord(input?.['focus']) : undefined,
    focusedSequence ? input?.['buttons'] : undefined,
    focusedSequence ? input?.['file_panel'] : undefined,
    focusedSequence ? input?.['open_path'] : undefined,
    focusedSequence ? input?.['select'] : undefined,
    focusedSequence ? input?.['points'] : undefined
  )
  if (!Array.isArray(steps)) return []
  const envelope = parseJsonRecord(execution.observation)
  const results = findNestedRecord(
    envelope,
    (record) => Array.isArray(record['steps'])
  )?.['steps']
  // The live driver refuses the plan before the first input. Its receipt
  // belongs only to that first step, never to the unattempted tail.
  const refusedLive = parsed.failureCode === LIVE_INPUT_NOT_SENT
  const actions = steps.flatMap((value, index) => {
    if (refusedLive && index > 0) {
      return []
    }
    const step = focusedSequence ? expandKeyboardStep(value) : asRecord(value)
    const parameters = asRecord(step?.['parameters'])
    if (typeof step?.['action'] !== 'string' || !parameters) return []
    const result = Array.isArray(results) ? asRecord(results[index]) : null
    // A stopped batch did not execute the remaining requested steps.
    if (!proposed && (typeof result?.['success'] !== 'boolean' || result['skipped'] === true)) return []
    const guarded = typeof step['wait_for_window'] === 'string'
    const dialog = guarded ? asRecord(result?.['resolved_target']) : null
    // A newly opened dialog has no input identity until the tool resolves it.
    if (guarded && !dialog) return []
    const action = parseComputerUseExecution({
      ...execution,
      status: proposed || result?.['success'] === true ? 'success' : 'error',
      function: `${COMPUTER_USE_PROVIDER_ID}.cua.${step['action']}`,
      requestedToolInput: JSON.stringify(
        dialog ? { ...parameters, target: dialog } : resolveComputerUseSequenceParameters(parameters, input?.['target'])
      ),
      observation: JSON.stringify(refusedLive ? { error_code: parsed.failureCode } : result ?? {})
    })
    // Only a single control click can be attributed to this whole-window capture.
    // Keep the original uncertain effect for retry checks and final verification.
    const label = parameters['name']
    const token = parameters['element_token']
    if (!proposed && action?.action === 'click' && steps.length === 1 && result?.['success'] === true &&
        execution.status === 'success' && (hasText(label) || hasText(token)) && envelope && !envelope['observed_tool_failure'] &&
        !envelope['observation_compacted'] && !envelope['execution']) {
      const state = desktopState(envelope)
      const tree = state?.['tree_markdown']
      const snapshot = state?.['snapshot_id']
      if (state && hasText(tree) && hasText(snapshot) && hasFullElementCount(state) &&
          state['success'] !== false && !state['degraded'] && !state['refusal'] && !state['recovery'] &&
          state['pid'] && state['window_id'] && action.targetKey === `${state['pid']}:${state['window_id']}:`) {
        if (hasText(label)) {
          action.navigation = { label: JSON.stringify(label), tree, snapshot }
        } else if (hasText(token) && asRecord(result['result'])?.['effect'] === 'unverifiable' &&
            Object.keys(parameters).length === 1) {
          action.tokenClick = { token, snapshot }
        }
      }
    }
    return action ? [action] : []
  })
  // A batch capture describes only its final target, not every intermediate
  // state. Repeated clicks can use that outcome only on the same target.
  const finalTarget = actions.at(-1)?.targetKey
  const capture = Symbol()
  return actions.map((action) =>
    action.targetKey === finalTarget && parsed.visualStateId
      ? { ...action, capture, visualStateId: parsed.visualStateId }
      : action
  )
}

// A sequence of disappearing controls can advance even when the driver
// cannot confirm the clicks. Never infer progress from a fresh ID or pixels alone.
function hasForwardNavigation(recent: ParsedComputerUseExecution[]): boolean {
  const suffix = recent.slice(-AGENT_COMPUTER_USE_UNVERIFIED_ACTION_THRESHOLD)
  if (suffix.length < AGENT_COMPUTER_USE_UNVERIFIED_ACTION_THRESHOLD) return false
  const labels = new Set<string>()
  const snapshots = new Set<string>()
  let previous: string | undefined
  for (const { navigation, effectUnverifiable } of suffix) {
    if (!navigation || !effectUnverifiable) return false
    const { label, tree, snapshot } = navigation
    if (labels.has(label) || snapshots.has(snapshot) || (previous && !previous.includes(label))) return false
    labels.add(label)
    snapshots.add(snapshot)
    for (const clicked of labels) {
      if (tree.includes(clicked)) return false
    }
    previous = tree
  }
  return true
}

// A change in pixels alone cannot establish progress. Only follow a chain
// of distinct complete trees reached by pressing a token from the prior tree.
function followsWindowControls(path: ParsedComputerUseExecution[]): boolean {
  const seen = new Set<string>()
  for (const [index, step] of path.entries()) {
    const prior = path[index - 1]
    if (!step.tokenClick || !step.visualStateId || seen.has(step.visualStateId) ||
        (prior && (!prior.tokenClick || prior.targetKey !== step.targetKey ||
          prior.tokenClick.snapshot === step.tokenClick.snapshot ||
          !step.tokenClick.token.startsWith(prior.tokenClick.snapshot + ':')))) {
      return false
    }
    seen.add(step.visualStateId)
  }
  return seen.size >= AGENT_COMPUTER_USE_UNVERIFIED_ACTION_THRESHOLD
}

// Match the same multi-screen navigation before entering it again. Row
// numbers are comparable only within identical complete accessibility trees.
function repeatsWindowPath(history: ParsedComputerUseExecution[], candidate: ParsedComputerUseExecution): boolean {
  const length = AGENT_COMPUTER_USE_UNVERIFIED_ACTION_THRESHOLD
  const recent = history.slice(-2 * AGENT_COMPUTER_USE_RECENT_ACTION_LIMIT)
  const path = recent.slice(-length)
  const current = path.at(-1)
  if (!current?.tokenClick || candidate.action !== 'click' || candidate.targetKey !== current.targetKey ||
      !followsWindowControls(path)) {
    return false
  }
  if (normalizeSnapshot(candidate, current.tokenClick.snapshot) === candidate) {
    return false
  }

  // A handoff or foreground recovery ends the comparison. An intervening
  // read or successful text entry can be part of the work being repeated.
  const reset = recent.findLastIndex((step) => step.focusRecovered ||
    (COMPUTER_USE_RETRY_ACTIONS.has(step.action) && step.targetKey !== current.targetKey))
  for (let start = recent.length - 2 * length - 1; start > reset; start--) {
    if (recent[start]?.visualStateId !== path[0]?.visualStateId) {
      continue
    }
    const previous = recent.slice(start, start + length)
    if (!recent[start + length]?.tokenClick || !followsWindowControls(previous)) {
      continue
    }
    // Compare the action *leaving* each matching screen, not how the first
    // screen was opened. An alternative action must remain available.
    if (path.every((step, index) => {
      const old = previous[index]!
      const a = recent[start + index + 1]!
      const b = path[index + 1] ?? candidate
      return old.visualStateId === step.visualStateId &&
        isEquivalentAction(normalizeSnapshot(a, old.tokenClick?.snapshot), normalizeSnapshot(b, step.tokenClick?.snapshot))
    })) {
      return true
    }
  }
  return false
}

// A batch can contain several identical keystrokes but only one final
// observation. Count independent captures without losing per-step matches.
function countObservations(actions: ParsedComputerUseExecution[]): number {
  return new Set(actions.map((action) => action.capture ?? action)).size
}

function findNestedRecord(
  value: unknown,
  predicate: (record: Record<string, unknown>) => boolean
): Record<string, unknown> | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const match = findNestedRecord(item, predicate)
      if (match) return match
    }
    return null
  }
  const record = asRecord(value)
  if (!record) return null
  return predicate(record) ? record : findNestedRecord(Object.values(record), predicate)
}

function hasNestedRecord(
  value: unknown,
  predicate: (record: Record<string, unknown>) => boolean
): boolean {
  return findNestedRecord(value, predicate) !== null
}

function findNestedString(value: unknown, key: string): string | undefined {
  if (Array.isArray(value)) {
    return value.map((item) => findNestedString(item, key)).find(Boolean)
  }
  if (!value || typeof value !== 'object') {
    return undefined
  }

  const record = value as Record<string, unknown>
  if (typeof record[key] === 'string') {
    return record[key]
  }
  return Object.values(record)
    .map((item) => findNestedString(item, key))
    .find(Boolean)
}

/**
 * Compare the resulting window's contents without per-capture IDs or pixels
 * from blinking carets. A partial tree cannot establish unchanged state.
 */
function windowStateId(
  state: Record<string, unknown> | null,
  pid: unknown,
  windowId: unknown,
  visual: string | undefined,
  pixelInput: boolean
): string | undefined {
  const tree = state?.['tree_markdown']
  const count = state?.['returned_element_count'] ?? state?.['element_count']
  if (!state || !pid || !windowId || state['pid'] !== pid || state['window_id'] !== windowId ||
      state['truncated'] || state['degraded'] || state['success'] === false ||
      typeof count !== 'number' || count <= 1 || typeof tree !== 'string' || !tree.trim()) {
    return visual
  }

  // A canvas can advance independently of the window's accessible controls.
  const semantic = createHash('sha256').update(tree).digest('hex')
  return pixelInput ? visual && `${semantic}:${visual}` : semantic
}

function parseComputerUseExecution(
  execution: ExecutionRecord
): ParsedComputerUseExecution | null {
  if (
    !isInterfaceExecution(execution.function) ||
    !execution.requestedToolInput
  ) {
    return null
  }

  try {
    const input = JSON.parse(execution.requestedToolInput) as Record<
      string,
      unknown
    >
    const browserUse = execution.function.startsWith(BROWSER_USE_FUNCTION_PREFIX)
    const target = input['target']
    const targetRecord =
      target && typeof target === 'object' && !Array.isArray(target)
        ? target as Record<string, unknown>
        : null
    const pid = targetRecord?.['pid'] ?? input['pid'] ?? ''
    const windowId = targetRecord?.['window_id'] ?? input['window_id'] ?? ''
    const desktop = targetRecord?.['kind'] === 'desktop' ||
      input['scope'] === 'desktop' || execution.function.endsWith('.get_desktop_state')
    const displayId = targetRecord?.['display_id'] ?? input['display_id'] ??
      (desktop ? 'primary' : '')
    let observation: unknown = null
    try {
      observation = JSON.parse(execution.observation) as unknown
    } catch {
      // Plain-text observations have no structured capability diagnostics.
    }
    // Post-action evidence takes precedence over input or intermediate metadata.
    const postActionState = findNestedRecord(observation, (record) =>
      asRecord(record['post_action_state']) !== null
    )?.['post_action_state']
    const captureTarget = asRecord(asRecord(postActionState)?.['capture_target'])
    // A desktop fallback cannot establish that the original window is unchanged.
    const captureMatchesTarget = !captureTarget || (
      captureTarget['kind'] === 'desktop'
        ? desktop && (captureTarget['display_id'] ?? 'primary') === displayId
        : captureTarget['pid'] === pid && captureTarget['window_id'] === windowId
    )
    const visual = captureMatchesTarget &&
      (execution.status === 'success' || postActionState)
      ? findNestedString(postActionState ?? observation, browserUse ? 'state_id' : 'visual_state_id')
      : undefined
    const pixelInput = input['x'] !== undefined || input['y'] !== undefined ||
      input['focus'] !== undefined || input['points'] !== undefined
    const visualStateId = browserUse || desktop || !captureMatchesTarget ? visual
      : windowStateId(asRecord(postActionState), pid, windowId, visual, pixelInput)
    const failureCode = execution.status !== 'success'
      ? findNestedString(observation, 'error_code') || findNestedString(observation, 'code')
      : undefined
    const observedTab = browserUse && execution.status === 'success' ? findNestedString(observation, 'tab_id') : undefined
    const tabId = observedTab ?? input['tab_id'] ?? ''

    return {
      action: `${browserUse ? 'browser_' : ''}${execution.function.split('.').at(-1) || ''}`,
      focusRecovered: execution.status === 'success' && execution.function.endsWith('.bring_to_front'),
      backgroundUnavailable: hasNestedRecord(
        observation,
        (record) => record['code'] === 'background_unavailable' ||
          record['error_code'] === 'background_unavailable'
      ),
      effectConfirmed: !browserUse && execution.status === 'success' &&
        hasNestedRecord(observation, (record) => record['effect'] === 'confirmed'),
      effectUnverifiable: hasNestedRecord(
        observation,
        (record) => isComputerUseEffectUncertain(record['effect'])
      ),
      frameOnlyAccessibility: hasNestedRecord(observation, (record) => {
        const elements = record['elements']
        return record['total_element_count'] === 1 &&
          Array.isArray(elements) &&
          elements.length === 1 &&
          elements[0]?.['role'] === 'frame'
      }),
      targetKey: browserUse ? `browser:${String(tabId)}` : `${String(pid)}:${String(windowId)}:${String(displayId)}`,
      inputKey: JSON.stringify(Object.entries(input)
        .filter(([key]) => !TARGET_AND_CAPTURE_FIELDS.has(key))
        .sort(([left], [right]) => left.localeCompare(right))),
      ...(visualStateId ? { visualStateId } : {}),
      ...(failureCode ? { failureCode } : {}),
      ...(typeof input['direction'] === 'string'
        ? { direction: input['direction'] }
        : {}),
      ...(typeof input['x'] === 'number' ? { x: input['x'] } : {}),
      ...(typeof input['y'] === 'number' ? { y: input['y'] } : {})
    }
  } catch {
    return null
  }
}

/**
 * Shares action equivalence between the advisory and the enforced retry guard.
 */
function isEquivalentAction(
  previous: ParsedComputerUseExecution,
  candidate: ParsedComputerUseExecution
): boolean {
  if (previous.targetKey !== candidate.targetKey ||
      previous.action !== candidate.action || previous.inputKey !== candidate.inputKey) return false
  if (candidate.x === undefined || candidate.y === undefined) {
    return previous.x === candidate.x && previous.y === candidate.y
  }
  return previous.x !== undefined && previous.y !== undefined &&
    Math.abs(previous.x - candidate.x) <= AGENT_COMPUTER_USE_POINT_PROXIMITY_PX &&
    Math.abs(previous.y - candidate.y) <= AGENT_COMPUTER_USE_POINT_PROXIMITY_PX
}

/**
 * An unchanged refresh is evidence of the same state, not permission to retry.
 */
function getUnchangedStateExecutions(
  executions: ParsedComputerUseExecution[],
  targetKey: string
): ParsedComputerUseExecution[] {
  const streak: ParsedComputerUseExecution[] = []
  let visualStateId: string | undefined
  for (const previous of [...executions].reverse()) {
    if (previous.targetKey !== targetKey) continue
    if (previous.focusRecovered) break
    if (!previous.visualStateId) {
      // Unobserved input may have changed the interface; do not infer a no-op.
      if (COMPUTER_USE_RETRY_ACTIONS.has(previous.action)) break
      continue
    }
    visualStateId ??= previous.visualStateId
    if (previous.visualStateId !== visualStateId) break
    if (COMPUTER_USE_RETRY_ACTIONS.has(previous.action) && !previous.effectUnverifiable) break
    streak.push(previous)
  }
  return streak
}

/**
 * A cleanup action can undo the preceding input, changing every frame while
 * the same sequence repeats. Compare the last two runs using input alone.
 */
function findRepeatedDesktopSequence(
  recent: ParsedComputerUseExecution[]
): ParsedComputerUseExecution[] | null {
  for (let length = 2; length * 2 <= recent.length; length += 1) {
    const sequence = recent.slice(-length)
    const previous = recent.slice(-2 * length, -length)

    const distinct = sequence.some((action) => !isEquivalentAction(action, sequence[0]!))
    if (distinct && sequence.every((action, index) => isEquivalentAction(previous[index]!, action))) {
      return sequence
    }
  }

  return null
}

/** Detect a read loop before the next identical script would hit the retry guard. */
export function hasRepeatedBrowserRead(history: ExecutionRecord[]): boolean {
  const last = history.at(-1)
  if (last?.function !== BROWSER_RUN || last.status !== 'success' || !last.requestedToolInput) return false
  if (repeatsObservation(history, BROWSER_RUN, last.requestedToolInput)) return true

  // A repeated script can alternate with an unchanged verification read.
  // Offer inspection for one turn, without blocking or replaying any input.
  const cycle = history.slice(-(2 * UNCHANGED_OBSERVATION_LIMIT - 1))
  const between = cycle[1]
  if (cycle.length < 2 * UNCHANGED_OBSERVATION_LIMIT - 1 || !between?.requestedToolInput ||
      between.requestedToolInput === last.requestedToolInput) return false
  const evidence = observationEvidence(between, undefined, true)
  return evidence !== undefined && cycle.every((record, index) => index % 2 === 0 ||
    (record.function === BROWSER_RUN && record.status === 'success' &&
      record.requestedToolInput === between.requestedToolInput &&
      isDeepStrictEqual(observationEvidence(record, undefined, true), evidence))) &&
    repeatsObservation(cycle.filter((_, index) => index % 2 === 0), BROWSER_RUN, last.requestedToolInput)
}

/** A script can fail before the browser journals any actions. */
export function hasRepeatedBrowserFailure(history: ExecutionRecord[]): boolean {
  return history.length >= 2 && history.at(-1)?.function === BROWSER_RUN &&
    history.at(-1)?.status === 'error' && history.at(-2)?.function === BROWSER_RUN &&
    history.at(-2)?.status === 'error'
}

// A foreground refusal sends no input. Other refused steps cannot resolve it.
// Compare token indices across snapshots only when the whole AX tree matches.
function repeatsForegroundRefusal(history: ExecutionRecord[], candidate: ParsedComputerUseExecution): boolean {
  const blocked: ParsedComputerUseExecution[] = []
  let tree: string | undefined
  let snapshot: string | undefined
  // Include a fresh observation per attempted input, but do not carry a
  // transient focus failure into a later interaction.
  const since = Date.now() - OBSERVATION_BURST_MS
  for (const record of history.slice(-2 * AGENT_COMPUTER_USE_RECENT_ACTION_LIMIT)) {
    if (record.startedAt !== undefined && record.startedAt < since) {
      continue
    }
    if (WINDOW_READS.has(record.function) && record.status === 'success') {
      const state = desktopState(parseJsonRecord(record.observation) ?? {})
      if (state && hasFullElementCount(state) && hasText(state['tree_markdown']) &&
          hasText(state['snapshot_id']) && !state['degraded'] &&
          candidate.targetKey === `${state['pid']}:${state['window_id']}:`) {
        if (tree !== state['tree_markdown']) {
          blocked.length = 0
        }
        tree = state['tree_markdown']
        snapshot = state['snapshot_id']
        continue
      }
    }
    const steps = record.status === 'error' ? parseComputerUseExecutions(record) : []
    const step = steps[0]
    if (steps.length === 1 && step?.failureCode === 'foreground_changed' &&
        step.targetKey === candidate.targetKey) {
      blocked.push(normalizeSnapshot(step, snapshot))
    } else {
      blocked.length = 0
      tree = undefined
      snapshot = undefined
    }
  }
  const next = normalizeSnapshot(candidate, snapshot)
  return blocked.some((previous) => isEquivalentAction(previous, next))
}

/** Strip only the known snapshot prefix from a comparison key, never from an input sent to Cua. */
function normalizeSnapshot(action: ParsedComputerUseExecution, snapshot?: string): ParsedComputerUseExecution {
  if (!snapshot) {
    return action
  }
  const fields = JSON.parse(action.inputKey) as [string, unknown][]
  const token = fields.find(([key]) => key === 'element_token')
  if (token && hasText(token[1]) && token[1].startsWith(snapshot + ':')) {
    token[1] = token[1].slice(snapshot.length)
    return { ...action, inputKey: JSON.stringify(fields) }
  }
  return action
}

// A successful cleanup can hide the same failure on every pass. Only block
// the failed input, and only after two matching, uninterrupted cycles.
function repeatsFailedInput(history: ExecutionRecord[], candidate: ParsedComputerUseExecution): boolean {
  const limit = Math.min(history.length, AGENT_COMPUTER_USE_RECENT_ACTION_LIMIT)
  for (let width = 2; width * 2 <= limit; width++) {
    const first = history.at(-2 * width)!
    const next = history.at(-width)!
    if (first.status !== 'error' || next.status !== 'error' || first.function !== next.function ||
        !first.function.startsWith(COMPUTER_USE_DEVICE_TOOL + '.')) continue
    const failed = parseComputerUseExecution(first)
    if (!failed || !isEquivalentAction(failed, candidate)) continue

    const previous = history.slice(-2 * width, -width)
    if (previous.every((record, index) => {
      const repeat = history.at(index - width)!
      if (record.function !== repeat.function || record.status !== repeat.status ||
          !record.function.startsWith(COMPUTER_USE_DEVICE_TOOL + '.')) return false
      const a = parseComputerUseExecution(record)
      const b = parseComputerUseExecution(repeat)
      return a && b && COMPUTER_USE_RETRY_ACTIONS.has(a.action) &&
        a.targetKey === candidate.targetKey && isEquivalentAction(a, b) &&
        a.failureCode === b.failureCode && a.visualStateId === b.visualStateId
    })) return true
  }
  return false
}

/**
 * Keep cycle warnings advisory because a repeated input sequence can be intentional.
 */
export function getComputerUseConvergence(
  executionHistory: ExecutionRecord[]
): { hint: string, desktopConvergence?: ExecutionRecord['desktopConvergence'] } | null {
  const latest = executionHistory.at(-1)
  if (!latest?.function || !isInterfaceExecution(latest.function)) {
    return null
  }

  // Explain the tool change before the model can replay an unchanged read.
  if (hasRepeatedBrowserRead(executionHistory)) {
    return {
      hint: `<computer_use_convergence>The same browser read returned unchanged evidence. Stop repeating it. ${BROWSER_LINK_RECOVERY}</computer_use_convergence>`
    }
  }

  // A rejected script can fail before any browser action is journaled.
  // Leave recovery available through the observed controls and other tools.
  if (hasRepeatedBrowserFailure(executionHistory)) {
    return {
      hint: `<computer_use_convergence>Two browser scripts failed. Do not replay a partially executed batch. ${BROWSER_LINK_RECOVERY}</computer_use_convergence>`
    }
  }

  // An empty or rejected batch cannot repeat the previous action's warning.
  const actions = parseComputerUseExecutions(latest)
  const current = actions.at(-1)
  if (!current) {
    return null
  }

  const executions = executionHistory.slice(0, -1)
    .flatMap((execution) => parseComputerUseExecutions(execution))
    .concat(actions)
  const desktop = latest.function.startsWith(`${COMPUTER_USE_PROVIDER_ID}.`)
  const recent = executions.slice(-AGENT_COMPUTER_USE_RECENT_ACTION_LIMIT)
  // A confirmed action, refocus or target switch ends the desktop streak.
  const lastReset = desktop ? recent.findLastIndex((execution) =>
    execution.targetKey !== current.targetKey || execution.focusRecovered || execution.effectConfirmed
  ) : -1
  const matchingTargetExecutions = recent.slice(lastReset + 1).filter(
    (execution) => execution.targetKey === current.targetKey
  )
  const scrollDirections = matchingTargetExecutions
    .filter((execution) => execution.action === 'scroll' && execution.direction)
    .map((execution) => execution.direction!)
  const scrollReversals = scrollDirections.reduce(
    (count, direction, index) =>
      index > 0 && direction !== scrollDirections[index - 1]
        ? count + 1
        : count,
    0
  )
  // This is advisory only: native Wayland delivery often cannot verify an
  // effect. It catches changing guesses without declaring them failed input.
  const unverifiedActions = current.effectUnverifiable
    ? matchingTargetExecutions.filter((execution) => execution.effectUnverifiable &&
        COMPUTER_USE_RETRY_ACTIONS.has(execution.action))
    : []
  const cycle = desktop ? findRepeatedDesktopSequence(unverifiedActions) : null
  const backgroundUnavailable = matchingTargetExecutions.some(
    (execution) => execution.backgroundUnavailable
  )
  const frameOnlyAccessibilityCount = matchingTargetExecutions.filter(
    (execution) => execution.frameOnlyAccessibility
  ).length
  const repeatedVisualStateCount = current.visualStateId &&
    current.effectUnverifiable
    ? countObservations(getUnchangedStateExecutions(executions, current.targetKey).filter(
        (execution) =>
          execution.effectUnverifiable &&
          execution.visualStateId === current.visualStateId
      ))
    : 0
  const reasons = [
    ...(cycle
      ? [`the same unverified sequence ran twice (${cycle.map((step) => step.action).join(' → ')})`]
      : []),
    ...(scrollReversals >= AGENT_COMPUTER_USE_SCROLL_REVERSAL_THRESHOLD
      ? ['the same target has been scrolled back and forth repeatedly']
      : []),
    ...(countObservations(unverifiedActions) >= AGENT_COMPUTER_USE_UNVERIFIED_ACTION_THRESHOLD &&
      !(desktop && (hasForwardNavigation(matchingTargetExecutions) ||
        followsWindowControls(recent.slice(-AGENT_COMPUTER_USE_UNVERIFIED_ACTION_THRESHOLD))))
      ? ['several recent inputs lack driver verification; their intended effects need checking in the observed state']
      : []),
    ...(repeatedVisualStateCount >=
      AGENT_COMPUTER_USE_REPEATED_VISUAL_STATE_THRESHOLD
      ? ['multiple uncertain actions produced the same visual state']
      : []),
    ...(backgroundUnavailable
      ? ['background delivery is unavailable for this target']
      : []),
    ...(frameOnlyAccessibilityCount >= 2
      ? ['repeated accessibility snapshots exposed only the outer application frame']
      : [])
  ]
  if (reasons.length === 0) {
    return null
  }

  // Include measured costs only when progress stalls. Keep the normal path
  // and the browser policy unchanged, and exclude work before a tool switch.
  const hint = `<computer_use_convergence>
Visual interaction may be looping because ${reasons.join(' and ')}.${desktop ? recentDesktopCost(executionHistory) : ''} Inspect existing evidence and the tool's recovery diagnostics before another action. An unchanged refresh does not reset an ineffective-action streak. Prefer an available dedicated tool or documented application API/CLI when it can perform and verify the requested operation. For read-only inspection, answer once the needed facts are available. For edits, verify the intended effect before continuing. Ask the owner only for genuinely missing information or authorization, not routine internal recovery.
</computer_use_convergence>`
  if (!desktop) {
    return { hint }
  }

  const previous = executionHistory.at(-2)?.desktopConvergence
  return {
    hint,
    desktopConvergence: {
      targetKey: current.targetKey,
      restoreReasoning: Boolean(cycle) || previous?.targetKey === current.targetKey
    }
  }
}

function recentDesktopCost(history: ExecutionRecord[]): string {
  const recent = history.slice(-AGENT_COMPUTER_USE_RECENT_ACTION_LIMIT)
  const calls = recent.slice(recent.findLastIndex((entry) => !entry.function.startsWith(`${COMPUTER_USE_DEVICE_TOOL}.`)) + 1)
  if (!calls.length) return ''
  const failures = calls.filter((entry) => entry.status !== 'success').length
  const attachments = calls.reduce((count, entry) => count + (entry.modelFileCount ?? 0), 0)
  const time = calls.every((entry) => entry.durationMs !== undefined)
    ? `, ${calls.reduce((sum, entry) => sum + entry.durationMs!, 0)} ms of tool time` : ''
  return ` Recent desktop costs: ${calls.length} calls${time}, ${failures} failures, ${attachments} attachments.`
}

// Ignore capture IDs, timings and artifact paths. A successful command alone
// says nothing about whether the user interface advanced.
function observationEvidence(record: ExecutionRecord, query: unknown, compareActivity = false): unknown {
  const envelope = parseJsonRecord(record.observation)
  if (!envelope || envelope['observation_compacted'] || envelope['execution']) return
  const output = asRecord(asRecord(envelope['data'])?.['output'])
  const result = asRecord(output?.['result']) ?? output
  if (!result || result['success'] === false) return

  if (record.function === WINDOW_LIST) {
    const inventory = asRecord(result['result']) ?? result
    if (Array.isArray(inventory['windows']) && !inventory['truncated'] && !inventory['degraded']) {
      return inventory['windows']
    }
    return
  }

  if (record.function === BROWSER_RUN) {
    // A batch may perform real work even when its printed output is constant.
    if (result['browser_actions'] || (!compareActivity && result['input_activity_path']) || result['pointer_events'] ||
        result['output_truncated'] || record.modelFileCount) return
    const stdout = result['stdout']
    if (typeof stdout === 'string' && stdout.trim()) return [stdout, result['stderr'], result['observation']]
    return
  }
  if (record.function === BROWSER_INSPECT) {
    const page = asRecord(result['observation'])
    if (page?.['tab_id'] && page['state_id']) return page
    return
  }

  const state = asRecord(result['result']) ?? result
  if (!state['pid'] || !state['window_id'] || state['degraded'] || state['truncated'] ||
      state['tree_diff'] || state['success'] === false) return
  const tree = state['tree_markdown']
  const visual = state['visual_state_id']
  if (!visual && record.modelFileCount) return
  if (!visual && !hasText(tree)) {
    // A filtered AX search can return no matches even though the window has
    // controls. Compare that search result, never infer that the task succeeded.
    if (!hasText(query) || state['truncated'] !== false || !Array.isArray(state['elements']) ||
        state['elements'].length || state['returned_element_count'] !== 0 || state['omitted_element_count'] !== 0 ||
        typeof state['total_element_count'] !== 'number' || state['total_element_count'] <= 0) return

    const evidence = { ...state }
    delete evidence['snapshot_id']
    delete evidence['invalidated_snapshot_ids']
    return evidence
  }
  return [state['pid'], state['window_id'], tree, visual]
}

/**
 * A successful refresh between refusals only resets retries if it adds evidence.
 * Missing or partial evidence cannot establish that an action made no progress.
 */
export function repeatsInteractionRead(history: ExecutionRecord[]): boolean {
  const current = history.at(-1)
  if (!current || current.status !== 'success' || !UI_OBSERVATIONS.has(current.function)) return false

  for (let offset = 2; offset <= AGENT_COMPUTER_USE_RECENT_ACTION_LIMIT; offset++) {
    const previous = history.at(-offset)
    if (!previous || !isInterfaceExecution(previous.function)) return false
    if (previous.status === 'error') continue
    if (previous.function !== current.function ||
        (previous.startedAt !== undefined && Date.now() - previous.startedAt > OBSERVATION_BURST_MS)) return false

    const args = parseJsonRecord(current.requestedToolInput)
    if (!args || !isDeepStrictEqual(args, parseJsonRecord(previous.requestedToolInput))) return false
    const evidence = observationEvidence(current, args['query'])
    return evidence !== undefined && isDeepStrictEqual(evidence, observationEvidence(previous, args['query']))
  }
  return false
}

// Window reads and browser scripts can alternate indefinitely. Require
// unchanged evidence on both legs and exclude recorded browser input.
function repeatsObservation(history: ExecutionRecord[], name: string, input: string): boolean {
  if (!UI_OBSERVATIONS.has(name) || history.length < UNCHANGED_OBSERVATION_LIMIT) {
    return false
  }
  const args = parseJsonRecord(input)
  const last = history.at(-1)
  const browserPair = name === BROWSER_RUN && last?.function === name &&
    !isDeepStrictEqual(parseJsonRecord(last.requestedToolInput), args)
  const width = last?.function === name && !browserPair ? 1 : 2
  const count = width * UNCHANGED_OBSERVATION_LIMIT
  if (!args || history.length < count || (width > 1 && !browserPair && !WINDOW_READS.has(name))) {
    return false
  }

  const recent = history.slice(-count)
  const start = recent[0]?.startedAt
  if ((start !== undefined && Date.now() - start > OBSERVATION_BURST_MS) ||
      recent[0]?.function !== name || !isDeepStrictEqual(parseJsonRecord(recent[0].requestedToolInput), args)) {
    return false
  }

  for (let offset = 0; offset < width; offset++) {
    const first = recent[offset]!
    const parameters = parseJsonRecord(first.requestedToolInput)
    if (!parameters || (width > 1 && (browserPair ? first.function !== BROWSER_RUN : !WINDOW_READS.has(first.function)))) {
      return false
    }
    const evidence = observationEvidence(first, parameters['query'])
    if (evidence === undefined) {
      return false
    }
    for (let index = offset; index < count; index += width) {
      const record = recent[index]!
      if (record.status !== 'success' || record.function !== first.function ||
          !isDeepStrictEqual(parseJsonRecord(record.requestedToolInput), parameters) ||
          (index !== offset && !isDeepStrictEqual(observationEvidence(record, parameters['query']), evidence))) {
        return false
      }
    }
  }
  return true
}

/**
 * Blocks equivalent input after repeated refusals or unchanged uncertain results.
 */
export function getComputerUseRetryBlocker(
  executionHistory: ExecutionRecord[],
  qualifiedName: string,
  requestedToolInput: string
): string | null {
  const last = executionHistory.at(-1)
  // A focus click may have succeeded before typing was refused. Compare
  // the full request before expanding batches into independently retried steps.
  if (last?.status === 'error' && last.function === qualifiedName &&
      qualifiedName.startsWith(COMPUTER_USE_DEVICE_TOOL + '.') &&
      findNestedString(parseJsonRecord(last.observation), 'error_code') === TEXT_FOCUS_UNVERIFIED &&
      isDeepStrictEqual(parseJsonRecord(last.requestedToolInput), parseJsonRecord(requestedToolInput))) {
    return 'Inspect the focused field before retrying. No text was sent. Do not replay the completed steps.'
  }

  // Invalid batches have no executed steps to match below. Return the same
  // correction as the device before starting a worker or disturbing a live view.
  const act = qualifiedName === COMPUTER_USE_DEVICE_TOOL + '.' + COMPUTER_USE_FOCUSED_SEQUENCE_NAME
  const drag = qualifiedName === COMPUTER_USE_DEVICE_TOOL + '.' + COMPUTER_USE_DRAG_ELEMENTS_NAME
  const click = qualifiedName === COMPUTER_USE_DEVICE_TOOL + '.click'
  const request = act || drag || click ? parseJsonRecord(requestedToolInput) : null
  if (drag && request && last?.status === 'success' && last.function.startsWith(COMPUTER_USE_DEVICE_TOOL + '.')) {
    const state = desktopState(parseJsonRecord(last.observation) ?? {})
    if (state && state['pid'] === request['pid'] && state['window_id'] === request['window_id'] &&
        (asRecord(state['capture_target'])?.['live_view'] ||
          (state['snapshot_id'] && state['screenshot_frame_valid'] !== true))) {
      return 'No drag was sent. Observe this window with live=false, include_screenshot=true and no query. Use both fresh element tokens from that capture.'
    }
  }
  let pixelInput = click && request?.['x'] !== undefined
  // Root required fields are checked against the callable schema by the loop.
  if (act && request && 'target' in request) {
    const target = asRecord(request['target'])
    if (target?.['live_view'] && last?.function === qualifiedName && last.status === 'error') {
      const receipt = parseJsonRecord(last.observation)
      const refreshed = asRecord(desktopState(receipt ?? {})?.['capture_target'])
      if (refreshed && refreshed['pid'] === target['pid'] && refreshed['window_id'] === target['window_id'] &&
          hasText(refreshed['live_view']) && refreshed['live_view'] !== target['live_view'] &&
          findNestedString(receipt, 'error_code') === LIVE_INPUT_NOT_SENT) {
        return 'No input was sent. This live view expired. Locate the control again in the returned frame and copy its entire capture_target.'
      }
    }
    try {
      const steps = expandFocusedSteps(request)
      const first = asRecord(steps[0])
      pixelInput = request['points'] != null || asRecord(first?.['parameters'])?.['x'] !== undefined
      if (target?.['kind'] === 'window' && last?.function.startsWith(COMPUTER_USE_DEVICE_TOOL + '.')) {
        const state = desktopState(parseJsonRecord(last.observation) ?? {})
        if (state && state['pid'] === target['pid'] && state['window_id'] === target['window_id']) {
          const liveView = asRecord(state['capture_target'])?.['live_view']
          const tokens = steps.map((step) => asRecord(asRecord(step)?.['parameters'])?.['element_token']).filter(hasText)
          if (hasText(liveView) && tokens.length) {
            return 'No input was sent. Use the latest live capture_target and a row from that view. For element tokens or custom actions, observe this window with live=false first.'
          }
          const invalidated = state['invalidated_snapshot_ids']
          if (Array.isArray(invalidated) && tokens.some((token) =>
            invalidated.some((id) => hasText(id) && token.startsWith(id + ':')))) {
            return 'No input was sent. That snapshot expired. Locate the control again using the current snapshot and its own token.'
          }
        }
      }
    } catch (error) {
      return error instanceof Error ? error.message : 'Invalid act input. No input was sent.'
    }
  }
  if (act || click) {
    for (const previous of executionHistory.slice(-AGENT_COMPUTER_USE_RECENT_ACTION_LIMIT).reverse()) {
      if (previous.status !== 'error' || !previous.function.startsWith(COMPUTER_USE_DEVICE_TOOL + '.')) {
        break
      }
      if (findNestedString(parseJsonRecord(previous.observation), 'error_code') !== 'unsupported_control_action') {
        continue
      }
      // A rejected token produces no screenshot. Do not reuse older pixels
      // or switch from a window to the desktop without fresh evidence.
      if (pixelInput) {
        return 'No input was sent. Observe the intended target with live=false and include_screenshot=true before using pixels. Use drag_elements for a move between two visible controls.'
      }
      if (previous.function === qualifiedName && previous.requestedToolInput &&
          isDeepStrictEqual(parseJsonRecord(previous.requestedToolInput), request)) {
        return 'Computer-use retry blocked. This control does not support the requested action. Select a listed action or obtain a fresh observation for another route.'
      }
    }
  }
  // Give the caller a correction before dispatch. Never bind an element to
  // the foreground window or silently fill a missing target on its behalf.
  if (qualifiedName === COMPUTER_USE_DEVICE_TOOL + '.click' && last?.status === 'success' &&
      last.function.startsWith(COMPUTER_USE_DEVICE_TOOL + '.')) {
    const input = parseJsonRecord(requestedToolInput)
    const token = input?.['element_token']
    if (input && hasText(token) && !input['target'] && input['pid'] === undefined &&
        input['window_id'] === undefined && input['scope'] !== 'desktop') {
      const state = desktopState(parseJsonRecord(last.observation) ?? {})
      const snapshot = state?.['snapshot_id']
      if (state && !state['degraded'] && state['success'] !== false &&
          hasText(snapshot) && token.startsWith(snapshot + ':') &&
          Number.isSafeInteger(state['pid']) && Number(state['pid']) > 0 &&
          Number.isSafeInteger(state['window_id']) && Number(state['window_id']) > 0) {
        return JSON.stringify({
          status: 'error', effect: 'not_sent', error_code: 'missing_window_target',
          required_target: { kind: 'window', pid: state['pid'], window_id: state['window_id'] },
          message: 'Supply this target alongside the element_token if the observed window is still intended.'
        })
      }
    }
  }
  // Changing a page filter cannot resolve a missing tab selection. Allow
  // another implicit read after intervening work or a change outside Leon.
  if (qualifiedName === BROWSER_INSPECT && last?.function === BROWSER_INSPECT && last.status === 'error' &&
      (last.startedAt === undefined || Date.now() - last.startedAt <= OBSERVATION_BURST_MS)) {
    const tab = parseJsonRecord(requestedToolInput)?.['tab_id']
    const envelope = parseJsonRecord(last.observation)
    const output = asRecord(asRecord(envelope?.['data'])?.['output'])
    const page = asRecord(asRecord(output?.['result'])?.['observation'])
    if ((!hasText(tab) || tab === 'current') && page?.['requires_tab_selection'] === true) {
      return 'Inspect with the matching tab_id from the previous result. If the target is unclear, ask which tab to use.'
    }
  }
  if (repeatsObservation(executionHistory, qualifiedName, requestedToolInput)) {
    if (qualifiedName === BROWSER_RUN || qualifiedName === BROWSER_INSPECT) {
      return `Computer-use retry blocked: repeated calls returned unchanged evidence. ${BROWSER_LINK_RECOVERY}`
    }
    return 'Computer-use retry blocked: repeated calls returned unchanged evidence. Use the result already available. If work remains, try a different grounded action, a bounded wait for a specific change, or another suitable tool. Do not claim an unverified outcome.'
  }
  const candidates = parseComputerUseExecutions({
    function: qualifiedName,
    requestedToolInput,
    status: 'success',
    observation: '{}'
  }, true).filter((action) => COMPUTER_USE_RETRY_ACTIONS.has(action.action))
  if (candidates.length === 0) return null

  const first = candidates[0]
  if (first && qualifiedName.startsWith(COMPUTER_USE_DEVICE_TOOL + '.') &&
      repeatsForegroundRefusal(executionHistory, first)) {
    return 'Computer-use retry blocked because the foreground changed and no input was sent. Inspect the front window or use a different verified control. Do not repeat this input.'
  }

  const history = executionHistory
    .flatMap((execution) => parseComputerUseExecutions(execution))
  if (act && first && candidates.length === 1 && repeatsWindowPath(history, first)) {
    return 'No input was sent. These controls already led through the same screens. Check earlier results against the request before restarting. Use a different supported action for any remaining change or report what remains unverified.'
  }
  // Full-screen pixels can change for unrelated reasons. Require independent,
  // consecutive clicks at the exact same point before asking for a new route.
  if (act && first?.action === 'click' && candidates.length === 1 &&
      asRecord(request?.['target'])?.['kind'] === 'desktop' && first.x !== undefined && first.y !== undefined) {
    const recent = history.slice(-AGENT_COMPUTER_USE_UNVERIFIED_ACTION_THRESHOLD)
    const start = executionHistory.at(-AGENT_COMPUTER_USE_UNVERIFIED_ACTION_THRESHOLD)?.startedAt
    if (start !== undefined && Date.now() - start <= OBSERVATION_BURST_MS &&
        countObservations(recent) === AGENT_COMPUTER_USE_UNVERIFIED_ACTION_THRESHOLD &&
        recent.every((step) => step.capture && step.effectUnverifiable && !step.effectConfirmed &&
          step.x === first.x && step.y === first.y && isEquivalentAction(step, first))) {
      return 'Computer-use retry blocked: the same desktop click was sent repeatedly without confirmation. Inspect the window controls, verify the edited values and use a different control for any remaining change.'
    }
  }
  const live = !!asRecord(request?.['target'])?.['live_view']
  for (const candidate of candidates) {
    if (qualifiedName.startsWith(COMPUTER_USE_DEVICE_TOOL + '.') && repeatsFailedInput(executionHistory, candidate)) {
      return 'Computer-use retry blocked: the same input failed on two passes through this sequence. Stop repeating it. Use a different authorized route or report the completed work and any remaining uncertainty.'
    }
    let failedAttempts = 0
    let failureCode: string | undefined
    let latestVisualStateId: string | undefined
    for (const previous of [...history].reverse()) {
      if (previous.targetKey !== candidate.targetKey) continue
      // Refocusing can resolve a delivery refusal without changing pixels.
      if (previous.focusRecovered) break
      // Changing pixels and fresh handles do not prove progress. A fresh
      // non-live observation, however, offers a different input route.
      if (previous.failureCode === LIVE_INPUT_NOT_SENT) {
        if (!live) {
          break
        }
      } else if (previous.visualStateId) {
        latestVisualStateId ??= previous.visualStateId
        if (latestVisualStateId !== previous.visualStateId) break
      }
      if (!COMPUTER_USE_RETRY_ACTIONS.has(previous.action)) continue
      // A different input is a recovery attempt. A repeated structured refusal
      // needs a new route or evidence, even when the driver supplies no image.
      if (!previous.failureCode || !isEquivalentAction(previous, candidate)) break
      failureCode ??= previous.failureCode
      if (previous.failureCode !== failureCode) break
      failedAttempts += 1
    }
    if (failedAttempts >= AGENT_COMPUTER_USE_REPEATED_VISUAL_STATE_THRESHOLD) {
      if (failureCode === LIVE_INPUT_NOT_SENT) {
        return 'No input was sent. Stop live retries. Observe this exact window with live=false and include_screenshot=true, then locate the control again.'
      }
      return `Computer-use retry blocked: equivalent input repeatedly failed with ${failureCode}. Inspect the failure diagnostics and current target, then resolve the cause or use a different grounded control or input route. Do not replay the same failed input. This is not a request for renewed user permission.`
    }
    const repeats = countObservations(getUnchangedStateExecutions(history, candidate.targetKey)
      .filter((previous) => previous.effectUnverifiable &&
        isEquivalentAction(previous, candidate)))
    if (repeats >= AGENT_COMPUTER_USE_REPEATED_VISUAL_STATE_THRESHOLD) {
      return 'Computer-use retry blocked: equivalent input repeatedly produced the same unverified visual state. Inspect the existing capture and recovery diagnostics, then use a different grounded control or input route. Another unchanged screenshot does not justify replaying this action. This is not a request for renewed user permission.'
    }
  }
  return null
}
