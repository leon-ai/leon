import type { ConversationEvent, ConversationRecord, ConversationTrace, ConversationTool } from './conversation'
import type { InferenceActivity } from '../../../../server/src/core/turn-lifecycle/observability/timing-contract'
import type { AnswerPart } from '../../../../aurora/src/v2/contracts/answer'
import { readMaskedPackageLogo } from '../../../../aurora/src/contracts/package-logo'

/**
 * Keeps accepted receipts and native element identity stable when HTTP responses
 * and durable events deliver overlapping snapshots in a different order.
 */
export function mergeAnswerParts(previous: AnswerPart[] | undefined, incoming: AnswerPart[]): AnswerPart[] {
  const saved = new Map(previous?.map((part) => [part.id, part]))

  return incoming.map((part) => {
    const existing = saved.get(part.id)
    if (part.kind !== 'ui' || existing?.kind !== 'ui') {
      return part
    }
    if (existing.surface.revision > part.surface.revision) {
      return existing
    }
    if (existing.surface.revision !== part.surface.revision) {
      return part
    }

    return { ...part, surface: { ...part.surface, spec: existing.surface.spec,
      status: existing.surface.status === 'ready' ? 'ready' : part.surface.status,
      receipts: { ...part.surface.receipts, ...existing.surface.receipts } } }
  })
}

function withAnswerText(parts: AnswerPart[], messageId: string, text: string): AnswerPart[] {
  const id = `${messageId}:text`
  const visuals = parts.filter((part) => part.id !== id)

  return text ? [...visuals, { id, kind: 'text', text }] : visuals
}

/**
 * Converts the shared HTTP event schema to the persisted trace field names.
 */
export function readEventTool(value: Record<string, unknown>): ConversationTool {
  const toolLogo = readMaskedPackageLogo(value['tool_logo'])

  return {
    id: String(value['id'] ?? value['name']),
    name: String(value['name']),
    ...(value['preparation'] ? { preparation: value['preparation'] as NonNullable<ConversationTool['preparation']> } : {}),
    ...(value['plan_step_id'] !== undefined ? { planStepId: value['plan_step_id'] as string | null } : {}),
    status: value['status'] as ConversationTool['status'],
    ...(value['tool_call_title'] ? { toolCallTitle: String(value['tool_call_title']) } : {}),
    ...(value['toolkit_name'] ? { toolkitName: String(value['toolkit_name']) } : {}),
    ...(value['tool_name'] ? { toolName: String(value['tool_name']) } : {}),
    ...(value['tool_icon_name'] ? { toolIconName: String(value['tool_icon_name']) } : {}),
    ...(toolLogo ? { toolLogo } : {}),
    ...(value['toolkit_icon_name'] ? { toolkitIconName: String(value['toolkit_icon_name']) } : {}),
    ...(typeof value['started_at'] === 'number' ? { startedAt: value['started_at'] } : {}),
    ...(typeof value['preparation_started_at'] === 'number' ? { preparationStartedAt: value['preparation_started_at'] } : {}),
    ...(typeof value['duration_ms'] === 'number' ? { durationMs: value['duration_ms'] } : {}),
    ...(value['step_label'] ? { stepLabel: String(value['step_label']) } : {}),
    ...(value['input'] === undefined ? {} : { input: value['input'] as NonNullable<ConversationTool['input']> }),
    ...(value['output'] === undefined ? {} : { output: value['output'] as NonNullable<ConversationTool['output']> }),
    ...(value['command_output'] === undefined ? {} : { commandOutput: String(value['command_output']) }),
    ...(typeof value['progress_message'] === 'string' ? { progressMessage: value['progress_message'] } : {}),
    ...(value['error_message'] ? { errorMessage: String(value['error_message']) } : {})
  }
}

/**
 * Upserts by durable response ID while preserving every untouched message object.
 */
export function applyConversationEvent(messages: ConversationRecord[], event: ConversationEvent): ConversationRecord[] {
  if (event.type === 'turn_status' && event.data['consumed'] === true) {
    return messages.filter((record) => record.messageId !== event.response_id)
  }
  if (event.type === 'owner_message') {
    const message = event.data['message'] as ConversationRecord | undefined
    if (!message) {
      return messages
    }
    const index = messages.findIndex((candidate) => candidate.messageId === message.messageId)

    const next = index < 0 ? [...messages, message] : messages.map((candidate, position) => position === index ? message : candidate)

    // The acknowledgement can have a later clock value than the optimistic
    // placeholder. Keep that draft after its owner message, not in an orphan turn.
    return next.map((candidate) => candidate.messageId === `${message.messageId}:leon` &&
      !candidate.isAddedToHistory && candidate.sentAt <= message.sentAt
      ? { ...candidate, sentAt: message.sentAt + 1 } : candidate)
  }
  const id = event.response_id
  const isPulseStart = event.type === 'turn_status' &&
    event.data['origin'] === 'pulse' && event.data['status'] === 'accepted'
  if (!id || event.type === 'session_changed' || (event.type === 'turn_status' && !isPulseStart)) {
    return messages
  }
  const index = messages.findIndex((record) => record.messageId === id)
  const memoryProgress = event.type === 'progress_message' && Boolean(
    (event.data['message'] as { memory?: unknown } | undefined)?.memory
  )
  // A late outcome for unloaded history will arrive through its saved projection.
  if (index < 0 && event.data['background'] === true && (memoryProgress || event.type === 'tool_call')) {
    return messages
  }
  const previous = messages[index] ?? {
    who: 'leon' as const, messageId: id, message: '', sentAt: event.created_at, isAddedToHistory: false
  }
  if (event.type === 'metrics' && event.data['background'] === true) {
    const metrics = event.data['metrics'] as ConversationTrace['metrics']
    if (!previous.isAddedToHistory || metrics?.sessionContextTokens === undefined) {
      return messages
    }
    const updated = {
      ...previous,
      ...(previous.llmMetrics ? { llmMetrics: { ...previous.llmMetrics, ...metrics } } : {}),
      ...(previous.agentResponseTrace ? { agentResponseTrace: {
        ...previous.agentResponseTrace, metrics: { ...previous.agentResponseTrace.metrics, ...metrics }
      } } : {})
    }

    return messages.map((record, position) => position === index ? updated : record)
  }
  if (event.type === 'fyi') {
    const fyi = event.data['fyi'] as ConversationRecord['fyi']
    // Background enrichment only belongs to an already loaded, accepted answer.
    // Never create orphan history or replace its text, trace, timing, or status.
    if (index < 0 || !previous.isAddedToHistory || !fyi?.text || previous.fyi) {
      return messages
    }
    return messages.map((record, position) => position === index ? { ...record, fyi } : record)
  }
  if (event.type === 'answer_parts') {
    const answerParts = event.data['answer_parts'] as ConversationRecord['answerParts']
    if (!Array.isArray(answerParts)) {
      return messages
    }
    const merged = mergeAnswerParts(previous.answerParts, answerParts)
    const record = { ...previous, answerParts: !previous.isAddedToHistory && previous.message
      ? withAnswerText(merged, id, previous.message) : merged,
      ...(Array.isArray(event.data['artifacts']) ? { artifacts: [...new Map([
        ...(previous.artifacts ?? []), ...(event.data['artifacts'] as NonNullable<ConversationRecord['artifacts']>)
      ].map((artifact) => [artifact.id, artifact])).values()] } : {}) }

    return index < 0 ? [...messages, record] : messages.map((item, position) => position === index ? record : item)
  }
  // Accepted final content is authoritative over delayed draft and retry events.
  if (previous.isAddedToHistory && event.type === 'tool_call') {
    const call = readEventTool(event.data['tool_call'] as Record<string, unknown>)
    const saved = previous.agentResponseTrace?.toolCalls.find((item) => item.id === call.id)
    if (!saved?.preparation?.executionId || saved.preparation.executionId !== call.preparation?.executionId) {
      return messages
    }
    const record = { ...previous, agentResponseTrace: { ...previous.agentResponseTrace!,
      toolCalls: previous.agentResponseTrace!.toolCalls.map((item) => item === saved
        ? { ...item, status: call.status, preparation: call.preparation!,
          ...(call.durationMs === undefined ? {} : { durationMs: call.durationMs }) } : item) } }

    return messages.map((item, position) => position === index ? record : item)
  }
  if (previous.isAddedToHistory && event.type !== 'final_answer' && event.type !== 'artifacts' && !memoryProgress) {
    return messages
  }
  if (event.type === 'widget') {
    const widget = event.data['widget'] as ConversationRecord['widget']
    if (!widget?.widget) {
      return messages
    }
    const record: ConversationRecord = {
      ...previous, widget, message: widget.fallbackText ?? '',
      sentAt: widget.activity?.startedAt ?? previous.sentAt
    }

    return index < 0 ? [...messages, record] : messages.map((message, position) => position === index ? record : message)
  }
  let record: ConversationRecord = { ...previous }
  const trace: ConversationTrace = {
    id, planSteps: [], toolCalls: [], ...previous.agentResponseTrace
  }
  record.agentResponseTrace = trace
  const data = event.data

  if (isPulseStart) {
    if (typeof data['pulse_reason'] === 'string') {
      record.pulseReason = data['pulse_reason']
    }
  } else if (event.type === 'inference_activity') {
    const activity = data['activity'] as InferenceActivity
    const timing = { ...activity, kind: activity.kind ?? 'inference' as const }
    const found = trace.timings?.some((item) => item.id === timing.id)
    trace.timings = found ? trace.timings!.map((item) => item.id === timing.id ? timing : item)
      : [...(trace.timings ?? []), timing]
  } else if (event.type === 'text_stream') {
    const token = String(data['token'] ?? '')
    const generationId = String(data['generationId'])
    if (data['kind'] === 'answer') {
      if (data['reset'] || record.draftGeneration !== generationId) {
        delete trace.answerStartedAt
      }
      if (token) {
        trace.answerStartedAt ??= event.created_at
      }
      record.message = data['reset'] ? '' :
        `${record.draftGeneration === generationId ? record.message : ''}${token}`
      record.draftGeneration = generationId
      if (record.answerParts?.length) {
        record.answerParts = withAnswerText(record.answerParts, id, record.message)
      }
    } else {
      const blocks = [...(trace.reasoning ?? [])]
      const blockIndex = blocks.findIndex((block) => block.id === generationId)
      const block = blocks[blockIndex]
      const next = {
        id: generationId, phase: String(data['phase'] ?? 'agent'),
        startedAt: block?.startedAt ?? event.created_at, text: `${block?.text ?? ''}${token}`,
        ...(data['planStepId'] !== undefined ? { planStepId: data['planStepId'] as string | null } : {})
      }
      if (blockIndex < 0) {
        blocks.push(next)
      } else {
        blocks[blockIndex] = next
      }
      trace.reasoning = blocks
    }
  } else if (event.type === 'reasoning_summary') {
    trace.reasoningSummary = String(data['summary'])
  } else if (event.type === 'progress_message') {
    const message = data['message'] as {
      id: string
      content: string
      created_at: number
      plan_step_id?: string | null
      icon_name?: string
      loaded_functions?: string[]
      skill?: NonNullable<ConversationTrace['progressMessages']>[number]['skill']
      memory?: NonNullable<ConversationTrace['progressMessages']>[number]['memory']
    }
    const progress = { id: message.id, content: message.content, createdAt: message.created_at,
      ...(message.loaded_functions ? { loadedFunctions: message.loaded_functions } : {}),
      ...(message.skill ? { skill: message.skill } : {}),
      ...(message.memory ? { memory: message.memory } : {}),
      ...(message.icon_name ? { iconName: message.icon_name } : {}),
      ...(message.plan_step_id !== undefined ? { planStepId: message.plan_step_id } : {}) }
    trace.progressMessages = [...(trace.progressMessages ?? []).filter((item) => item.id !== progress.id), progress]
    if (!memoryProgress) {
      record.message = ''
    }
  } else if (event.type === 'plan_step') {
    const step = data['step'] as ConversationTrace['planSteps'][number]
    const found = trace.planSteps.some((item) => item.id === step.id)
    trace.planSteps = found ? trace.planSteps.map((item) => item.id === step.id ? step : item) : [...trace.planSteps, step]
    trace.planTransitions = [...(trace.planTransitions ?? []), { ...step, changedAt: event.created_at }]
  } else if (event.type === 'tool_call') {
    const call = readEventTool(data['tool_call'] as Record<string, unknown>)
    const existing = trace.toolCalls.find((item) => item.id === call.id)
    // Older events lack trace timestamps. Anchor them to their first event,
    // never to the turn start or a later output/completion update.
    call.preparationStartedAt ??= existing?.preparationStartedAt ?? call.startedAt ?? existing?.startedAt ?? event.created_at
    if (call.status === 'running') {
      call.startedAt ??= existing?.startedAt ?? event.created_at
    }

    trace.toolCalls = existing ? trace.toolCalls.map((item) => item.id === call.id ? { ...item, ...call } : item)
      : [...trace.toolCalls, call]
  } else if (event.type === 'metrics') {
    trace.metrics = data['metrics'] as NonNullable<ConversationTrace['metrics']>
  } else if (event.type === 'final_answer') {
    const saved = data['message'] as ConversationRecord | undefined
    if (saved?.origin === 'pulse' && saved.messageId === id && saved.isAddedToHistory) {
      return index < 0 ? [...messages, saved] : messages.map((item, position) => position === index ? saved : item)
    }
    // Completed traces include provider attempts that are not streamed as
    // separate events. Use them immediately instead of waiting for navigation.
    const completedTrace = data['response_trace'] as Pick<ConversationTrace, 'inferences' | 'metrics' | 'timings' | 'answerStartedAt'> | undefined
    if (completedTrace?.answerStartedAt !== undefined) {
      trace.answerStartedAt = completedTrace.answerStartedAt
    }
    if (completedTrace?.timings) {
      trace.timings = completedTrace.timings
    }
    if (completedTrace?.inferences) {
      trace.inferences = completedTrace.inferences
    }
    if (completedTrace?.metrics) {
      trace.metrics = completedTrace.metrics
    }

    record = {
      ...record, message: String(data['content'] ?? ''), isAddedToHistory: true, sentAt: event.created_at,
      artifacts: data['artifacts'] as NonNullable<ConversationRecord['artifacts']>,
      ...(Array.isArray(data['answer_parts']) ? { answerParts: mergeAnswerParts(record.answerParts,
        data['answer_parts'] as NonNullable<ConversationRecord['answerParts']>) } : {})
    }
  } else if (event.type === 'error') {
    record.message = String(data['message'] ?? 'The turn could not finish.')
    record.isAddedToHistory = true
    if (record.answerParts?.length) {
      record.answerParts = withAnswerText(record.answerParts.map((part) => part.kind === 'ui'
        ? { ...part, surface: { ...part.surface, status: 'draft' } } : part), id, record.message)
    }
  } else {
    return messages
  }

  if (data['origin'] === 'pulse') {
    record.origin = 'pulse'
  }

  return index < 0 ? [...messages, record] : messages.map((message, position) => position === index ? record : message)
}
