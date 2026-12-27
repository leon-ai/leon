import {
  homeMessage, INTRODUCTION_OPENING, INTRODUCTION_FIELDS, INTRODUCTION_REPLY_LIMIT,
  introductionFellowsQuestion, introductionReply, introductionReplyId,
  introductionAnswered, introductionQuestion, nextIntroductionStep, type Introduction, type IntroductionStep,
  introductionField, introductionKeys, type IntroductionKey, type IntroductionField,
  type IntroductionResponse, type IntroductionDetails
} from '@@/bridges/runtime/contracts/onboarding'
import { CONVERSATION_LOGGER, POST_TURN_MAINTENANCE_QUEUE } from '@/core'
import { CONVERSATION_SESSION_MANAGER } from '../session-manager'
import { refreshActiveProfileLLMRuntime } from '../profile-runtime/initialize-profile-runtime'
import { buildOwnerDocument, readOwnerDocumentSync, readOwnerProfileSync } from '../context-manager/owner-profile'
import { persistOwnerProfile } from '../context-manager/owner-profile-sync'
import { recordOnboarding } from '../telemetry/profile-telemetry'
import { StringHelper } from '@/helpers/string-helper'
import { listFellowNotes, createFellowSearch } from '../llm-manager/fellows/fellow-notes'
import type { FellowEnvironment } from '../llm-manager/fellows/fellow-catalog'
import type { AgentProgressMessage } from '../llm-manager/agent-progress-contract'
import { checkedDetail, interpretIntroduction, nextDetailKey } from './personalization'
import { suggestOwnerName } from './machine'
import { finishSetup, introduction, saveSetup, type SetupState } from './state'

const SECTIONS = {
  name: 'identity', fullName: 'identity', city: 'homeAndImportantPlaces', work: 'workAndCareer',
  interest: 'preferences', family: 'familyAndRelationships', email: 'identity',
  background: 'background', language: 'identity', communication: 'interactionPreferences',
  project: 'workAndCareer', preference: 'preferences', routine: 'preferences'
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
    const started = performance.now()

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
    recordOnboarding({
      step: 'personalization', outcome: 'started', processingMs: Math.round(performance.now() - started)
    })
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

    for (const id of Object.keys(values) as IntroductionKey[]) {
      const field = introductionField(id)
      const detail = checkedDetail(field, values[id]!)
      const section = SECTIONS[field]
      const line = field === 'interest' ? 'Enjoys ' + detail
        : (field === 'city' ? 'Current city' : INTRODUCTION_FIELDS[field]) + ': ' + detail
      if (undo) {
        profile[section] = profile[section].filter((entry) => entry !== line)
        delete state.memories[id]
      } else if (!profile[section].includes(line)) {
        profile[section].push(line)
        state.memories[id] = detail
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

/** Only the server decides which question comes next and which facts may be confirmed. */
export async function respond(state: SetupState, input: IntroductionResponse & { step: IntroductionStep | IntroductionKey },
  local: boolean, options: {
    environment?: FellowEnvironment
    onProgress?: (activity: AgentProgressMessage) => void
  } = {}): Promise<Introduction | null> {
  const started = performance.now()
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
    recordOnboarding({
      step: 'question', question: step, outcome: 'answered', processingMs: Math.round(performance.now() - started)
    })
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
        introductionKeys(field).some((key) => !draft[key]) && field !== 'name' && (field !== 'fullName' || draft.name))
      const search = notes ? await createFellowSearch(input.sources, options.environment, progress) : undefined
      const result = await interpretIntroduction(step, value, {
        ...(search && { search, fields }),
        question: history.at(-1)?.message || introductionQuestion(step, draft, state.suggestedName),
        recent: history.slice(0, -1).map((entry) => entry.who + ': ' + entry.message),
        ...(local && !notes && { findSources: async (): Promise<number> => {
          searched = true
          state.sources = await listFellowNotes(options.environment, (name) => progress('Checking ' + name))
          return state.sources.length
        } })
      }).finally(() => {
        search?.close()
      })
      if (search) {
        state.coverage = search.coverage
      }

      let added = false
      for (const id of Object.keys(result.details) as IntroductionKey[]) {
        const field = introductionField(id)
        const value = result.details[id]!
        const key = nextDetailKey(draft, field, value, !notes)

        if (!key || (notes && !fields.includes(field))) {
          continue
        }
        draft[key] = value
        const origin = result.origins?.[id]
        if (origin) {
          state.origins ??= {}
          state.origins[key] = origin
        } else {
          delete state.origins?.[key]
        }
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
    delete state.origins
    delete state.coverage
  }
  if (next === 'music' && draft.name) {
    reply = 'Nice to meet you, ' + draft.name + '.'
  }
  await message(state, 'leon', id + ':leon', [reply, question].filter(Boolean).join('\n\n'), activities)
  await saveSetup(state)

  // A request to consult another app can suspend the current question.
  if (skipped || !searched || next === step || step === 'fellows') {
    recordOnboarding({
      step: 'question', question: step, processingMs: Math.round(performance.now() - started),
      outcome: skipped ? 'skipped' : next === step ? 'clarification' : 'answered'
    })
  }

  return introduction(state, local)
}
