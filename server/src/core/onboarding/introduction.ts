import {
  allowedStarter, homeMessage, firstQuerySuggestions, STARTER_COUNT, STARTER_TIMEOUT_MS, type StarterCapabilities,
  INTRODUCTION_OPENING, INTRODUCTION_FIELDS, INTRODUCTION_REPLY_LIMIT,
  introductionFellowsQuestion, introductionReply, introductionReplyId,
  introductionAnswered, introductionQuestion, nextIntroductionStep, type Introduction, type IntroductionStep,
  type IntroductionField, type IntroductionResponse, type IntroductionDetails
} from '@@/bridges/runtime/contracts/onboarding'
import { CONVERSATION_LOGGER, LLM_PROVIDER, POST_TURN_MAINTENANCE_QUEUE, TOOLKIT_REGISTRY } from '@/core'
import { CONVERSATION_SESSION_MANAGER } from '../session-manager'
import { refreshActiveProfileLLMRuntime } from '../profile-runtime/initialize-profile-runtime'
import { buildOwnerDocument, readOwnerDocumentSync, readOwnerProfileSync } from '../context-manager/owner-profile'
import { persistOwnerProfile } from '../context-manager/owner-profile-sync'
import { recordOnboarding } from '../telemetry/profile-telemetry'
import { LogHelper } from '@/helpers/log-helper'
import { classifyRequestFailure } from '@/helpers/request-failure'
import { StringHelper } from '@/helpers/string-helper'
import { listFellowNotes, createFellowSearch } from '../llm-manager/fellows/fellow-notes'
import type { FellowEnvironment } from '../llm-manager/fellows/fellow-catalog'
import type { AgentProgressMessage } from '../llm-manager/agent-progress-contract'
import { InferencePurpose, LLMDuties } from '../llm-manager/inference-contract'
import { readStarters, STARTER_PROMPT, STARTER_SCHEMA } from './starters'
import { checkedDetail, interpretIntroduction } from './personalization'
import { suggestOwnerName } from './machine'
import { finishSetup, introduction, saveSetup, type SetupState } from './state'

const SECTIONS = {
  name: 'identity', fullName: 'identity', city: 'homeAndImportantPlaces', work: 'workAndCareer',
  interest: 'preferences', family: 'familyAndRelationships', email: 'identity'
} as const

function message(state: SetupState, who: 'owner' | 'leon', id: string, text: string,
  progressMessages: AgentProgressMessage[] = []): Promise<void> {
  // Stable per-session IDs let an interrupted setup replay without duplicating the greeting.
  return CONVERSATION_LOGGER.upsert({
    who, messageId: id, message: text, isAddedToHistory: true,
    ...(progressMessages.length && { agentResponseTrace: { planSteps: [], toolCalls: [], progressMessages } })
  }, { sessionId: state.sessionId })
}

/** Start a regular conversation after connecting a model. */
export async function meet(state: SetupState): Promise<Introduction> {
  if (!state.connected) {
    throw new Error('Connect a model first.')
  }
  if (!state.step) {
    // The server may have started without a model or with a different account.
    if (!await refreshActiveProfileLLMRuntime({ reuseLocal: true })) {
      throw new Error('I couldn’t initialize the selected model.')
    }

    CONVERSATION_SESSION_MANAGER.createSession(state.sessionId)
    for (const [index, line] of INTRODUCTION_OPENING.entries()) {
      await message(state, 'leon', `introduction-${index}-leon`, line)
    }
    state.step = 'name'
    const suggestion = suggestOwnerName()
    if (suggestion) {
      state.suggestedName = suggestion
    }
    await message(state, 'leon', 'introduction-name-leon', introductionQuestion('name', {}, suggestion))
    await saveSetup(state)
    recordOnboarding({ step: 'personalization', outcome: 'started' })
  }
  return introduction(state)
}

// Store reviewed details together. Never let imported text or a generated reply write the profile.
async function changeMemory(state: SetupState, values: IntroductionDetails, undo = false): Promise<void> {
  await POST_TURN_MAINTENANCE_QUEUE.runOwnerProfileUpdate(async () => {
    const profile = readOwnerProfileSync()
    if (readOwnerDocumentSync().trimEnd() !== buildOwnerDocument(profile).trimEnd()) {
      throw new Error('Owner document changed.')
    }

    for (const field of Object.keys(values) as IntroductionField[]) {
      const detail = checkedDetail(field, values[field]!)
      const section = SECTIONS[field]
      const line = field === 'interest' ? 'Enjoys ' + detail
        : (field === 'city' ? 'Current city' : INTRODUCTION_FIELDS[field]) + ': ' + detail
      if (undo) {
        profile[section] = profile[section].filter((entry) => entry !== line)
        delete state.memories[field]
      } else if (!profile[section].includes(line)) {
        profile[section].push(line)
        state.memories[field] = detail
      }
      const key = field === 'city' ? 'owner_current_city' : field === 'fullName' ? 'owner_full_name' : null
      if (key && (!profile[key] || profile[key] === detail)) {
        profile[key] = undo ? null : detail
      }
    }
    profile.updatedAt = new Date().toISOString()
    await persistOwnerProfile(profile, buildOwnerDocument(profile))
  })
}

/**
 * Check the active profile's installed functions and connection requirements
 * without loading tools, contacting providers or delaying the first message.
 */
function homeCapabilities(memories: IntroductionDetails): StarterCapabilities {
  if (!memories.city) {
    return { weather: false }
  }

  try {
    const functions = TOOLKIT_REGISTRY.getToolFunctions('weather', 'openmeteo', { forAgent: true })
    return { weather: Boolean(functions?.['getWeather']) && TOOLKIT_REGISTRY.isToolAvailable('weather', 'openmeteo') }
  } catch {
    return { weather: false }
  }
}

/**
 * Keep a usable first message available even if the owner goes Home immediately.
 */
export function homeSuggestions(memories: IntroductionDetails): string[] {
  return firstQuerySuggestions(memories, homeCapabilities(memories))
}

/**
 * The owner has reviewed the saved facts. Exclude contact details, family,
 * unconfirmed drafts and conversation history from this optional request.
 */
export async function tailorHomeSuggestions(
  memories: IntroductionDetails, apps: string[], signal: AbortSignal
): Promise<string[]> {
  const { work, interest, city } = memories
  const available = homeCapabilities(memories)
  const fallback = firstQuerySuggestions(memories, available)

  const hints = apps.filter(allowedStarter)
  const details = Boolean(work || interest || city)
  const source = details ? (hints.length ? 'details and apps' : 'details') : (hints.length ? 'apps' : 'none')
  const timeout = AbortSignal.timeout(STARTER_TIMEOUT_MS)
  const cancellationSignal = AbortSignal.any([signal, timeout])
  const started = Date.now()
  let outcome = 'skipped'

  try {
    if (!details && !hints.length) {
      return fallback
    }

    const input = { work, interest, city, apps: hints, available }
    const result = await LLM_PROVIDER.prompt(JSON.stringify(input), {
      dutyType: LLMDuties.Inference, usagePurpose: InferencePurpose.OwnerProfile,
      systemPrompt: STARTER_PROMPT, data: STARTER_SCHEMA, maxTokens: 320,
      disableThinking: true, shouldStream: false, maxRetries: 0, trackProviderErrors: false,
      timeout: STARTER_TIMEOUT_MS, cancellationSignal
    })
    cancellationSignal.throwIfAborted()
    if (!result) {
      outcome = 'provider unavailable or failed'
      return fallback
    }

    const suggestions = readStarters(result.output)
    outcome = suggestions.length ? 'generated ' + suggestions.length : 'invalid output'
    return [...new Set([...suggestions, ...fallback])].slice(0, STARTER_COUNT)
  } catch (error) {
    outcome = timeout.aborted ? 'timeout' : signal.aborted ? 'cancelled' : classifyRequestFailure(error)
    return fallback
  } finally {
    // Keep diagnostics local and omit app names, answers and model output.
    LogHelper.debug(`Onboarding suggestions | source=${source} | outcome=${outcome} | elapsed=${Date.now() - started}ms`)
    if (!signal.aborted) {
      LLM_PROVIDER.prefillAgentPrompt()
    }
  }
}

/** Only the server decides which question comes next and which facts may be confirmed. */
export async function respond(state: SetupState, input: IntroductionResponse & { step: IntroductionStep | IntroductionField },
  local: boolean, options: {
    environment?: FellowEnvironment
    onProgress?: (activity: AgentProgressMessage) => void
  } = {}): Promise<Introduction | null> {
  const step = state.step
  if (input.action === 'undo') {
    const detail = state.memories[input.step]
    if (step !== 'home' || !detail) {
      throw new Error('No saved detail.')
    }
    await changeMemory(state, { [input.step]: detail }, true)
    await saveSetup(state)
    return introduction(state)
  }
  if (!step || step !== input.step) {
    throw new Error('Stale onboarding step.')
  }
  if (step === 'home' && input.action === 'finish') {
    await message(state, 'leon', 'introduction-farewell-leon', homeMessage(state.memories.name))
    finishSetup()
    recordOnboarding({ step: 'question', question: step, outcome: 'answered' })
    recordOnboarding({ step: 'personalization', outcome: 'completed' })
    return null
  }
  if (step === 'home' || input.action === 'finish') {
    throw new Error('Expected the final confirmation.')
  }

  const draft = state.draft ??= {}
  let reply = ''
  let skipped = input.action === 'skip' || (input.action === 'confirm' && !Object.keys(input.details).length)
  let retry = false
  const activities: AgentProgressMessage[] = []
  const progress = (content: string): void => {
    const activity = { id: introductionReplyId(state.turn ?? 0) + '-' + activities.length,
      content, iconName: 'brain', createdAt: Date.now() }
    activities.push(activity)
    options.onProgress?.(activity)
  }
  let searched = false
  if (input.action === 'confirm' && step === 'review') {
    if (Object.keys(input.details).some((field) => !Object.hasOwn(draft, field))) {
      throw new Error('Unexpected detail.')
    }
    if (Object.keys(input.details).length > 0) {
      await changeMemory(state, input.details)
      progress('I saved your details in OWNER.md.')
    }
  } else if ((input.action === 'reply' && step !== 'review' && step !== 'music') ||
    (input.action === 'import' && step === 'fellows')) {
    const notes = input.action === 'import'
    if (notes && (!local || !input.sources.length || input.sources.some((id) => !state.sources?.some((source) => source.id === id)))) {
      throw new Error('Unexpected source.')
    }
    const value = notes ? '' : input.answer.trim()
    if (!notes && (!value || value.length > INTRODUCTION_REPLY_LIMIT)) {
      throw new Error('No usable reply.')
    } else if (step === 'name' && value === state.suggestedName) {
      draft.name = value
    } else {
      const history = notes ? [] : await CONVERSATION_LOGGER.load({
        sessionId: state.sessionId, nbOfLogsToLoad: 5, sortBySentAt: true
      })
      // Keep the model and the draft limited to the same unanswered questions.
      const fields = (Object.keys(INTRODUCTION_FIELDS) as IntroductionField[]).filter((field) =>
        !draft[field] && field !== 'name' && (field !== 'fullName' || draft.name))
      const result = await interpretIntroduction(step, value, {
        ...(notes && { search: await createFellowSearch(input.sources, options.environment, progress), fields }),
        question: history.at(-1)?.message || introductionQuestion(step, draft, state.suggestedName),
        recent: history.slice(0, -1).map((entry) => entry.who + ': ' + entry.message),
        ...(local && !notes && { findSources: async (): Promise<number> => {
          searched = true
          state.sources = await listFellowNotes(options.environment, (name) => progress('Checking ' + name))
          return state.sources.length
        } })
      })
      let added = false
      for (const field of Object.keys(result.details) as IntroductionField[]) {
        if (notes && !fields.includes(field)) {
          continue
        }
        draft[field] = result.details[field]!
        added = true
      }
      skipped = result.skip
      reply = result.reply
      retry = !notes && !result.skip && (step === 'fellows' || step === 'about'
        ? !added : !introductionAnswered(step, draft) && !(step === 'name' && draft.fullName))
    }
  } else if (input.action !== 'skip' && !(step === 'music' && input.action === 'reply')) {
    throw new Error('Unexpected response.')
  }

  let next = retry ? step : nextIntroductionStep(step, draft)
  if (searched && state.sources?.length) {
    if (step !== 'fellows') {
      state.resumeStep = next
    }
    next = 'fellows'
  } else {
    if (searched) {
      reply = 'I didn’t find any notes or messages here.'
      next = step === 'fellows' ? nextIntroductionStep(step, draft) : step
    }
    if (step === 'fellows' && next !== step && state.resumeStep) {
      const resume = state.resumeStep
      next = introductionAnswered(resume, draft) ? nextIntroductionStep(resume, draft) : resume
      delete state.resumeStep
    }
    if (next === 'fellows' && step !== 'fellows') {
      state.sources = local ? await listFellowNotes(options.environment) : []
      if (!state.sources.length) {
        next = nextIntroductionStep(next, draft)
      }
    }
  }
  const id = introductionReplyId(state.turn ?? 0)
  await message(state, 'owner', id, StringHelper.redactSecrets(introductionReply(step, input)))
  state.turn = (state.turn ?? 0) + 1
  state.step = next
  if (next !== 'name' && state.resumeStep !== 'name') {
    delete state.suggestedName
  }
  let question = introductionQuestion(next, draft, state.suggestedName)
  if (next === 'fellows' && state.sources?.length && (searched || step !== next)) {
    const names = [...new Set(state.sources.map((source) => source.fellow))]
    question = introductionFellowsQuestion(names, searched)
  } else if (retry && reply && !searched) {
    question = ''
  }
  if (next !== 'fellows') {
    delete state.sources
  }
  if (next === 'home') {
    delete state.draft
  }
  if (next === 'music' && draft.name) {
    reply = 'Nice to meet you, ' + draft.name + '.'
  }
  await message(state, 'leon', id + ':leon', [reply, question].filter(Boolean).join('\n\n'), activities)
  await saveSetup(state)

  // A request to consult another app can suspend the current question.
  if (skipped || !searched || next === step || step === 'fellows') {
    recordOnboarding({
      step: 'question', question: step,
      outcome: skipped ? 'skipped' : next === step ? 'clarification' : 'answered'
    })
  }

  return introduction(state, local)
}
