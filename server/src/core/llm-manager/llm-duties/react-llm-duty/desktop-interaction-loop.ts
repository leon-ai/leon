import { randomUUID } from 'node:crypto'

import { AGENT_CLARIFICATION_TOOL_NAME } from '@/core/aurora/agent-ui-contract'
import type { AgentToolTranscriptMessage, OpenAIToolCall } from '@/core/llm-manager/types'
import { COMPUTER_USE_BUTTONS_NAME, COMPUTER_USE_FOCUSED_SEQUENCE_NAME } from '@@/tools/computer_use/cua/src/nodejs/lib/action-contract'

import { AGENT_PLAN_TOOL_NAME, AGENT_TOOL_CALL_TITLE_ARGUMENT_NAME, AGENT_TOOLKIT_LOADER_NAME } from './agent-constants'
import { findCompletedToolExchanges, getLoadedToolkitId, getToolkitIdFromFunctionName, UI_TOOLKIT_IDS } from './agent-context-budget'
import { agentRuntimeMessage, appendAgentRuntimeContext } from './agent-helpers'
import type { AgentLoopParams, AgentToolCatalog } from './agent-loop'
import { BROWSER_INSPECT, isBrowserCall, projectBrowserContext } from './browser-evidence'
import { asRecord, parseToolCallArguments } from './agent-utils'
import { hasUsableAccessibilityTree, nativeWindow, verifiedActionAnswer, verifiedButtonAnswer } from './desktop-evidence'
import { isInteractionTurn, isNativeDesktopTurn, projectDesktopAgentContext, projectDesktopHistory, resumeDesktopContext } from './desktop-focus'
import { CUA_TOOL_PREFIX, DESKTOP_OBSERVE, isDesktopAgentToolCall, isIndependentInspectionBatch, projectDesktopTools, withDesktopObservation } from './desktop-tools'

export const INTERACTION_APPROVAL = `App and browser permissions:
- Public posts and consequential external messages require TWO turns. First prepare the draft, then call request_clarification alone with confirmation=true, the destination and final text. An instruction to send is not approval of the preview. Never include submission in the drafting batch or script. Only a later owner reply approving this preview permits sending it once.
- For interactive authentication, leave the login page open and ask the owner to sign in there and tell you when done. Never ask for passwords or verification codes in chat.`

function isInteractionFunction(name: string): boolean {
  const toolkit = getToolkitIdFromFunctionName(name)
  return UI_TOOLKIT_IDS.some((id) => id === toolkit)
}

/** Follow the latest tool in this owner turn across a handoff, including browser scripts. */
export function interactionApprovalReview(
  transcript: AgentToolTranscriptMessage[],
  lastOwnerMessage: number
): string | undefined {
  const last = transcript.findLast((message, index) =>
    index > lastOwnerMessage && message.role === 'tool' && getToolkitIdFromFunctionName(message.toolName)
  )
  if (last?.role !== 'tool' || !isInteractionFunction(last.toolName)) return

  return `${INTERACTION_APPROVAL}
- continue: the question asks for login secrets (instead request direct sign-in).
- A request for approval of a public draft is complete unless the owner has already approved that specific preview in a later reply.`
}

const DESKTOP_REPLY = 'For a verified routine action, confirm the outcome in one short sentence. Skip the steps. Include any requested details, unfinished work and material uncertainty.'
const DESKTOP_FOCUS_INSTRUCTIONS = '<desktop_context>Use one act for the longest predictable sequence. For final selections or new dialog edits, set finish_if_verified when a short confirmation suffices. Chain known typing and shortcuts. Pair element_token with its observed pid and window_id. For a known path through changing controls, batch exact click names in steps. Each name resolves again after the preceding input. Use wait_for or expect for predictable changes. Stop before a choice needs new evidence or permission. Reuse the returned frame.</desktop_context>'
const BROWSER_FOCUS_INSTRUCTIONS = '<browser_context>For login, ask the owner to sign in on the page. Keep credentials out of chat. For public posts, stop after drafting and call request_clarification(confirmation=true) for approval of the exact preview. Use act(tab_id, steps) with observed refs. run executes Python only. When a required tool capability is absent, explain the limitation and offer a supported route. Do not search the page for agent tools. For research, return source excerpts to the main agent.</browser_context>'
const DESKTOP_PLAN_GUIDANCE = 'Keep the owner\'s plan and evidence. One milestone covers repeated controls within a step. Continue from the current frame without logging each click. For a live sequence, record verified progress in step details at milestones. For enumerable collections, record scope, coverage and stable IDs before processing, then verified outcomes by ID. Keep gaps pending. Send only changed steps with stable labels. Pair updates with the next independent action. When the final observation resolves several steps, complete them together in one update_plan with final_answer. Never count input delivery alone as proof.'
const FULL_CONTEXT_RECONSIDERATION = 'Reconsidering this proposal with the full conversation.'

type ModelCall = AgentLoopParams['callModel']
type ModelOptions = Parameters<ModelCall>[2]
type FocusedModelCall = (
  transcript: AgentToolTranscriptMessage[],
  options: ModelOptions & { interactionFocus?: 'desktop' | 'browser' },
  tools: Parameters<ModelCall>[1]
) => ReturnType<ModelCall>

/** Propose the same foreground read as the model, leaving permissions and delivery to the executor. */
export function browserInspection(
  tools: Parameters<ModelCall>[1],
  functions: AgentToolCatalog['functionsByToolName'] | undefined,
  tabId?: string
): OpenAIToolCall | undefined {
  const inspect = tools.find(({ function: fn }) => {
    const entry = functions?.get(fn.name)
    return entry?.qualifiedName === BROWSER_INSPECT && !entry.functionConfig.background
  })
  if (!inspect) return
  const args = tabId ? { tab_id: tabId } : { [AGENT_TOOL_CALL_TITLE_ARGUMENT_NAME]: 'Inspect current browser tab' }
  return { id: randomUUID(), type: 'function', function: { name: inspect.function.name, arguments: JSON.stringify(args) } }
}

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
  browserPage: { tabId: string, url: string } | undefined
  picker?: { device: string, pid?: number } | undefined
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

  public constructor(private readonly sharedDevice?: () => string | undefined) {}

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
    // UI tools can act before the first observation or after a handoff. Keep
    // their permissions local to this request and out of the shared transcript.
    const callMain = (messages = transcript): ReturnType<ModelCall> => {
      const interactive = tools.some((tool) => isInteractionFunction(tool.function.name))
      return callModel(interactive
        ? [...messages, agentRuntimeMessage({ interaction_approval: INTERACTION_APPROVAL })]
        : messages, options, tools)
    }
    const pending = this.pending
    this.pending = undefined
    if (options.isReviewRevision || options.isCompletionReview || options.isImageInspection || options.isStallRecoveryAttempt ||
        options.isRecoveryAttempt || options.isContextRecoveryAttempt || options.isOutputRecoveryAttempt ||
        options.isFinalizationAttempt || options.hasPendingImages) {
      trace?.(options.isCompletionReview || options.isReviewRevision ? 'review' :
        options.isFinalizationAttempt ? 'finalization' :
          options.isImageInspection || options.hasPendingImages ? 'image inspection' : 'recovery')
      return callMain()
    }

    const active = settledInteraction(pending, transcript)
    if (pending && !active) {
      // A skipped or mismatched result must never revive the previous frame.
      trace?.('interaction interrupted')
      return callMain()
    }
    const evidence = active ? transcript : beforeInteractionDiscovery(transcript)
    const browser = projectBrowserContext(evidence)
    // The picker can outlive the tab that opened it. Re-enter through a
    // fresh inspection and leave redirects or changed tabs to the main loop.
    const page = active?.browserPage
    if (page && active && isBrowserCall(active.call) &&
        (browser?.page?.tabId !== page.tabId || browser.page.url !== page.url)) {
      return callMain()
    }
    const last = evidence.findLast((message) => message.role !== 'user' || !message.runtimeContext)
    // A failed action can guide recovery, but cannot support a plan update.
    const reconcile = options.requiresPlanReconciliation
    const live = active && nativeWindow(last, reconcile ? undefined : active.call)
    const fresh = live && (hasUsableAccessibilityTree(live.result) ||
      (last?.role === 'tool' && last.files?.some((file) => file.mediaType.startsWith('image/') && !file.inspectionPending)))

    if (reconcile && (!fresh || browser || !options.hasUnfinishedPlan || !isNativeDesktopTurn(transcript) ||
        live.state['truncated'] || live.state['tree_diff'] ||
        !tools.some((tool) => tool.function.name === AGENT_PLAN_TOOL_NAME) ||
        !transcript.slice(transcript.lastIndexOf(active.owner) + 1).some((message) =>
          message.role === 'user' && Object.keys(asRecord(message.runtimeContext?.['reported_plan']) ?? {}).length > 0))) {
      trace?.('plan reconciliation')
      return callMain()
    }

    // Keep the handoff only while each native result belongs to the same
    // process and device. The first observation establishes the process.
    const picker = active?.picker && fresh && !reconcile && live.result['status'] === 'success' &&
      (active.picker.pid === undefined || active.picker.pid === live.pid) && this.sharedDevice?.() === active.picker.device
      ? { device: active.picker.device, pid: live.pid } : undefined
    // Reuse the normal executor for one tab-scoped read. The resulting
    // page must still match before the next browser decision.
    if (active && page && picker && live?.state['open_panel_closed'] === true && (options.remainingIterations ?? Infinity) > 1) {
      const call = browserInspection(tools, functions, page.tabId)
      if (call) {
        this.pending = { owner: active.owner, browserPage: page, call }
        trace?.('inspect browser after native picker')
        return { toolCalls: [call] }
      }
    }

    // Reconciliation needs all earlier evidence, including superseded frames.
    // Normal continuation can still project history after an earlier failure.
    const desktop = reconcile ? [...transcript] : browser ? null : fresh
      ? projectDesktopHistory(evidence, live)
      : projectDesktopAgentContext(evidence)
    // Browser inspection should not restore every earlier native screen.
    // Keep the unprojected transcript for handoffs outside UI work.
    const browserView = browser && isInteractionTurn(evidence)
      ? projectDesktopHistory(browser.messages) : browser?.messages
    let focusedTranscript = browserView ?? desktop ?? resumeDesktopContext(evidence)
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
      const source = browser?.messages ?? transcript
      const fullHistory = focusedTranscript.length === source.length &&
        focusedTranscript.every((message, index) => message === source[index])
      // Trimming a superseded native frame must not hide the read-only
      // route back to the page that yielded to this native interaction.
      const resume = !fullHistory && fresh && live.result['status'] === 'success' ? page : undefined
      const canRead = (name: string): boolean => {
        const fn = functions?.get(name)
        if (!fn || fn.functionConfig.background) {
          return false
        }
        if (!fullHistory) {
          return browser ? fn.qualifiedName === DESKTOP_OBSERVE : Boolean(resume && fn.qualifiedName === BROWSER_INSPECT)
        }
        // Cross interfaces only through a standalone inspection. The result
        // must supply its own evidence before any focused input can follow.
        if (UI_TOOLKIT_IDS.some((id) => id === fn.toolkitId)) {
          return fn.qualifiedName === (browser ? DESKTOP_OBSERVE : BROWSER_INSPECT)
        }
        return fn.functionConfig.read_only === true
      }
      const projected = [...projectDesktopTools(tools, transcript, canRead)]
      // Only a current native observation may support a combined plan and reply.
      // Keep the shared catalog and transcript intact for recovery or a tool switch.
      const planIndex = projected.findIndex((tool) => tool.function.name === AGENT_PLAN_TOOL_NAME)
      const plan = projected[planIndex]?.function
      const properties = asRecord(plan?.parameters['properties'])
      // The opening observation precedes the first pending focused call.
      const frame = !browser && !refresh ? live ?? nativeWindow(last) : undefined
      const hasControls = frame && !frame.state['truncated'] && !frame.state['tree_diff'] &&
        hasUsableAccessibilityTree(frame.result)
      const canFinishPlan = properties?.['steps'] && hasControls && desktop &&
        options.hasUnfinishedPlan && isNativeDesktopTurn(transcript)
      if (plan && canFinishPlan) {
        for (const [index, message] of focusedTranscript.entries()) {
          if (message.role === 'user' && message.runtimeContext?.['planning_guidance']) {
            focusedTranscript[index] = agentRuntimeMessage({ ...message.runtimeContext, planning_guidance: DESKTOP_PLAN_GUIDANCE })
          }
        }
        projected[planIndex] = { type: 'function', function: {
          ...plan,
          description: 'Update verified milestones alongside the next action. Finish all remaining verified steps and answer together using final_answer.',
          parameters: { ...plan.parameters, properties: {
            ...properties,
            final_answer: { type: 'string', description: 'Brief owner-facing answer including requested details from the final observation. Only on a standalone update completing the entire plan. Omit while work remains.' }
          } }
        } }
      } else if (plan && properties?.['final_answer']) {
        const fields = { ...properties }
        delete fields['final_answer']
        projected[planIndex] = { type: 'function', function: {
          ...plan, parameters: { ...plan.parameters, properties: fields }
        } }
      }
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
      trace?.(reconcile ? 'desktop plan reconciliation' : refresh ? 'desktop inspection' :
        browser ? 'browser controls' : fresh ? 'desktop continued' : desktop ? 'desktop observation' : 'desktop resumed')
      let proposal = await callModel(focusedTranscript, {
        ...options, interactionFocus: browser ? 'browser' : 'desktop',
        hasDesktopControls: Boolean(hasControls && !reconcile),
        deferAnswerStream: Boolean(options.hasUnfinishedPlan && options.deferAnswerStream)
      }, available)

      // A handoff can propose inspecting the other interface and acting on
      // it together. Keep only the leading read. The normal scope, tab and
      // permission checks below still apply before any observation is sent.
      const [first, second] = proposal?.toolCalls ?? []
      if (first && second && proposal?.toolCalls?.length === 2 && !proposal.compactionContext &&
          !proposal.isTruncated && !refresh && canRead(first.function.name) &&
          functions?.get(first.function.name)?.qualifiedName === (browser ? DESKTOP_OBSERVE : BROWSER_INSPECT) &&
          second.function.name !== AGENT_TOOLKIT_LOADER_NAME &&
          (browser ? isDesktopAgentToolCall(second) : isBrowserCall(second))) {
        closeProposal(second.id, 'Waiting for fresh evidence before switching controls.')
        proposal = { ...proposal, toolCalls: [first] }
      }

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
          // Pass the question to the normal clarification checks without
          // discarding it and asking the full-context model to propose it again.
          if (call.function.name === AGENT_CLARIFICATION_TOOL_NAME) return true
          if (call.function.name === AGENT_TOOLKIT_LOADER_NAME) return getLoadedToolkitId(call.function.arguments) !== null
          if (canRead(call.function.name)) {
            if (!resume) {
              return true
            }
            const args = parseToolCallArguments(call.function.arguments)
            return Boolean(args && (args['tab_id'] === undefined || args['tab_id'] === resume.tabId))
          }
        }
        if (call.function.name === AGENT_TOOLKIT_LOADER_NAME) return false
        return browser
          ? isBrowserCall(call) && available.some((tool) => tool.function.name === call.function.name)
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
            if (resume && isBrowserCall(call)) {
              const args = parseToolCallArguments(call.function.arguments)
              if (args && args['tab_id'] === undefined) {
                toolCalls[0] = { ...call, function: {
                  ...call.function, arguments: JSON.stringify({ ...args, tab_id: resume.tabId })
                } }
              }
            }
            const device = browser?.page && functions?.get(call.function.name)?.qualifiedName === DESKTOP_OBSERVE
              ? this.sharedDevice?.() : undefined
            this.pending = {
              owner,
              call: toolCalls[0]!,
              browserPage: isDesktopAgentToolCall(call) ? browser?.page ?? page : resume,
              picker: device ? { device } : isDesktopAgentToolCall(call) ? picker : undefined
            }
          }
          if (canFinishPlan && call && call.function.name === AGENT_PLAN_TOOL_NAME && !proposal.isTruncated) {
            return { ...proposal, canFinishDesktopPlan: true }
          }
          // Discovery may add obligations. It can share the compact working
          // view, but the acting model must still account for its guidance.
          if (desktop && call &&
              focusedTranscript.slice(position).every((message) => message.role !== 'assistant' ||
                !message.toolCalls || message.toolCalls.every(isDesktopAgentToolCall))) {
            if (call.function.name === CUA_TOOL_PREFIX + COMPUTER_USE_BUTTONS_NAME) {
              return { ...proposal, verifyToolAnswer: verifiedButtonAnswer }
            }
            if (!proposal.isTruncated && call.function.name === CUA_TOOL_PREFIX + COMPUTER_USE_FOCUSED_SEQUENCE_NAME &&
                parseToolCallArguments(call.function.arguments)?.['finish_if_verified'] === true) {
              return { ...proposal, toolCalls, verifyToolAnswer: verifiedActionAnswer }
            }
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
        const view = projectDesktopHistory(transcript)
        appendAgentRuntimeContext(view, { desktop_reply: DESKTOP_REPLY })
        return callMain(view)
      }
    }

    return callMain()
  }
}
