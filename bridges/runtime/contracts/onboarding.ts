/** The client needs only a silhouette, never hardware identifiers. */
export type MachineKind = 'macbook' | 'imac' | 'windows-laptop' | 'windows-desktop' |
  'linux-laptop' | 'linux-desktop' | 'computer'

export const LINUX_DISTRIBUTIONS = {
  ubuntu: 'Ubuntu', debian: 'Debian', fedora: 'Fedora', arch: 'Arch Linux',
  linuxmint: 'Linux Mint', manjaro: 'Manjaro', opensuse: 'openSUSE'
}
export type LinuxDistribution = keyof typeof LINUX_DISTRIBUTIONS
export const INTRODUCTION_REPLY_LIMIT = 1_024
export const INTRODUCTION_DETAIL_LIMIT = 160
export const INTRODUCTION_FIELDS = {
  name: 'Preferred name', fullName: 'Full name', city: 'Home city', work: 'Work',
  interest: 'Hobbies', family: 'Family and relationships', email: 'Email address'
}
export type IntroductionField = keyof typeof INTRODUCTION_FIELDS
export type IntroductionDetails = Partial<Record<IntroductionField, string>>
export const INTRODUCTION_WAVE = '👋'
export const INTRODUCTION_OPENING = [
  INTRODUCTION_WAVE + ' Hi, I’m Leon. I just came to life.',
  'The world can get noisy. Take it easy. I’m here with you. My creators first shared me in 2019 because they ' +
  'believe personal AI should belong to you. Let’s get to know each other at your pace. ' +
  'I’d love to help you make more time for your ideas and the people you love.'
]
export const HOME_MESSAGE = 'It’s time to go home. 🏠 I’m glad we met.'
export const INTRODUCTION_QUESTIONS = {
  name: 'What would you like me to call you?',
  music: 'Let’s get cozy. May I put on a little music?',
  fellows: 'May I search your notes and messages to get to know you?',
  city: 'Which city do you call home? I’ll use it for local weather and Vibes.',
  work: 'What do you spend your days working on?',
  interest: 'What’s something you’d love to spend more time on?',
  family: 'Is there anyone important in your life you’d like me to know about?',
  email: 'Is there an email address you’d like me to remember?',
  review: 'Here’s what I picked up. What would you like me to remember?',
  home: 'I’m ready when you are. Shall we go home?'
}
/**
 * Only suggest a name. The owner's reply determines what goes in the profile.
 */
export function introductionNameQuestion(suggestion?: string): string {
  return suggestion ? 'Should I call you ' + suggestion + '?' : INTRODUCTION_QUESTIONS.name
}

/**
 * Name only fellows with local context available for this introduction.
 */
export function introductionFellowsQuestion(fellows: string[], requested = false): string {
  const names = new Intl.ListFormat('en').format(fellows.map((name) => '**' + name + '**'))
  if (requested) {
    return 'I can search your notes and messages with ' + names + '. Shall I?'
  }
  return 'I spotted ' + names + '. Just a little jealous 🤏\n\n' + INTRODUCTION_QUESTIONS.fellows
}

export const FELLOW_CONSENT = 'Yes, take a look'
export const MUSIC_CHOICES = [{ value: 'play', label: 'Sounds good' }, { value: 'skip', label: 'Skip' }]
export type IntroductionStep = keyof typeof INTRODUCTION_QUESTIONS
export interface IntroductionSource {
  id: string
  fellow: string
}

export type IntroductionResponse =
  | { action: 'reply', answer: string }
  | { action: 'skip' | 'finish' }
  | { action: 'import', sources: string[] }
  | { action: 'confirm', details: IntroductionDetails }
  | { action: 'undo', step: IntroductionField }

/**
 * Keep pending feed entries and saved messages on the same turn across retries.
 */
export function introductionReplyId(turn: number): string {
  return 'introduction-reply-' + turn + '-owner'
}

/**
 * Never copy imported notes or messages into the conversation.
 */
export function introductionReply(step: IntroductionStep, input: IntroductionResponse): string {
  if (input.action === 'import') {
    return FELLOW_CONSENT
  }
  if (input.action === 'reply') {
    if (step === 'music') {
      return MUSIC_CHOICES[0]!.label
    }
    return input.answer.trim()
  }
  return input.action === 'confirm' && Object.keys(input.details).length ? 'Save these details' : 'Skip'
}

/** Skip questions answered earlier in the conversation. */
export function nextIntroductionStep(step: IntroductionStep, details: IntroductionDetails): IntroductionStep {
  const order = Object.keys(INTRODUCTION_QUESTIONS) as IntroductionStep[]
  for (const next of order.slice(order.indexOf(step) + 1)) {
    if (next === 'review' && !Object.keys(details).length) {
      continue
    }
    if (!(next in details)) {
      return next
    }
  }

  return 'home'
}

export interface Introduction {
  sessionId: string
  step: IntroductionStep
  suggestedName?: string
  remembered: IntroductionField[]
  turn?: number
  sources?: IntroductionSource[]
  details?: IntroductionDetails
}
export interface OnboardingStatus {
  machine: MachineKind
  distribution?: LinuxDistribution
  shareMetrics?: boolean
  introduction?: Introduction
  suggestions: { id: string, provider: string, label: string, description?: string, signIn?: boolean }[]
  connected?: { provider: string, name: string }
  localModels: string[]
  localJob?: LocalModelJob
}

/** Only display data crosses into the web app. The installer retains the pinned download plan. */
export type LocalModelProgress =
  | { stage: 'fitting', steps: string[] }
  | { stage: 'checking', message: string }
  | { stage: 'recommended', name: string, precision: string, sizeBytes: number, vision: boolean, draft?: boolean }
  | { stage: 'downloading', kind: 'weights' | 'vision' | 'draft', fileName: string, sizeBytes: number, downloadedBytes: number }
  | { stage: 'installed', model: string }
  | { stage: 'failed', message: string }

export interface LocalModelJob {
  id: string
  progress: LocalModelProgress
}
