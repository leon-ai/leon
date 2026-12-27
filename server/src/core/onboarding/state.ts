import fs from 'node:fs'
import { randomUUID } from 'node:crypto'

import { getProfilePaths } from '../profile-runtime/profile-paths'
import { FileHelper } from '@/helpers/file-helper'
import {
  INTRODUCTION_TOPICS, type Introduction, type IntroductionStep, type IntroductionDetails,
  type IntroductionSource, type IntroductionCoverage
} from '@@/bridges/runtime/contracts/onboarding'

export interface SetupState {
  sessionId: string
  connected?: { provider: string, name: string }
  step?: IntroductionStep
  suggestedName?: string
  memories: IntroductionDetails
  draft?: IntroductionDetails
  origins?: IntroductionDetails
  coverage?: IntroductionCoverage
  sources?: IntroductionSource[]
  resumeStep?: IntroductionStep
  turn?: number
}

function filename(profile?: string): string {
  return getProfilePaths(profile).onboarding
}

/** Arm onboarding only during creation of a new packaged profile, before its config exists. */
export async function prepareOnboarding(): Promise<void> {
  if (!fs.existsSync(getProfilePaths().config) && !hasOnboarding()) {
    await FileHelper.writeAtomicJSON(filename(), { sessionId: randomUUID(), memories: {} }, { exclusive: true })
  }
}

/** Existing installations have no marker and keep their settings. */
export function hasOnboarding(profile?: string): boolean {
  return fs.existsSync(filename(profile))
}

/** Read state in the authenticated request's profile. */
export function readSetup(): SetupState {
  const state = JSON.parse(fs.readFileSync(filename(), 'utf8')) as SetupState
  // An update can interrupt one of the formerly separate personal questions.
  for (const key of ['step', 'resumeStep'] as const) {
    if (state[key] && Object.hasOwn(INTRODUCTION_TOPICS, state[key])) {
      state[key] = 'about'
    }
  }
  return state
}

/** Keep progress recoverable after a restart. */
export async function saveSetup(state: SetupState): Promise<void> {
  await FileHelper.writeAtomicJSON(filename(), state)
}

/** Complete the handoff only once the final message is durable. */
export function finishSetup(): void {
  fs.unlinkSync(filename())
}

/** Share progress, without copying profile facts into authentication or client storage. */
export function introduction(state: SetupState, local = false): Introduction {
  if (!state.step) {
    throw new Error('No introduction is active.')
  }
  return {
    sessionId: state.sessionId,
    turn: state.turn ?? 0,
    ...(local && state.step === 'fellows' && { sources: state.sources ?? [] }),
    ...(state.step === 'review' && {
      details: state.draft ?? {}, origins: state.origins ?? {},
      ...(state.coverage && { coverage: state.coverage })
    }),
    step: state.step,
    ...(state.suggestedName && { suggestedName: state.suggestedName }),
    remembered: Object.keys(state.memories) as Introduction['remembered']
  }
}
