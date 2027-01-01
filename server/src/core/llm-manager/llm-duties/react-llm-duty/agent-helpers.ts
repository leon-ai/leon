import { TOOLKIT_REGISTRY } from '@/core'
import { LogHelper } from '@/helpers/log-helper'

import { CHARS_PER_TOKEN, DUTY_NAME, SHELL_COMMAND } from './agent-constants'
import { completeCommandEvidence } from './agent-context-budget'
import type {
  ExecutionRecord,
  LLMCaller
} from './agent-types'
import { asRecord, parseToolCallArguments } from './agent-utils'
import type { AgentToolTranscriptMessage } from '@/core/llm-manager/types'

const TOOLKIT_CONTEXT_SUMMARY_MAX_CHARS = 180
const ARTIFACT_PATH_INPUT_FIELD = 'outputLogPath'
const ARTIFACT_OPTIONS_INPUT_FIELD = 'options'
const ARTIFACT_OFFSET_INPUT_FIELD = 'offsetChars'
const ARTIFACT_MAX_CHARS_INPUT_FIELD = 'maxChars'
const SHELL_SUCCESS_CHAIN = '&&'

interface DuplicateInputMatch {
  stepNumber: number
  stepLabel: string | null
}

interface ArtifactReadRange {
  path: string
  start: number
  end: number
}

function normalizeStepLabel(label: string | null | undefined): string {
  if (!label) {
    return ''
  }

  return label.trim().toLowerCase().replace(/\s+/g, ' ')
}

function stableSerialize(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableSerialize(item)).join(',')}]`
  }

  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, val]) => `"${key}":${stableSerialize(val)}`)
    return `{${entries.join(',')}}`
  }

  return JSON.stringify(value)
}

function isContextRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Appends changed host state while preserving earlier cacheable messages.
 * Missing state after compaction naturally restores the complete snapshot.
 * Object fields carry shallow keyed deltas; arrays and scalars replace a field.
 */
export function appendAgentRuntimeContext(
  transcript: AgentToolTranscriptMessage[],
  context: Record<string, unknown>
): void {
  const previous: Record<string, unknown> = {}

  for (const message of transcript) {
    if (message.role === 'user' && message.runtimeContext) {
      for (const [key, value] of Object.entries(message.runtimeContext)) {
        previous[key] = isContextRecord(value) && isContextRecord(previous[key])
          ? { ...previous[key], ...value }
          : value
      }
    }
  }

  const changes: Record<string, unknown> = {}

  for (const [key, value] of Object.entries(context)) {
    // Empty guidance and inactive features have nothing to clear on first use.
    // Keep explicit snapshots (including empty lists), flags and zero budgets.
    if (!Object.hasOwn(previous, key) && (
      value === null || value === '' || (isContextRecord(value) && Object.keys(value).length === 0)
    )) {
      continue
    }

    if (isContextRecord(value) && isContextRecord(previous[key])) {
      // Guidance is keyed by source, so discovering one capability appends only
      // that capability's instructions instead of the entire loaded catalog.
      const prior = previous[key]
      const delta = Object.fromEntries(Object.entries(value).filter(([name, entry]) =>
        stableSerialize(prior[name]) !== stableSerialize(entry)
      ))

      if (Object.keys(delta).length > 0) {
        changes[key] = delta
      }
    } else if (stableSerialize(previous[key]) !== stableSerialize(value)) {
      changes[key] = value
    }
  }

  const changedKeys = Object.keys(changes)
  const last = transcript.at(-1)

  // Keep a follow-up as the last message when only the turn timer changed.
  // Real budget or context changes still carry the current timing.
  if (
    last?.role === 'user' && !last.runtimeContext &&
    changedKeys.length === 1 && changedKeys[0] === 'elapsed_ms' && 'elapsed_ms' in previous
  ) {
    return
  }

  if (changedKeys.length > 0) {
    transcript.push(agentRuntimeMessage(structuredClone(changes)))
  }
}

/** Keep the model-facing text and structured host context in sync. */
export function agentRuntimeMessage(context: Record<string, unknown>): AgentToolTranscriptMessage {
  return {
    role: 'user',
    content: `<agent_runtime_context>\n${JSON.stringify(context)}\n</agent_runtime_context>`,
    runtimeContext: context
  }
}

/**
 * Compare equivalent JSON arguments independently of object property order.
 */
export function normalizeToolInputForComparison(toolInput: string): string {
  const trimmed = toolInput.trim()
  if (!trimmed) {
    return ''
  }

  const parsed = parseToolCallArguments(trimmed)
  if (parsed) {
    return stableSerialize(parsed)
  }

  return trimmed.replace(/\s+/g, ' ')
}

function extractRequestedToolInputFromObservation(
  observation: string
): string | null {
  const parsed = parseToolCallArguments(observation)
  if (!parsed) {
    return null
  }

  const requestedInput = parsed['requested_input']
  if (typeof requestedInput === 'string' && requestedInput.trim()) {
    return requestedInput
  }

  const parsedInput = parsed['requested_parsed_input']
  if (parsedInput && typeof parsedInput === 'object') {
    try {
      return JSON.stringify(parsedInput)
    } catch {
      return String(parsedInput)
    }
  }

  return null
}

function getExecutionRequestedToolInput(execution: ExecutionRecord): string | null {
  if (execution.requestedToolInput && execution.requestedToolInput.trim()) {
    return execution.requestedToolInput
  }

  return extractRequestedToolInputFromObservation(execution.observation)
}

function readArtifactRange(toolInput: string): ArtifactReadRange | null {
  const parsed = parseToolCallArguments(toolInput)
  const path = parsed?.[ARTIFACT_PATH_INPUT_FIELD]
  if (typeof path !== 'string' || !path.trim()) {
    return null
  }

  const optionsValue = parsed?.[ARTIFACT_OPTIONS_INPUT_FIELD]
  const options =
    optionsValue &&
    typeof optionsValue === 'object' &&
    !Array.isArray(optionsValue)
      ? (optionsValue as Record<string, unknown>)
      : {}
  const offset = options[ARTIFACT_OFFSET_INPUT_FIELD]
  const maxChars = options[ARTIFACT_MAX_CHARS_INPUT_FIELD]
  const start = typeof offset === 'number' && offset >= 0 ? offset : 0
  const length =
    typeof maxChars === 'number' && maxChars > 0
      ? maxChars
      : Number.POSITIVE_INFINITY

  return {
    path: path.trim(),
    start,
    end: start + length
  }
}

function artifactReadRangesOverlap(
  previousInput: string,
  candidateInput: string
): boolean {
  const previousRange = readArtifactRange(previousInput)
  const candidateRange = readArtifactRange(candidateInput)
  return Boolean(
    previousRange &&
      candidateRange &&
      previousRange.path === candidateRange.path &&
      previousRange.start < candidateRange.end &&
      candidateRange.start < previousRange.end
  )
}

/**
 * Appending a check to an already successful command runs the action again.
 * Compare the entire original command literally, preserving quoting and arguments.
 * Output capture and timeout options do not change the requested operation.
 */
function repeatsShellCommand(
  previousInput: string,
  candidateInput: string,
  observation: string
): boolean {
  const previous = parseToolCallArguments(previousInput)
  const candidate = parseToolCallArguments(candidateInput)
  const command = previous?.['command']
  const next = candidate?.['command']

  if (typeof command !== 'string' || !command.trim() ||
      typeof next !== 'string' || !next.startsWith(command)) {
    return false
  }

  const cwd = asRecord(previous?.['options'])?.['cwd']
  const nextCwd = asRecord(candidate?.['options'])?.['cwd']

  if (cwd !== nextCwd) {
    return false
  }
  if (next === command) {
    return true
  }
  if (!next.slice(command.length).trimStart().startsWith(SHELL_SUCCESS_CHAIN)) {
    return false
  }

  // Pending batch entries have no observation. Serialize them, then require
  // a completed result so silent shell setup can still precede another command.
  return !observation || Boolean(completeCommandEvidence(parseToolCallArguments(observation))?.stdout.trim())
}

/**
 * Check both pending batch inputs and completed calls before issuing more work.
 */
export function findDuplicateToolInputMatch(
  history: ExecutionRecord[],
  functionName: string,
  currentStepLabel: string,
  candidateToolInput: string,
  isReadOnlyFunction?: (functionName: string) => boolean
): DuplicateInputMatch | null {
  const normalizedCandidate = normalizeToolInputForComparison(candidateToolInput)
  if (!normalizedCandidate) {
    return null
  }

  const normalizedCurrentStepLabel = normalizeStepLabel(currentStepLabel)

  for (let index = history.length - 1; index >= 0; index -= 1) {
    const execution = history[index]
    if (!execution) {
      continue
    }

    const executionStepLabel = normalizeStepLabel(execution.stepLabel)
    const sameStep = !normalizedCurrentStepLabel || !executionStepLabel ||
      executionStepLabel === normalizedCurrentStepLabel
    if (execution.status === 'success' && execution.function === functionName && sameStep) {
      const requestedInput = getExecutionRequestedToolInput(execution)
      const normalizedRequested = requestedInput
        ? normalizeToolInputForComparison(requestedInput)
        : null

      if (normalizedRequested && (
        normalizedRequested === normalizedCandidate ||
        (functionName === SHELL_COMMAND
          ? repeatsShellCommand(requestedInput!, candidateToolInput, execution.observation)
          : artifactReadRangesOverlap(requestedInput!, candidateToolInput))
      )) {
        // Concurrent results retain emitted order, not completion order. A read
        // overlapping an earlier-emitted mutation is not a reusable snapshot.
        const startedAt = execution.startedAt
        if (isReadOnlyFunction && startedAt !== undefined &&
            history.slice(0, index).some((earlier) =>
              !isReadOnlyFunction(earlier.function) &&
              earlier.completedAt !== undefined && earlier.completedAt >= startedAt
            )) {
          return null
        }

        return { stepNumber: index + 1, stepLabel: execution.stepLabel ?? null }
      }
    }

    // Mutations and unknown operations can change previously observed state,
    // even when they report failure after partially executing.
    if (isReadOnlyFunction && !isReadOnlyFunction(execution.function)) {
      return null
    }
  }

  return null
}

function extractContextSummary(content: string, maxChars: number): string | null {
  const firstSummaryLine = content
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.startsWith('>'))
  const fallbackLine = content
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0)
  const summarySource = firstSummaryLine || fallbackLine || ''
  if (!summarySource) {
    return null
  }

  const normalized = summarySource
    .replace(/^>\s*/, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!normalized) {
    return null
  }

  return normalized.length > maxChars
    ? `${normalized.slice(0, maxChars - 3).trimEnd()}...`
    : normalized
}

/** Summarize toolkit context, optionally limited to current snapshots. */
export function buildToolkitContextSection(
  caller: LLMCaller,
  toolkitId: string,
  mode?: 'cached'
): string {
  const injectedContextFiles = [
    ...new Set(TOOLKIT_REGISTRY.getToolkitContextFiles(toolkitId))
  ]
  const summaryLines = injectedContextFiles
    .map((filename) => {
      const content = caller.getContextFileContent(filename, mode)?.trim() || ''
      if (!content) {
        return null
      }

      const clipped = extractContextSummary(
        content,
        TOOLKIT_CONTEXT_SUMMARY_MAX_CHARS
      )
      if (!clipped) {
        return null
      }

      return `- ${filename}: ${clipped}`
    })
    .filter((line): line is string => Boolean(line))

  const toolkitContext = summaryLines.join('\n')
  const contextCharCount = toolkitContext.length
  const estimatedContextTokens = Math.ceil(
    contextCharCount / CHARS_PER_TOKEN
  )

  LogHelper.title(`${DUTY_NAME} / execution`)
  LogHelper.debug(
    `Toolkit context injection [${toolkitId}] files=${injectedContextFiles.length > 0 ? injectedContextFiles.join(', ') : 'none'} | chars=${contextCharCount} | est_tokens=${estimatedContextTokens}`
  )

  if (summaryLines.length === 0) {
    return 'Toolkit Context: none'
  }

  return `Toolkit Context Summary:\n${toolkitContext}`
}
