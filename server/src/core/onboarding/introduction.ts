import {
  HOME_MESSAGE, INTRODUCTION_OPENING, INTRODUCTION_QUESTIONS, INTRODUCTION_SAVES,
  introductionNameQuestion, type Introduction, type IntroductionStep
} from '@@/bridges/runtime/contracts/onboarding'
import { CONVERSATION_LOGGER, POST_TURN_MAINTENANCE_QUEUE } from '@/core'
import { CONVERSATION_SESSION_MANAGER } from '../session-manager'
import { refreshActiveProfileLLMRuntime } from '../profile-runtime/initialize-profile-runtime'
import { buildOwnerDocument, readOwnerDocumentSync, readOwnerProfileSync } from '../context-manager/owner-profile'
import { persistOwnerProfile } from '../context-manager/owner-profile-sync'
import { recordOnboarding } from '../telemetry/profile-telemetry'
import { suggestOwnerName } from './machine'
import { finishSetup, introduction, saveSetup, type SetupState } from './state'

const SECTIONS = { name: 'identity', city: 'homeAndImportantPlaces', interest: 'preferences' } as const
const NEXT = { name: 'music', music: 'city', city: 'interest', interest: 'home', home: null } as const

function message(state: SetupState, who: 'owner' | 'leon', id: string, text: string,
  saved?: keyof typeof INTRODUCTION_SAVES): Promise<void> {
  // Stable per-session IDs let an interrupted setup replay without duplicating the greeting.
  return CONVERSATION_LOGGER.upsert({
    who, messageId: `introduction-${id}-${who}`, message: text, isAddedToHistory: true,
    ...(saved && { agentResponseTrace: {
      planSteps: [], toolCalls: [],
      progressMessages: [{
        id: 'saved-' + saved, createdAt: Date.now(), iconName: 'brain', content: INTRODUCTION_SAVES[saved]
      }]
    } })
  }, { sessionId: state.sessionId })
}

/** Start a regular conversation after connecting a model. */
export async function meet(state: SetupState): Promise<Introduction> {
  if (!state.connected) {
    throw new Error('Connect a model first.')
  }
  if (!state.step) {
    // The server may have started without a model or with a different account.
    await refreshActiveProfileLLMRuntime()
    CONVERSATION_SESSION_MANAGER.createSession(state.sessionId)
    for (const [index, line] of INTRODUCTION_OPENING.entries()) {
      await message(state, 'leon', String(index), line)
    }
    state.step = 'name'
    const suggestion = suggestOwnerName()
    if (suggestion) {
      state.suggestedName = suggestion
    }
    await message(state, 'leon', state.step, introductionNameQuestion(suggestion))
    await saveSetup(state)
    recordOnboarding({ step: 'personalization', outcome: 'started' })
  }
  return introduction(state)
}

async function changeMemory(state: SetupState, step: IntroductionStep, value?: string): Promise<void> {
  await POST_TURN_MAINTENANCE_QUEUE.runOwnerProfileUpdate(async () => {
    if (step === 'home' || step === 'music') {
      throw new Error('No profile field for this step.')
    }
    const profile = readOwnerProfileSync()
    // Only edit a generated document during setup. Never replace a manually curated file.
    if (readOwnerDocumentSync().trimEnd() !== buildOwnerDocument(profile).trimEnd()) {
      throw new Error('Owner document changed.')
    }

    const detail = value || state.memories[step]
    if (!detail) {
      return
    }
    const lines = profile[SECTIONS[step]]
    const line = step === 'name' ? `Preferred name: ${detail}`
      : step === 'city' ? `Current city: ${detail}` : `Enjoys ${detail}`
    if (value) {
      if (!lines.includes(line)) {
        lines.push(line)
      }
      state.memories[step] = value
    } else {
      profile[SECTIONS[step]] = lines.filter((item) => item !== line)
      delete state.memories[step]
    }
    if (step === 'city' && (!profile.owner_current_city || profile.owner_current_city === detail)) {
      profile.owner_current_city = value ?? null
    }
    profile.updatedAt = new Date().toISOString()
    await persistOwnerProfile(profile, buildOwnerDocument(profile))
  })
}

/** Each optional reply belongs to the original session. Undo affects the profile only. */
export async function respond(state: SetupState, action: 'reply' | 'skip' | 'finish' | 'undo',
  step: IntroductionStep, answer?: string): Promise<Introduction | null> {
  if (!state.step || (action !== 'undo' && state.step !== step) || (action === 'finish' && step !== 'home')) {
    throw new Error('Stale onboarding step.')
  }
  if (step === 'home' && action !== 'finish') {
    throw new Error('Expected the final confirmation.')
  }
  if (action === 'undo') {
    await changeMemory(state, step)
    await saveSetup(state)
    return introduction(state)
  }

  const next = NEXT[step]
  let saved: keyof typeof INTRODUCTION_SAVES | undefined
  if (step !== 'home') {
    const value = action === 'reply' ? answer?.trim() : 'Skip'
    if (!value || /[\r\n]/.test(value)) {
      throw new Error('Answer must be a single line.')
    }
    if (action === 'reply' && step !== 'music') {
      await changeMemory(state, step, value)
      saved = step
    }
    await message(state, 'owner', step, value)
  }
  if (!next) {
    await message(state, 'leon', 'farewell', HOME_MESSAGE)
    finishSetup()
    recordOnboarding({ step: 'personalization', outcome: 'completed' })
    return null
  }

  delete state.suggestedName
  state.step = next
  const greeting = next === 'music' && state.memories.name ? `Nice to meet you, ${state.memories.name}. ` : ''
  await message(state, 'leon', next, greeting + INTRODUCTION_QUESTIONS[next], saved)
  await saveSetup(state)
  return introduction(state)
}
