import type {
  AgentToolTranscriptMessage,
  OpenAITool,
  OpenAIToolCall
} from '@/core/llm-manager/types'
import { ToolExecutionState } from '@/core/tool-manager/tool-execution-manager'
import { LLMProviders } from '@/core/llm-manager/types'
import { BROWSER_USE_TOOLKIT_ID, COMPUTER_USE_TOOLKIT_ID } from '@@/bridges/runtime/contracts/device-execution'
import type { ContextTokenBreakdown } from '../../llm-usage/context-usage'
import { runTurnPhase, TurnPhase } from '../../../turn-lifecycle/observability/timing'
import { AGENT_IMAGE_BATCH_MAX_BYTES, OLDER_UI_OBSERVATION_MAX_CHARS, TOOL_RESULT_INLINE_MAX_CHARS } from '@/constants'
import {
  LOCAL_LLM_CONTEXT_WINDOW_TOKENS,
  isLocalLLMProvider,
  resolveAgentBudgetContextWindowTokens
} from '@/core/llm-manager/model-context-windows'

import {
  AGENT_CONTEXT_RECOVERY_BUDGET_RATIO,
  AGENT_LOCAL_CONTEXT_SAFETY_MARGIN_RATIO,
  AGENT_RECENT_TOOLKIT_SCHEMA_LIMIT,
  AGENT_RECENT_TOOL_IMAGE_LIMIT,
  AGENT_SKILL_TOOL_NAME,
  AGENT_TOOLKIT_LOADER_NAME,
  AGENT_TOOL_IMAGE_REMOVAL_BATCH_SIZE,
  AGENT_MODEL_IMAGE_ESTIMATED_TOKENS,
  FILE_INVENTORY,
  SHELL_COMMAND,
  CHARS_PER_TOKEN
} from './agent-constants'

const TOOL_NAME_SEPARATOR = '__'
const COMMAND_TOOL_NAME = SHELL_COMMAND.replaceAll('.', TOOL_NAME_SEPARATOR)
const FILE_INVENTORY_TOOL_NAME = FILE_INVENTORY.replaceAll('.', TOOL_NAME_SEPARATOR)
export const UI_TOOLKIT_IDS = [COMPUTER_USE_TOOLKIT_ID, BROWSER_USE_TOOLKIT_ID] as const
const SUMMARY_RECENT_EXCHANGES = 8
const RETAINED_RESULT_PREVIEW_MAX_CHARS = 4_096
const ARCHIVED_RESULT_REPLAY_MAX_CHARS = TOOL_RESULT_INLINE_MAX_CHARS
const IMPLICIT_SOURCE_INLINE_MAX_CHARS = Math.floor(TOOL_RESULT_INLINE_MAX_CHARS / 3)
const COMPLETED_COMMAND_INLINE_MAX_BYTES = 64 * 1_024
const COMMAND_OUTPUT_PREVIEW_MAX_CHARS = RETAINED_RESULT_PREVIEW_MAX_CHARS
const MAX_RETAINED_TOOL_IMAGE_BYTES = 1_024 * 1_024

interface AgentModelContextParams {
  transcript: AgentToolTranscriptMessage[]
  systemPrompt: string
  tools: OpenAITool[]
  compactionTriggerTokens: number
  forceCompaction?: boolean
  preserveToolSchemas?: boolean
}

export interface PreparedAgentModelContext {
  transcript: AgentToolTranscriptMessage[]
  tools: OpenAITool[]
  estimatedInputTokensBeforePreparation: number
  estimatedInputTokens: number
  contextTokenBreakdown: ContextTokenBreakdown
  wasCompacted: boolean
}

type AssistantToolCallMessage = Extract<
  AgentToolTranscriptMessage,
  { role: 'assistant' }
> & { toolCalls: OpenAIToolCall[] }

type ToolTranscriptMessage = Extract<
  AgentToolTranscriptMessage,
  { role: 'tool' }
>

interface CompletedToolExchange {
  startIndex: number
  endIndex: number
  assistantMessage: AssistantToolCallMessage
  toolMessages: ToolTranscriptMessage[]
}

/**
 * Reduce the variable part of a rejected request. Summarizing the transcript
 * cannot shrink the system instructions or the schemas needed to continue.
 * The endpoint's recovery ceiling still applies to the entire request.
 */
export function resolveAgentContextRecoveryTriggerTokens(
  provider: LLMProviders,
  contextWindowTokens?: number,
  failedInputTokens?: number,
  fixedInputTokens = 0
): number {
  const capacity = resolveAgentBudgetContextWindowTokens(provider, contextWindowTokens)
  const ceiling = capacity * AGENT_CONTEXT_RECOVERY_BUDGET_RATIO
  const input = failedInputTokens ?? capacity
  const fixed = Math.min(input, fixedInputTokens)
  const target = fixed + (input - fixed) * AGENT_CONTEXT_RECOVERY_BUDGET_RATIO

  return Math.max(1, Math.floor(Math.min(ceiling, target)))
}

/**
 * Gives local models the context capacity left after the prepared prompt and
 * a tokenizer-estimation margin. Remote calls use their provider/SDK defaults,
 * including recovery: a fixed retry ceiling can be lower than those defaults.
 */
export function resolveAgentMaxOutputTokens(
  provider: LLMProviders,
  estimatedInputTokens: number
): number | undefined {
  if (!isLocalLLMProvider(provider)) {
    return undefined
  }

  const safetyMarginTokens = Math.floor(
    LOCAL_LLM_CONTEXT_WINDOW_TOKENS *
      AGENT_LOCAL_CONTEXT_SAFETY_MARGIN_RATIO
  )
  const boundedInputTokens = Math.max(Math.floor(estimatedInputTokens), 0)

  return Math.max(
    LOCAL_LLM_CONTEXT_WINDOW_TOKENS -
      boundedInputTokens -
      safetyMarginTokens,
    1
  )
}

function estimateTokens(value: string): number {
  return value ? Math.ceil(value.length / CHARS_PER_TOKEN) : 0
}

/**
 * Estimates the complete request, excluding encoded image bytes.
 */
export function estimateAgentInputTokens(
  transcript: AgentToolTranscriptMessage[],
  systemPrompt: string,
  tools: OpenAITool[]
): number {
  return sumContextTokens(estimateContextTokens(transcript, systemPrompt, tools))
}

function sumContextTokens(breakdown: ContextTokenBreakdown): number {
  return breakdown.transcript + breakdown.system + breakdown.tools + breakdown.images + breakdown.compaction
}

function estimateContextTokens(
  transcript: AgentToolTranscriptMessage[],
  systemPrompt: string,
  tools: OpenAITool[]
): ContextTokenBreakdown {
  let imageCount = 0
  let compactionTokens = 0
  const serializedTranscript = JSON.stringify(transcript, (key, value) => {
    // The tool estimate already accounts for the live definitions.
    if (key === 'runtimeContext' || key === 'providerMessage' || key === 'localToolDefinitions') {
      return undefined
    }
    if (value?.role === 'assistant' && value.compactionContext) {
      compactionTokens += value.compactionContext.estimatedTokens
      return { role: 'assistant', content: '' }
    }

    if (key === 'dataBase64' && typeof value === 'string') {
      imageCount += 1
      return ''
    }
    return value
  })

  return {
    transcript: estimateTokens(serializedTranscript),
    compaction: compactionTokens,
    images: imageCount * AGENT_MODEL_IMAGE_ESTIMATED_TOKENS,
    system: estimateTokens(systemPrompt),
    tools: estimateTokens(JSON.stringify(tools))
  }
}

/**
 * Keeps recent tool images and the latest inspection batch without changing
 * saved evidence, textual results, or owner attachments. Older results leave
 * in batches, preserving the prefix between removals with bounded headroom.
 * Oversized previews require a bounded reread; queued inspections stay intact.
 */
export function retainRecentToolImages(
  transcript: AgentToolTranscriptMessage[]
): AgentToolTranscriptMessage[] {
  const withheldPreviews: Array<{ toolCallId: string, filename?: string }> = []
  const retainedImageIndexes = new Set<number>()
  const imageIndexes = transcript.flatMap((message, index) =>
    message.role === 'tool' &&
    message.files?.some((file) => file.mediaType.startsWith('image/'))
      ? [index]
      : []
  )
  const removedCount = Math.floor(
    Math.max(0, imageIndexes.length - AGENT_RECENT_TOOL_IMAGE_LIMIT) /
      AGENT_TOOL_IMAGE_REMOVAL_BATCH_SIZE
  ) * AGENT_TOOL_IMAGE_REMOVAL_BATCH_SIZE

  for (const index of imageIndexes.slice(removedCount)) {
    retainedImageIndexes.add(index)
  }

  // Parallel inspections must reach the model together, even when their batch
  // exceeds the historical image limit.
  const latestImageExchange = findCompletedToolExchanges(transcript).findLast(
    (exchange) => exchange.toolMessages.some((message) =>
      message.files?.some((file) => file.mediaType.startsWith('image/'))
    )
  )
  if (latestImageExchange) {
    for (
      let index = latestImageExchange.startIndex + 1;
      index <= latestImageExchange.endIndex;
      index += 1
    ) {
      retainedImageIndexes.add(index)
    }
  }

  for (const index of imageIndexes) {
    const message = transcript[index]!
    if (message.role === 'tool' && message.files?.some((file) => file.inspectionPending)) {
      retainedImageIndexes.add(index)
    }
  }

  // Token estimates exclude image bytes. Remove older previews independently
  // when their encodings grow too large, keeping the current inspection whole.
  const imageBytes = (index: number): number => {
    const message = transcript[index]!

    return message.role === 'tool' ? message.files
      ?.filter((file) => file.mediaType.startsWith('image/'))
      .reduce((total, file) => total + file.dataBase64.length, 0) ?? 0 : 0
  }
  let retainedBytes = [...retainedImageIndexes].reduce(
    (total, index) => total + imageBytes(index), 0
  )

  for (const index of imageIndexes) {
    if (retainedBytes <= AGENT_IMAGE_BATCH_MAX_BYTES) {
      break
    }
    if (retainedImageIndexes.has(index) &&
      !(transcript[index] as ToolTranscriptMessage).files?.some((file) => file.inspectionPending) &&
      (!latestImageExchange || index < latestImageExchange.startIndex)) {
      retainedImageIndexes.delete(index)
      retainedBytes -= imageBytes(index)
    }
  }

  const projected = transcript.map((message, index) => {
    if (
      message.role !== 'tool' ||
      !message.files?.some((file) => file.mediaType.startsWith('image/'))
    ) {
      return message
    }

    const { files, ...textMessage } = message
    const retainedFiles = files.filter((file) => {
      if (!file.mediaType.startsWith('image/')) {
        return true
      }
      if (!file.inspectionPending &&
        Buffer.byteLength(file.dataBase64, 'base64') > MAX_RETAINED_TOOL_IMAGE_BYTES) {
        withheldPreviews.push({
          toolCallId: message.toolCallId,
          ...(file.filename ? { filename: file.filename } : {})
        })
        return false
      }

      return retainedImageIndexes.has(index)
    })
    if (retainedFiles.length === files.length) {
      return message
    }

    return retainedFiles.length > 0
      ? { ...textMessage, files: retainedFiles }
      : textMessage
  })

  if (withheldPreviews.length > 0) {
    const context = {
      withheld_image_previews: withheldPreviews,
      instruction: 'These tool previews were withheld because their encodings are too large. Their tool observations, source artifacts and canonical previews remain available. Do not claim to have inspected withheld images. Reload the relevant source with a bounded image preview before making visual judgments.'
    }
    projected.push({ role: 'user', content: JSON.stringify(context), runtimeContext: context })
  }

  return projected
}

/**
 * Old screen observations are reloadable evidence, not the current interface.
 * Bound their request-only previews while leaving original history and the
 * semantic continuation summarizer's input intact. Never trim failure details.
 */
export function boundOlderUIObservations(
  transcript: AgentToolTranscriptMessage[],
  recentLimit = SUMMARY_RECENT_EXCHANGES
): AgentToolTranscriptMessage[] {
  let recentTools = 0
  return [...transcript].reverse().map((message) => {
    if (message.role !== 'tool') return message
    recentTools += 1
    if (recentTools <= recentLimit ||
        !UI_TOOLKIT_IDS.some((id) => message.toolName.startsWith(`${id}${TOOL_NAME_SEPARATOR}`)) ||
        message.content.length <= OLDER_UI_OBSERVATION_MAX_CHARS) return message
    try {
      const observation = readRecord(JSON.parse(message.content))
      const outputLogPath = observation?.['output_log_path'] || readRecord(observation?.['data'])?.['output_log_path']
      if (!observation || observation['status'] !== 'success' ||
          observation['observed_tool_failure'] ||
          typeof outputLogPath !== 'string') return message
      return { ...message, content: buildBoundedToolObservation({ ...observation, output_log_path: outputLogPath }, OLDER_UI_OBSERVATION_MAX_CHARS) }
    } catch {
      return message
    }
  }).reverse()
}

/**
 * Keeps both the beginning and ending of oversized agent context text.
 */
export function createAgentTextPreview(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value
  }

  const marker = '\n...[content compacted; use the artifact path or reload the source if exact details are needed]...\n'
  const availableChars = Math.max(maxChars - marker.length, 0)
  const headChars = Math.ceil(availableChars * 0.75)
  const tailChars = availableChars - headChars

  return `${value.slice(0, headChars)}${marker}${value.slice(-tailChars)}`
}

function readRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null
  }

  return value as Record<string, unknown>
}

/**
 * Keeps the first implicit text page small while preserving its exact
 * continuation offset and the source metadata. Call only for saved results.
 */
export function projectImplicitSourcePage(
  output: Record<string, unknown>,
  options: Record<string, unknown> | null = null
): Record<string, unknown> {
  // allowMissing controls absence. Preserve any other requested read options.
  if (options && Object.keys(options).some((key) => key !== 'allowMissing')) {
    return output
  }

  const result = readRecord(output['result'])
  const data = readRecord(result?.['data'])
  const offset = data?.['offsetChars']
  const total = data?.['totalChars']
  const field = typeof data?.['content'] === 'string' ? 'content' : 'text'
  const text = data?.[field]
  if (!result || !data || typeof offset !== 'number' || offset !== 0 ||
    typeof total !== 'number' || typeof text !== 'string' ||
    text.length <= IMPLICIT_SOURCE_INLINE_MAX_CHARS || total < text.length) {
    return output
  }

  // Keep short reads intact. For larger sources, limit the excerpt replayed on each model call.
  const preview = text.slice(0, RETAINED_RESULT_PREVIEW_MAX_CHARS)
  const projected: Record<string, unknown> = {
    ...data,
    [field]: preview,
    // Distinguish a shortened display from a tool that failed to read
    // the requested range. The cursor still describes only visible text.
    ...(data['truncated'] === false && total === text.length && !('preview' in data)
      ? { preview: 'First page of a successful read. Continue only for missing evidence or full coverage.' }
      : {}),
    ...(typeof data['returnedChars'] === 'number' ? { returnedChars: preview.length } : {}),
    truncated: true,
    nextOffsetChars: preview.length
  }
  // The saved identity describes the complete original range.
  delete projected['modelContextId']

  return { ...output, result: { ...result, data: projected } }
}

/**
 * A command that fits can supply a complete collection in one pass. Keep
 * diagnostic tails for outputs that exceed the observation budget.
 */
function projectCommandTail(
  output: Record<string, unknown>,
  result: Record<string, unknown>
): Record<string, unknown> {
  const { stdout, stderr, returncode } = result
  if (typeof stdout === 'string' && typeof stderr === 'string' && typeof returncode === 'number' &&
      stdout.length + stderr.length > COMMAND_OUTPUT_PREVIEW_MAX_CHARS) {
    const stderrLimit = Math.max(COMMAND_OUTPUT_PREVIEW_MAX_CHARS - stdout.length,
      Math.floor(COMMAND_OUTPUT_PREVIEW_MAX_CHARS / 2))
    const stderrPreview = stderr.slice(-stderrLimit)
    const stdoutPreview = stdout.slice(-(COMMAND_OUTPUT_PREVIEW_MAX_CHARS - stderrPreview.length))
    const retained = typeof readRecord(output['execution'])?.['id'] === 'string'

    return { ...output, result: {
      ...result,
      stdout: stdoutPreview,
      stderr: stderrPreview,
      output_truncated: true,
      output_note: retained
        ? 'Output shows the tail of each stream. If omitted lines are needed, query the retained result by execution.id with system_utilities.tool_executions.read.'
        : 'Output shows the tail of each stream. If omitted lines are needed, read the original at output_log_path.'
    } }
  }

  return output
}

/**
 * Keep explicit pages intact so callers can advance the original session cursor.
 */
export function projectCommandSession(
  output: Record<string, unknown>,
  hasRequestedRange: boolean
): Record<string, unknown> {
  const result = readRecord(output['result'])
  const data = readRecord(result?.['data'])

  if (!hasRequestedRange && data && typeof data['sessionId'] === 'string' &&
      typeof data['offsetChars'] === 'number' && typeof data['nextOffsetChars'] === 'number' &&
      typeof data['output'] === 'string' && data['output'].length > COMMAND_OUTPUT_PREVIEW_MAX_CHARS) {
    // Keep the earliest unread page so the next read resumes without a gap.
    return { ...output, result: { ...result, data: {
      ...data,
      output: data['output'].slice(0, COMMAND_OUTPUT_PREVIEW_MAX_CHARS),
      nextOffsetChars: data['offsetChars'] + COMMAND_OUTPUT_PREVIEW_MAX_CHARS,
      hasMore: true
    } } }
  }

  return output
}

/**
 * Keeps a complete tool result in its artifact log while placing only a
 * bounded, useful observation in the model transcript.
 */
export function buildBoundedToolObservation(
  observation: Record<string, unknown>,
  requestedMaxChars?: number
): string {
  const data = readRecord(observation['data'])
  let output = readRecord(data?.['output'])
  const page = readRecord(output?.['result'])
  const execution = readRecord(output?.['execution'])

  // A completed command's final streams supersede its last progress chunk.
  // Keep the live handle and archived output intact for explicit retrieval.
  if (data && output && execution?.['state'] === ToolExecutionState.Completed &&
      typeof execution['id'] === 'string' && typeof page?.['stdout'] === 'string' &&
      typeof page['returncode'] === 'number' && execution['progress']) {
    const handle = { ...execution }
    delete handle['progress']
    output = { ...output, execution: handle }
    observation = {
      ...observation,
      ...(readRecord(observation['execution'])?.['id'] === handle['id'] ? { execution: handle } : {}),
      data: { ...data, output }
    }
  }

  // Complete projections need one lossless representation in the model context.
  // Keep both forms when serialization differs, including unsafe JSON numbers.
  if (
    data && output && page &&
    typeof readRecord(page['execution'])?.['id'] === 'string' &&
    typeof page['content'] === 'string' && page['truncated'] === false &&
    page['content'].trim() === JSON.stringify(page['value'])
  ) {
    const projectedPage = { ...page }
    delete projectedPage['content']
    observation = {
      ...observation,
      data: { ...data, output: { ...output, result: projectedPage } }
    }
  }

  const maxChars = requestedMaxChars ?? TOOL_RESULT_INLINE_MAX_CHARS
  let serialized = JSON.stringify(observation)
  if (serialized.length > maxChars && data && output && page && observation['output_log_path']) {
    // Keep both streams when a completed result fits a single bounded payload.
    // Count the serialized receipts and escaping, and respect explicit replay caps.
    if (requestedMaxChars === undefined && execution?.['state'] === ToolExecutionState.Completed &&
        typeof execution['id'] === 'string' && isSuccessfulCommand(page) &&
        Buffer.byteLength(serialized) <= COMPLETED_COMMAND_INLINE_MAX_BYTES) {
      return serialized
    }

    const preview = projectCommandTail(output, page)
    if (preview !== output) {
      observation = {
        ...observation,
        observation_compacted: true,
        data: { ...data, output: preview }
      }
      serialized = JSON.stringify(observation)
    }
  }

  if (serialized.length <= maxChars) {
    return serialized
  }

  return buildRetainedToolObservation(observation, Math.max(Math.floor(maxChars * 0.7), 1))
}

/** Preserve the source of an archived observation without replaying its entire payload. */
export function buildRetainedToolObservation(
  observation: Record<string, unknown>,
  previewMaxChars?: number
): string {
  const outputLogPath = observation['output_log_path']
  const retainedExecution = readRecord(observation['execution']) ||
    readRecord(readRecord(readRecord(observation['data'])?.['output'])?.['execution'])
  const execution = typeof retainedExecution?.['id'] === 'string'
    ? { id: retainedExecution['id'], state: retainedExecution['state'] }
    : null
  const fileNote = previewMaxChars === undefined
    ? 'The complete tool result is stored at output_log_path. Read only the needed section.'
    : 'The complete tool result is stored at output_log_path. Read only the needed section if the preview is insufficient.'
  const compacted = {
    status: observation['status'],
    ...(observation['raw_status'] !== undefined
      ? { raw_status: observation['raw_status'] }
      : {}),
    message: observation['message'],
    ...(execution ? {
      execution,
      result_note: 'Query the full retained JSON with system_utilities.tool_executions.read using execution.id and options.jq. Do not parse diagnostic logs or rerun completed work.'
    } : {}),
    ...(typeof outputLogPath === 'string' && outputLogPath
      ? {
          output_log_path: outputLogPath,
          artifact_note: execution
            ? 'output_log_path is a diagnostic log; use the retained execution to query structured output.'
            : fileNote
        }
      : {}),
    ...(previewMaxChars === undefined ? {} : {
      data_preview: createAgentTextPreview(
        JSON.stringify(observation['data'] ?? null),
        execution ? Math.min(previewMaxChars, RETAINED_RESULT_PREVIEW_MAX_CHARS) : previewMaxChars
      )
    }),
    ...(observation['observed_tool_failure'] !== undefined
      ? { observed_tool_failure: observation['observed_tool_failure'] }
      : {}),
    observation_compacted: true
  }

  return JSON.stringify(compacted)
}

/**
 * Finds whole tool exchanges that can be retained or projected together.
 */
export function findCompletedToolExchanges(
  transcript: AgentToolTranscriptMessage[]
): CompletedToolExchange[] {
  const exchanges: CompletedToolExchange[] = []

  for (let index = 0; index < transcript.length; index += 1) {
    const message = transcript[index]
    if (
      message?.role !== 'assistant' ||
      !message.toolCalls ||
      message.toolCalls.length === 0
    ) {
      continue
    }

    const toolMessages: ToolTranscriptMessage[] = []
    let endIndex = index
    while (transcript[endIndex + 1]?.role === 'tool') {
      toolMessages.push(transcript[endIndex + 1] as ToolTranscriptMessage)
      endIndex += 1
    }

    const completedToolCallIds = new Set(
      toolMessages.map((toolMessage) => toolMessage.toolCallId)
    )
    if (
      message.toolCalls.every((toolCall) =>
        completedToolCallIds.has(toolCall.id)
      )
    ) {
      exchanges.push({
        startIndex: index,
        endIndex,
        assistantMessage: message as AssistantToolCallMessage,
        toolMessages
      })
      index = endIndex
    }
  }

  return exchanges
}

/**
 * Limits replay of archived results at a completed turn or after a substantial
 * batch of older evidence has accrued. Keep recent exchanges and source handles.
 */
export function projectSettledAgentEvidence(
  transcript: AgentToolTranscriptMessage[],
  atTurnBoundary = false
): AgentToolTranscriptMessage[] {
  const recentExchanges = atTurnBoundary ? 1 : SUMMARY_RECENT_EXCHANGES
  const exchanges = findCompletedToolExchanges(transcript).slice(0, -recentExchanges)
  const replacements = new Map<ToolTranscriptMessage, ToolTranscriptMessage>()
  const archived: Array<{ message: ToolTranscriptMessage, observation: Record<string, unknown> }> = []
  const lastOwnerRequest = atTurnBoundary
    ? transcript.findLastIndex((message) => message.role === 'user' && !message.runtimeContext)
    : -1
  let archivedChars = 0
  let savedChars = 0

  for (const exchange of exchanges) {
    const isArchived = exchange.endIndex < lastOwnerRequest
    for (const message of exchange.toolMessages) {
      if (message.files?.length || typeof message.content !== 'string' ||
        (!isArchived && message.content.length <= RETAINED_RESULT_PREVIEW_MAX_CHARS)) {
        continue
      }

      let observation: Record<string, unknown> | null
      try {
        observation = readRecord(JSON.parse(message.content))
      } catch {
        continue
      }
      if (!observation || observation['status'] !== 'success' ||
        observation['observed_tool_failure'] ||
        (typeof observation['output_log_path'] !== 'string' &&
          typeof readRecord(observation['execution'])?.['id'] !== 'string')) {
        continue
      }

      let content = message.content
      if (!observation['observation_compacted'] && content.length > RETAINED_RESULT_PREVIEW_MAX_CHARS) {
        content = buildBoundedToolObservation(observation, RETAINED_RESULT_PREVIEW_MAX_CHARS)
        replacements.set(message, { ...message, content })
        savedChars += message.content.length - content.length
      }
      if (isArchived) {
        archived.push({ message, observation })
        archivedChars += content.length
      }
    }
  }

  // Repacking a small preview invalidates the cached prefix for every later
  // exchange. Keep it intact when the original archive fits the replay cap.
  if (atTurnBoundary && savedChars < RETAINED_RESULT_PREVIEW_MAX_CHARS &&
      archivedChars + savedChars <= ARCHIVED_RESULT_REPLAY_MAX_CHARS) {
    return transcript
  }

  // Keep recent evidence at full fidelity. Replace the oldest recoverable previews first
  // so a long series of individually small results still has a bounded replay cost.
  for (const { message, observation } of archived) {
    if (archivedChars <= ARCHIVED_RESULT_REPLAY_MAX_CHARS) {
      break
    }
    const previous = replacements.get(message)?.content ?? message.content
    const content = buildRetainedToolObservation(observation)
    const reducedChars = previous.length - content.length
    if (reducedChars > 0) {
      replacements.set(message, { ...message, content })
      archivedChars -= reducedChars
      savedChars += reducedChars
    }
  }

  // Preserve the reusable prefix between batches. The projected view is used
  // as the canonical transcript after a checkpoint so it never shrinks twice.
  if (savedChars <= 0 || (!atTurnBoundary && savedChars < TOOL_RESULT_INLINE_MAX_CHARS)) {
    return transcript
  }

  const projected = transcript.map((message) =>
    message.role === 'tool' ? replacements.get(message) ?? message : message
  )

  // Removing a source can expand later references back into full results.
  // Check the actual text saving before rewriting an active request prefix.
  if (!atTurnBoundary &&
      visibleToolChars(transcript) - visibleToolChars(projected) < RETAINED_RESULT_PREVIEW_MAX_CHARS) {
    return transcript
  }

  return projected
}

/**
 * Measure both views with the same context reuse rules used for inference.
 */
function visibleToolChars(transcript: AgentToolTranscriptMessage[]): number {
  return reuseToolContext(transcript).reduce((total, message) =>
    message.role === 'tool' ? total + message.content.length : total, 0
  )
}

/**
 * Selects an older prefix without splitting parallel tool calls from results.
 * Requiring another tail's worth of work avoids re-summarizing every turn.
 */
export function splitAgentTranscriptForSummary(
  transcript: AgentToolTranscriptMessage[],
  forceCompaction = false,
  recentExchangeLimit = SUMMARY_RECENT_EXCHANGES,
  atTurnBoundary = false
): {
  older: AgentToolTranscriptMessage[]
  visual: AgentToolTranscriptMessage[]
  recent: AgentToolTranscriptMessage[]
} | null {
  const exchanges = findCompletedToolExchanges(transcript)
  let boundary: number
  if (atTurnBoundary || (forceCompaction && exchanges.length === 0)) {
    // Keep the latest owner turn and its tool results together.
    boundary = transcript.findLastIndex((message) =>
      message.role === 'user' && !message.runtimeContext
    )
  } else {
    // Visual inspection pages are also safe boundaries after their work settles.
    const boundaries = [...new Set([
      ...exchanges.map((exchange) => exchange.startIndex),
      ...transcript.flatMap((message, index) =>
        message.role === 'user' && message.runtimeContext?.['visualInspectionBatch']
          ? [index]
          : []
      )
    ])].sort((left, right) => left - right)
    const recentExchanges = forceCompaction
      ? Math.min(recentExchangeLimit, Math.floor(boundaries.length / 2))
      : SUMMARY_RECENT_EXCHANGES
    if (boundaries.length === 0 || boundaries.length < recentExchanges * 2) {
      return null
    }

    // Recovery may summarize all settled work. Leave unfinished calls in the tail.
    boundary = recentExchanges > 0
      ? boundaries[boundaries.length - recentExchanges]!
      : Math.max(
          exchanges.at(-1)?.endIndex ?? -1,
          boundaries.at(-1)!
        ) + 1
  }
  if (boundary <= 0) {
    return null
  }

  // Keep a bounded visual reference even when the recent tail is text-only.
  // Retain whole exchanges so parallel tool results never become orphaned.
  const boundedTranscript = retainRecentToolImages(transcript)
  const visual = findCompletedToolExchanges(boundedTranscript)
    .filter((exchange) =>
      exchange.endIndex < boundary && exchange.toolMessages.some((message) =>
        message.files?.some((file) => file.mediaType.startsWith('image/'))
      )
    )
    .flatMap((exchange) =>
      boundedTranscript.slice(exchange.startIndex, exchange.endIndex + 1)
    )

  return {
    older: boundedTranscript.slice(0, boundary),
    visual,
    recent: boundedTranscript.slice(boundary)
  }
}

/** Read a toolkit ID from a qualified model function, leaving built-ins unscoped. */
export function getToolkitIdFromFunctionName(functionName: string): string | null {
  const separatorIndex = functionName.indexOf(TOOL_NAME_SEPARATOR)
  return separatorIndex > 0 ? functionName.slice(0, separatorIndex) : null
}

/**
 * Read the toolkit selected by a discovery call without executing it.
 */
export function getLoadedToolkitId(toolCallArguments: string): string | null {
  try {
    const parsed = readRecord(JSON.parse(toolCallArguments))
    const toolkitId = parsed?.['toolkit_id']
    return typeof toolkitId === 'string' && toolkitId.trim()
      ? toolkitId.trim()
      : null
  } catch {
    return null
  }
}

function findRecentToolkitIds(
  transcript: AgentToolTranscriptMessage[]
): Set<string> {
  const toolkitIds = new Set<string>()

  for (let index = transcript.length - 1; index >= 0; index -= 1) {
    const message = transcript[index]
    if (message?.role !== 'assistant' || !message.toolCalls) {
      continue
    }

    for (let callIndex = message.toolCalls.length - 1; callIndex >= 0; callIndex -= 1) {
      const toolCall = message.toolCalls[callIndex]!
      const toolkitId =
        getToolkitIdFromFunctionName(toolCall.function.name) ||
        (toolCall.function.name === AGENT_TOOLKIT_LOADER_NAME
          ? getLoadedToolkitId(toolCall.function.arguments)
          : null)

      if (toolkitId) {
        toolkitIds.add(toolkitId)
      }
      if (toolkitIds.size >= AGENT_RECENT_TOOLKIT_SCHEMA_LIMIT) {
        return toolkitIds
      }
    }
  }

  return toolkitIds
}

/**
 * Only project settled file operations. Failures and retained executions
 * need their original diagnostics and handles.
 */
export function isSuccessfulFileOperation(
  observation: Record<string, unknown> | null,
  operation: 'read' | 'write' | 'copyText'
): boolean {
  const data = readRecord(observation?.['data'])

  return observation?.['status'] === 'success' && !observation['execution'] &&
    !observation['observed_tool_failure'] && !observation['observation_compacted'] &&
    data?.['toolkit_id'] === 'file_system' && data['tool_id'] === 'file' &&
    data['function_name'] === operation
}

/**
 * A complete file needs its source, text and edit safeguards in the model
 * view. Keep paging and recovery metadata in the original execution record.
 */
export function completeFileEvidence(
  observation: Record<string, unknown> | null
): Record<string, unknown> | null {
  if (!observation || !isSuccessfulFileOperation(observation, 'read')) {
    return null
  }

  const data = readRecord(observation['data'])
  const output = readRecord(data?.['output'])
  const result = readRecord(output?.['result'])
  const page = readRecord(result?.['data'])

  if (
    result?.['success'] !== true || !page || typeof page['path'] !== 'string' ||
    page['truncated'] !== false || page['offsetChars'] !== 0 ||
    typeof page['totalChars'] !== 'number' || page['returnedChars'] !== page['totalChars'] ||
    (typeof page['content'] !== 'string' && typeof page['contentReference'] !== 'string') ||
    typeof page['modelContextId'] !== 'string'
  ) {
    return null
  }

  const evidence = { ...page }
  delete evidence['modelContextId']
  delete evidence['returnedChars']
  delete evidence['totalChars']
  delete evidence['offsetChars']
  delete evidence['nextOffsetChars']

  return { status: observation['status'], ...evidence }
}

/**
 * A retained search may be complete on disk while only its first page is
 * visible to the agent. Require the full inventory for local delivery.
 */
export function completeFileInventory(
  observation: Record<string, unknown> | null
): Record<string, unknown> | null {
  const output = readRecord(readRecord(observation?.['data'])?.['output'])
  const result = readRecord(output?.['result'])
  const summary = readRecord(result?.['summary'])
  const execution = readRecord(observation?.['execution']) ?? readRecord(output?.['execution'])

  const complete = observation?.['status'] === 'success' && !observation['observed_tool_failure'] &&
    !observation['observation_compacted'] && (!execution || execution['state'] === ToolExecutionState.Completed) &&
    result?.['truncated'] === false && summary?.['complete'] === true && !result['skippedPaths'] &&
    readRecord(result['preview'])?.['truncated'] === false &&
    Array.isArray(result['files']) && result['files'].length === summary['returnedRecords']

  return complete ? result : null
}

/**
 * Share directory prefixes across adjacent paths in complete inventories.
 * Keep the original order and literal separators, including on Satellites.
 * Retained queries and the saved transcript still use the raw file records.
 */
function projectFileInventory(
  message: ToolTranscriptMessage,
  observation: Record<string, unknown>,
  output: Record<string, unknown>
): ToolTranscriptMessage {
  const result = readRecord(output['result'])
  const files = result?.['files']
  if (observation['status'] !== 'success' || !result || result['truncated'] !== false ||
      readRecord(result['summary'])?.['complete'] !== true ||
      !Array.isArray(files) || !files.length) {
    return message
  }

  const groups: { directory: string, names: string[] }[] = []
  for (const entry of files) {
    const record = readRecord(entry)
    const path = record?.['text']
    // Non-UTF-8 names carry bytes. Never convert or discard extra fields.
    if (!record || typeof path !== 'string' || Object.keys(record).length !== 1) {
      return message
    }

    const boundary = path.lastIndexOf(path.includes('/') ? '/' : '\\') + 1
    const directory = path.slice(0, boundary)
    const name = path.slice(boundary)
    const last = groups.at(-1)
    if (last?.directory === directory) {
      last.names.push(name)
    } else {
      groups.push({ directory, names: [name] })
    }
  }

  // Completed listings carry the same progress receipt twice. Keep the
  // handle for follow-up queries and preserve all paths and coverage details.
  const complete = completeFileInventory(observation)
  const execution = readRecord(observation['execution']) ?? readRecord(output['execution'])
  delete result['files']
  result['filesByDirectory'] = groups
  const content = JSON.stringify(complete ? {
    status: observation['status'],
    execution: execution ? { id: execution['id'], state: execution['state'] } : undefined,
    data: { output: { result } }
  } : observation)

  return content.length < message.content.length ? { ...message, content } : message
}

/**
 * A finite command can replace its receipt with stdout only if no warnings,
 * failures, omitted output or retained work require the model's attention.
 */
export function completeCommandOutput(
  observation: Record<string, unknown> | null
): string | null {
  const output = readRecord(readRecord(observation?.['data'])?.['output'])
  if (observation?.['execution'] || output?.['execution']) {
    return null
  }

  const command = completeCommandEvidence(observation)
  return command?.stderr === '' ? command.stdout : null
}

/**
 * A retained command may still expose both final streams in the transcript.
 * Keep warnings and the retrieval handle visible when assessing delivery.
 */
export function completeCommandEvidence(
  observation: Record<string, unknown> | null
): { stdout: string, stderr: string } | null {
  const output = readRecord(readRecord(observation?.['data'])?.['output'])
  const command = readRecord(output?.['result'])

  if (observation?.['status'] !== 'success' || observation['observed_tool_failure'] ||
      observation['observation_compacted'] || !isSuccessfulCommand(command)) {
    return null
  }

  for (const handle of [observation['execution'], output?.['execution']]) {
    if (handle && readRecord(handle)?.['state'] !== ToolExecutionState.Completed) {
      return null
    }
  }

  return command
}

/**
 * A successful command can still have warnings. Keep both streams together
 * for the model and require a clean stderr before using stdout on its own.
 */
function isSuccessfulCommand(
  command: Record<string, unknown> | null
): command is Record<string, unknown> & { stdout: string, stderr: string } {
  return command?.['commandSucceeded'] === true &&
    command['returncode'] === 0 && command['success'] === true &&
    !command['output_truncated'] && typeof command['stderr'] === 'string' &&
    typeof command['stdout'] === 'string'
}

/**
 * Retain the order and multiplicity of repeated log lines without replaying
 * every progress tick. Leave ordinary source text byte-for-byte intact.
 */
function commandText(stdout: string): string {
  if (stdout.length <= COMMAND_OUTPUT_PREVIEW_MAX_CHARS) {
    return stdout
  }

  const lines: Array<{ text: string, count: number }> = []
  for (const text of stdout.split('\n')) {
    const previous = lines.at(-1)
    if (previous?.text === text) {
      previous.count += 1
    } else {
      lines.push({ text, count: 1 })
    }
  }

  const grouped = JSON.stringify({ stdout_lines: lines })

  return grouped.length < stdout.length ? grouped : stdout
}

/**
 * Keep the complete skill in saved tool results so a checkpoint can resume
 * before the host has supplied its next runtime update.
 */
export function buildAgentSkillObservation(
  name: string,
  path: string,
  instructions: string
): string {
  return `Agent Skill loaded: ${name}\nSkill path: ${path}\n\n${instructions}`
}

/**
 * References identical tool-owned context only when its latest full version is
 * still in this request. Rebuilding from raw history restores it after compaction
 * without sharing state across conversations or changing saved evidence.
 */
export function reuseToolContext(
  transcript: AgentToolTranscriptMessage[]
): AgentToolTranscriptMessage[] {
  let visible = new Map<string, { content: string, callId: string }>()

  return transcript.map((message, index) => {
    if (message.role === 'tool' && message.toolName === AGENT_SKILL_TOOL_NAME) {
      // Only the active skill is repeated after a batch. Keep other loads,
      // failures and partial updates intact, even when their names match.
      let next = index + 1
      while (transcript[next]?.role === 'tool') {
        next += 1
      }

      const update = transcript[next]
      const skill = update?.role === 'user' && readRecord(update.runtimeContext?.['active_skill'])
      if (!skill) {
        return message
      }

      const { name, path, instructions } = skill
      if (typeof name !== 'string' || typeof path !== 'string' ||
          typeof instructions !== 'string' ||
          message.content !== buildAgentSkillObservation(name, path, instructions)) {
        return message
      }

      return { ...message, content: 'Agent Skill loaded. See active_skill.' }
    }

    if (message.role !== 'tool' ||
        (message.toolName !== FILE_INVENTORY_TOOL_NAME && message.toolName !== COMMAND_TOOL_NAME &&
          !message.content.includes('"modelContextId"'))) {
      return message
    }

    let changed = false
    const nextVisible = new Map(visible)
    const project = (value: unknown): unknown => {
      if (Array.isArray(value)) {
        return value.map(project)
      }

      const record = readRecord(value)
      if (!record) {
        return value
      }

      const { content, ...metadata } = record
      if (typeof record['modelContextId'] === 'string' && typeof content === 'string') {
        const key = JSON.stringify([message.toolName, record['modelContextId']])
        const previous = nextVisible.get(key)
        const projectedMetadata = Object.fromEntries(Object.entries(metadata).map(([key, child]) =>
          [key, project(child)]
        ))

        if (previous?.content === content) {
          changed = true
          return {
            ...projectedMetadata,
            contentReference: `Unchanged context; complete content is in tool call ${previous.callId}.`
          }
        }

        nextVisible.set(key, {
          content,
          callId: message.toolCallId
        })
        return { ...projectedMetadata, content }
      }

      return Object.fromEntries(Object.entries(record).map(([key, child]) =>
        [key, project(child)]
      ))
    }

    try {
      const observation = readRecord(JSON.parse(message.content))
      const data = readRecord(observation?.['data'])
      const output = readRecord(data?.['output'])

      if (!observation || !data || !output) {
        return message
      }

      if (message.toolName === FILE_INVENTORY_TOOL_NAME) {
        return projectFileInventory(message, observation, output)
      }

      // Keep the receipt in history for review. In the active conversation
      // the call identifies its command, and stdout already contains the result.
      if (message.toolName === COMMAND_TOOL_NAME) {
        const stdout = completeCommandOutput(observation)
        if (stdout?.trim()) {
          return { ...message, content: commandText(stdout) }
        }
      }

      // Only tool-owned output opts in. Echoed model arguments are not context.
      const projectedOutput = project(output)
      const view = changed
        ? { ...observation, data: { ...data, output: projectedOutput } }
        : observation
      const file = completeFileEvidence(view)
      visible = nextVisible
      return file || changed
        ? { ...message, content: JSON.stringify(file ?? view) }
        : message
    } catch {
      // Plain text and incomplete observations remain available verbatim.
      return message
    }
  })
}

function pruneInactiveToolkitSchemas(
  transcript: AgentToolTranscriptMessage[],
  tools: OpenAITool[]
): OpenAITool[] {
  const hasToolkitLoader = tools.some(
    (tool) => tool.function.name === AGENT_TOOLKIT_LOADER_NAME
  )
  if (!hasToolkitLoader) {
    // Forced-tool runs cannot reload a schema, so they must retain it.
    return tools
  }

  const recentToolkitIds = findRecentToolkitIds(transcript)
  return tools.filter((tool) => {
    const toolkitId = getToolkitIdFromFunctionName(tool.function.name)
    return !toolkitId || recentToolkitIds.has(toolkitId)
  })
}

/**
 * Prepares a bounded view of the continuous transcript without another model
 * call. Short prompts are returned unchanged, keeping the normal path fast.
 */
export function prepareAgentModelContext(
  params: AgentModelContextParams
): PreparedAgentModelContext {
  return runTurnPhase(TurnPhase.Context, () => prepareModelContext(params))
}

function prepareModelContext(
  params: AgentModelContextParams
): PreparedAgentModelContext {
  const imageBoundedTranscript = retainRecentToolImages(
    params.transcript
  )
  const reusedTranscript = reuseToolContext(imageBoundedTranscript)
  const estimatedInputTokensBeforePreparation = estimateAgentInputTokens(
    reusedTranscript,
    params.systemPrompt,
    params.tools
  )
  // Keep reusable text unchanged until context pressure requires reduction.
  // Aging alone must not rewrite the prefix on every successive request.
  const shouldReduceContext = params.forceCompaction ||
    estimatedInputTokensBeforePreparation > params.compactionTriggerTokens
  // Reduction may remove a context source. Resolve references from the final
  // view so every reference still has its complete content in this request.
  const reducedTranscript = shouldReduceContext
    ? boundOlderUIObservations(imageBoundedTranscript)
    : imageBoundedTranscript
  const boundedTranscript = shouldReduceContext
    ? reuseToolContext(reducedTranscript)
    : reusedTranscript
  // Only discard reloadable schemas here. The continuity summary owns text
  // reduction, so its trigger sees the real cost of the original evidence.
  const tools = !params.preserveToolSchemas && shouldReduceContext
    ? pruneInactiveToolkitSchemas(imageBoundedTranscript, params.tools)
    : params.tools
  const contextTokenBreakdown = estimateContextTokens(boundedTranscript, params.systemPrompt, tools)
  return {
    transcript: boundedTranscript,
    tools,
    estimatedInputTokensBeforePreparation,
    estimatedInputTokens: sumContextTokens(contextTokenBreakdown),
    contextTokenBreakdown,
    wasCompacted: tools.length < params.tools.length || reducedTranscript.some(
      (message, index) => message !== imageBoundedTranscript[index]
    )
  }
}
