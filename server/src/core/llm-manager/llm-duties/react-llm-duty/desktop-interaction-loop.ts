import type { AgentToolTranscriptMessage, OpenAIToolCall } from '@/core/llm-manager/types'
import { COMPUTER_USE_BUTTONS_NAME } from '@@/tools/computer_use/cua/src/nodejs/lib/action-contract'

import { AGENT_PLAN_TOOL_NAME, AGENT_TOOLKIT_LOADER_NAME } from './agent-constants'
import { findCompletedToolExchanges, getLoadedToolkitId, getToolkitIdFromFunctionName, UI_TOOLKIT_IDS } from './agent-context-budget'
import { appendAgentRuntimeContext } from './agent-helpers'
import type { AgentLoopParams, AgentToolCatalog } from './agent-loop'
import { BROWSER_INSPECT, isBrowserCall, projectBrowserContext } from './browser-evidence'
import { asRecord } from './agent-utils'
import { hasUsableAccessibilityTree, nativeWindow, verifiedButtonAnswer } from './desktop-evidence'
import { isNativeDesktopTurn, projectDesktopAgentContext, projectDesktopHistory, resumeDesktopContext } from './desktop-focus'
import { CUA_TOOL_PREFIX, DESKTOP_OBSERVE, isDesktopAgentToolCall, isIndependentInspectionBatch, projectDesktopTools, withDesktopObservation } from './desktop-tools'

const DESKTOP_REPLY = 'For a verified routine action, confirm the outcome in one short sentence. Skip the steps. Include any requested details, unfinished work and material uncertainty.'
const DESKTOP_FOCUS_INSTRUCTIONS = '<desktop_context>Use one act for the longest predictable sequence. Use act(select) for multiple list rows on macOS. Chain known typing and shortcuts. Use exact control names and wait_for or expect for predictable changes. Stop before a choice needs new evidence or permission. Reuse the returned frame.</desktop_context>'
const BROWSER_FOCUS_INSTRUCTIONS = '<browser_context>Use act(tab_id, steps) with observed refs. Use run for missing capabilities. For research, return source excerpts to the main agent.</browser_context>'
const FULL_CONTEXT_RECONSIDERATION = 'Reconsidering this proposal with the full conversation.'

type ModelCall = AgentLoopParams['callModel']
type ModelOptions = Parameters<ModelCall>[2]
type FocusedModelCall = (
  transcript: AgentToolTranscriptMessage[],
  options: ModelOptions & { interactionFocus?: 'desktop' | 'browser' },
  tools: Parameters<ModelCall>[1]
) => ReturnType<ModelCall>

/** Look past a single matching loader exchange without crossing owner turns. */
function beforeInteractionDiscovery(transcript: AgentToolTranscriptMessage[]): AgentToolTranscriptMessage[] {
  const last = transcript.findLast((message) => message.role !== 'user' || !message.runtimeContext)
  if (last?.role !== 'tool' || last.toolName !== AGENT_TOOLKIT_LOADER_NAME) return transcript
  const exchange = findCompletedToolExchanges(transcript).at(-1)
  const call = exchange?.assistantMessage.toolCalls[0]
  if (!call || call.function.name !== last.toolName || exchange?.assistantMessage.toolCalls.length !== 1 ||
      exchange.toolMessages.length !== 1 || exchange.toolMessages[0] !== last) return transcript

  const toolkit = getLoadedToolkitId(call.function.arguments)
  if (!UI_TOOLKIT_IDS.some((id) => id === toolkit)) return transcript
  const before = transcript.slice(0, exchange.startIndex)
  const previous = before.findLast((message) => message.role !== 'user' || !message.runtimeContext)
  return previous?.role === 'tool' && getToolkitIdFromFunctionName(previous.toolName) === toolkit
    ? before : transcript
}

interface PendingInteraction {
  owner: AgentToolTranscriptMessage
  call: OpenAIToolCall
}

/**
 * Advance only from our own settled action. Steering, a different tool, a
 * resumed transcript or a partial batch must go through normal entry checks.
 */
function settledInteraction(
  pending: PendingInteraction | undefined,
  transcript: AgentToolTranscriptMessage[]
): PendingInteraction | undefined {
  if (!pending || transcript.findLast((message) => message.role === 'user' && !message.runtimeContext) !== pending.owner ||
      transcript.some((message) => message.role === 'assistant' && message.compactionContext)) {
    return
  }

  const index = transcript.findLastIndex((message) => message.role !== 'user' || !message.runtimeContext)
  const result = transcript[index]
  const request = transcript[index - 1]
  if (result?.role !== 'tool' || request?.role !== 'assistant' || request.toolCalls?.length !== 1 ||
      request.toolCalls[0]?.id !== pending.call.id || result.toolCallId !== pending.call.id ||
      result.toolName !== pending.call.function.name) {
    return
  }

  return pending
}

// A successful receipt without a frame permits inspection only. Invalid,
// failed or stalled operations need the wider recovery options.
function canRefreshWindow(last: AgentToolTranscriptMessage | undefined): boolean {
  if (last?.role !== 'tool' || !last.toolName.startsWith(CUA_TOOL_PREFIX)) {
    return false
  }

  try {
    const receipt = asRecord(JSON.parse(last.content))
    const output = asRecord(asRecord(receipt?.['data'])?.['output'])
    return receipt?.['status'] === 'success' && asRecord(output?.['result'])?.['success'] === true &&
      !receipt['observed_tool_failure'] && !receipt['computer_use_convergence'] &&
      !receipt['execution'] && !receipt['observation_compacted']
  } catch {
    return false
  }
}

/**
 * A turn-local decision loop. Yield each proposal to the shared executor so
 * permissions, cancellation, checkpoints and tool receipts have one owner.
 */
export class DesktopInteractionLoop {
  private pending: PendingInteraction | undefined

  /** Consume the last exchange and return the next action, answer or handoff. */
  async next(
    transcript: AgentToolTranscriptMessage[],
    tools: Parameters<ModelCall>[1],
    options: ModelOptions,
    callModel: FocusedModelCall,
    closeProposal: (toolCallId: string, message: string) => void,
    functions?: AgentToolCatalog['functionsByToolName'],
    trace?: (reason: string) => void
  ): ReturnType<ModelCall> {
    const pending = this.pending
    this.pending = undefined
    if (options.isReviewRevision || options.isCompletionReview || options.isImageInspection || options.isStallRecoveryAttempt ||
        options.isRecoveryAttempt || options.isContextRecoveryAttempt || options.isOutputRecoveryAttempt ||
        options.isFinalizationAttempt || options.hasPendingImages || options.requiresPlanReconciliation) {
      trace?.(options.isCompletionReview || options.isReviewRevision ? 'review' :
        options.isFinalizationAttempt ? 'finalization' :
          options.isImageInspection || options.hasPendingImages ? 'image inspection' :
            options.requiresPlanReconciliation ? 'plan reconciliation' : 'recovery')
      return callModel(transcript, options, tools)
    }

    const active = settledInteraction(pending, transcript)
    if (pending && !active) {
      // A skipped or mismatched result must never revive the previous frame.
      trace?.('interaction interrupted')
      return callModel(transcript, options, tools)
    }
    const evidence = active ? transcript : beforeInteractionDiscovery(transcript)
    const browser = projectBrowserContext(evidence)
    const last = evidence.findLast((message) => message.role !== 'user' || !message.runtimeContext)
    const live = active && nativeWindow(last, active.call)
    const fresh = live && (hasUsableAccessibilityTree(live.result) ||
      (last?.role === 'tool' && last.files?.some((file) => file.mediaType.startsWith('image/') && !file.inspectionPending)))

    // The live loop already owns the earlier exchanges. Keep their evidence,
    // including failures, without making them disqualify every later action.
    const desktop = browser ? null : fresh
      ? projectDesktopHistory(evidence, live)
      : projectDesktopAgentContext(evidence)
    let focusedTranscript = browser?.messages ?? desktop ?? resumeDesktopContext(evidence)
    let refresh = false
    if (active && !focusedTranscript && canRefreshWindow(last) &&
        functions?.get(active.call.function.name)?.qualifiedName !== DESKTOP_OBSERVE &&
        tools.some((tool) => functions?.get(tool.function.name)?.qualifiedName === DESKTOP_OBSERVE)) {
      refresh = true
      focusedTranscript = projectDesktopHistory(evidence)
    }
    if (focusedTranscript && evidence !== transcript) {
      focusedTranscript.push(...transcript.slice(evidence.length))
    }
    if (focusedTranscript) {
      // A direct read may leave focus in one decision only when all previous
      // constraints and evidence are still visible. Keep normal dispatch and permissions.
      const fullHistory = Boolean(browser) || (focusedTranscript.length === transcript.length &&
        focusedTranscript.every((message, index) => message === transcript[index]))
      const canRead = (name: string): boolean => {
        if (!fullHistory) {
          return false
        }
        const fn = functions?.get(name)
        if (!fn || fn.functionConfig.background) {
          return false
        }
        // Cross interfaces only through a standalone inspection. The result
        // must supply its own evidence before any focused input can follow.
        if (UI_TOOLKIT_IDS.some((id) => id === fn.toolkitId)) {
          return fn.qualifiedName === (browser ? DESKTOP_OBSERVE : BROWSER_INSPECT)
        }
        return fn.functionConfig.read_only === true
      }
      const projected = projectDesktopTools(tools, transcript, canRead)
      const available = refresh ? projected.filter(({ function: fn }) =>
        fn.name === AGENT_TOOLKIT_LOADER_NAME || functions?.get(fn.name)?.qualifiedName === DESKTOP_OBSERVE ||
        canRead(fn.name)
      ) : projected

      // A stable placement allows later requests to reuse the same prefix.
      const position = focusedTranscript.findLastIndex((message) => message.role === 'user' && !message.runtimeContext) + 1
      focusedTranscript.splice(position, 0, {
        role: 'user', content: browser ? BROWSER_FOCUS_INSTRUCTIONS : DESKTOP_FOCUS_INSTRUCTIONS
      })
      if (refresh) {
        appendAgentRuntimeContext(focusedTranscript, {
          desktop_observation: 'The last input has no usable frame. Inspect the current window before further input. Do not repeat the input.'
        })
      }
      if (browser?.checkOutcome) {
        appendAgentRuntimeContext(focusedTranscript, {
          browser_outcome: 'The last action alone does not prove success. Use the returned state or report what remains uncertain.'
        })
      }
      trace?.(refresh ? 'desktop inspection' : browser ? 'browser controls' : fresh ? 'desktop continued' :
        desktop ? 'desktop observation' : 'desktop resumed')
      const proposal = await callModel(focusedTranscript, {
        ...options, interactionFocus: browser ? 'browser' : 'desktop',
        deferAnswerStream: Boolean(options.hasUnfinishedPlan && options.deferAnswerStream)
      }, available)

      const grounded = (call: OpenAIToolCall): boolean => {
        if (refresh) {
          return proposal?.toolCalls?.length === 1 && available.some((tool) => tool.function.name === call.function.name)
        }
        // A plan update can accompany the next grounded action. Normal plan
        // validation still runs before reporting any change to the owner.
        if (!browser && call.function.name === AGENT_PLAN_TOOL_NAME && isNativeDesktopTurn(transcript)) {
          return available.some((tool) => tool.function.name === AGENT_PLAN_TOOL_NAME)
        }
        // Let the normal loader validate a standalone selection once. A non-UI
        // result ends focus before the model can use the newly loaded tools.
        if (proposal?.toolCalls?.length === 1 && available.some((tool) => tool.function.name === call.function.name)) {
          if (call.function.name === AGENT_TOOLKIT_LOADER_NAME) return getLoadedToolkitId(call.function.arguments) !== null
          if (canRead(call.function.name)) return true
        }
        return browser
          ? call.function.name !== AGENT_TOOLKIT_LOADER_NAME && isBrowserCall(call) && available.some((tool) => tool.function.name === call.function.name)
          : isDesktopAgentToolCall(call)
      }
      // A non-UI read hands the joined evidence back to the main agent.
      // Never let a compact view initiate extra work with missing context.
      const calls = proposal?.toolCalls ?? []
      const independentReads = calls.length > 1 && fullHistory && functions &&
        calls.every((call) => available.some((tool) => tool.function.name === call.function.name)) &&
        isIndependentInspectionBatch(calls, functions)
      if (proposal && !proposal.compactionContext && (independentReads || calls.every(grounded))) {
        // Keep the review decision local to this answer. A rejected proposal
        // falls through with the original streaming and review settings.
        if (proposal.toolCalls?.length) {
          const toolCalls = browser ? proposal.toolCalls : proposal.toolCalls.map(withDesktopObservation)
          const call = toolCalls.length === 1 && toolCalls[0]
          const owner = transcript.findLast((message) => message.role === 'user' && !message.runtimeContext)
          if (call && owner && call.function.name !== AGENT_TOOLKIT_LOADER_NAME &&
              (isDesktopAgentToolCall(call) || isBrowserCall(call))) {
            this.pending = { owner, call }
          }
          // Discovery may add obligations. It can share the compact working
          // view, but the acting model must still account for its guidance.
          if (desktop && proposal.toolCalls.length === 1 &&
              proposal.toolCalls[0]?.function.name === CUA_TOOL_PREFIX + COMPUTER_USE_BUTTONS_NAME &&
              focusedTranscript.slice(position).every((message) => message.role !== 'assistant' ||
                !message.toolCalls || message.toolCalls.every(isDesktopAgentToolCall))) {
            return { ...proposal, verifyToolAnswer: verifiedButtonAnswer }
          }
          return { ...proposal, toolCalls }
        }
        // Ownership follows the accepted answer across UI switches. Tool
        // proposals, unfinished plans and general handoffs retain normal review.
        return options.hasUnfinishedPlan ? proposal : { ...proposal, isInteractionAnswer: true }
      }

      // Reconsider operations outside focus and mixed batches before any input is sent.
      for (const call of proposal?.toolCalls ?? []) {
        closeProposal(call.id, FULL_CONTEXT_RECONSIDERATION)
      }
      trace?.(proposal?.compactionContext ? 'compaction' : 'proposal needs full context')
    } else {
      trace?.(last?.role === 'tool' ? 'no usable UI state after ' + last.toolName : 'no current tool result')
      if (isNativeDesktopTurn(transcript)) {
        // Keep the regular prompt and every tool when there is no usable frame.
        // Only the response guidance carries over from desktop focus.
        const view = projectDesktopHistory(transcript)
        appendAgentRuntimeContext(view, { desktop_reply: DESKTOP_REPLY })
        return callModel(view, options, tools)
      }
    }

    return callModel(transcript, options, tools)
  }
}
