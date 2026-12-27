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
  interest: 'Hobbies', family: 'Family and relationships', email: 'Email address',
  language: 'Language', background: 'Personal background', project: 'Long-term project',
  communication: 'Communication preference', preference: 'Lasting preference', routine: 'Routine'
}
export type IntroductionField = keyof typeof INTRODUCTION_FIELDS
const REPEATABLE_FIELDS = new Set<IntroductionField>([
  'work', 'interest', 'family', 'language', 'background', 'project', 'communication', 'preference', 'routine'
])
export const INTRODUCTION_FACT_LIMIT = 16
export type IntroductionKey = IntroductionField | `${IntroductionField}.${number}`
export type IntroductionDetails = Partial<Record<IntroductionKey, string>>

/**
 * Stable keys keep edits and undo attached to the same fact when a sibling is removed.
 */
export function introductionKeys(field: IntroductionField): IntroductionKey[] {
  const keys: IntroductionKey[] = [field]
  if (REPEATABLE_FIELDS.has(field)) {
    for (let index = 2; index <= INTRODUCTION_FACT_LIMIT; index++) {
      keys.push(`${field}.${index}`)
    }
  }
  return keys
}

/**
 * Resolve the profile category shared by all facts of one kind.
 */
export function introductionField(key: IntroductionKey): IntroductionField {
  return key.split('.')[0] as IntroductionField
}

/**
 * Distinguish repeated details in review and undo controls.
 */
export function introductionLabel(key: IntroductionKey): string {
  const number = key.split('.')[1]
  return INTRODUCTION_FIELDS[introductionField(key)] + (number ? ' ' + number : '')
}

export const INTRODUCTION_WAVE = '👋'
export const INTRODUCTION_OPENING = [
  INTRODUCTION_WAVE + ' Hi, I’m Leon. I just came to life.',
  'I’m glad you’re here. 💙\n\n' +
  'Months from now, you might ask me, “Remember that idea we talked about?” ' +
  'I’ll remember why it mattered to you, and we can pick up where we left off.\n\n' +
  'Sometimes I’ll be the one to bring it up, because I’ve found something that could help you make it happen.',
  'My creators first shared me as open source in 2019 because they believe personal AI should belong to you.\n\n' +
  'As we get to know each other, I’ll learn how you like things done. When we find a way that works for you, ' +
  'I can remember the steps and handle them across your apps next time.',
  'The world can get noisy.\n\n' +
  'I want you to have more time for the people you love and the things that make you feel like yourself.'
]
/**
 * Close the introduction in conversation history.
 */
export function homeMessage(name?: string): string {
  const greeting = name ? 'I’m glad we met, ' + name + '.' : 'I’m glad we met.'
  return greeting + ' 🏠'
}

export const INTRODUCTION_QUESTIONS = {
  name: 'What would you like me to call you?',
  music: 'Let’s get cozy. May I put on a little music?',
  fellows: 'May I use their notes and messages to get to know you better?',
  city: 'Which city do you call home? I’ll use it for local weather and Vibes.',
  about: 'I’d love to know a little more about you. 😊 Share as much or as little as you like.',
  review: 'Here’s what I’ve learned about you. What should I remember?',
  home: 'I’m ready when you are. Shall we go home? 🏠'
}
export const INTRODUCTION_TOPICS = {
  work: 'What you do or what you’re working on',
  interest: 'What you love doing in your free time',
  family: 'Who’s close to your heart, pets included 🐾',
  email: 'An email address you’d like me to remember'
} satisfies Partial<Record<IntroductionField, string>>

function remainingTopics(details: IntroductionDetails): string[] {
  return Object.entries(INTRODUCTION_TOPICS)
    .filter(([field]) => !(field in details))
    .map(([, label]) => '- ' + label)
}

/**
 * Keep the invitation in sync with details already offered or found by AI fellows.
 */
export function introductionQuestion(step: IntroductionStep, details: IntroductionDetails, suggestion?: string): string {
  if (step === 'name') {
    const question = suggestion ? 'Should I call you ' + suggestion + '?' : INTRODUCTION_QUESTIONS.name
    return 'Once we’ve met, I’ll take you home to your full workspace.\n\n' + question
  }
  if (step === 'about') {
    // With no answers, skipping this question also skips the review screen.
    const notice = Object.keys(details).length ? '' :
      '\n\nI may share app names with your chosen model to suggest things we can do together.'
    return INTRODUCTION_QUESTIONS.about + '\n\n' + remainingTopics(details).join('\n') + notice
  }
  return INTRODUCTION_QUESTIONS[step]
}

/**
 * Name only fellows with local context available for this introduction.
 */
export function introductionFellowsQuestion(fellows: string[], requested = false): string {
  const names = new Intl.ListFormat('en').format(fellows.map((name) => '**' + name + '**'))
  const greeting = requested ? 'I found ' + names + '.' : 'I spotted ' + names + '. Just a little jealous 🤏'
  return greeting + '\n\n' + INTRODUCTION_QUESTIONS.fellows
}

export const FELLOW_CONSENT = 'Yes, take a look'
export const MUSIC_CHOICES = [{ value: 'play', label: 'Sounds good' }, { value: 'skip', label: 'Skip' }]
export type IntroductionStep = keyof typeof INTRODUCTION_QUESTIONS
export interface IntroductionSource {
  id: string
  fellow: string
  kind: 'memories' | 'messages'
}

/**
 * Use the same description for consent and the evidence shown during review.
 */
export function introductionSourceLabel(fellow: string, kind: IntroductionSource['kind']): string {
  return fellow + (kind === 'memories' ? ' notes' : ' messages')
}

export type IntroductionResponse =
  | { action: 'reply', answer: string }
  | { action: 'skip' | 'finish' }
  | { action: 'import', sources: string[] }
  | { action: 'confirm', details: IntroductionDetails }
  | { action: 'undo', step: IntroductionKey }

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

/**
 * A fellow search can fill in the next question while the conversation is paused.
 */
export function introductionAnswered(step: IntroductionStep, details: IntroductionDetails): boolean {
  return step === 'about' ? remainingTopics(details).length === 0 : step in details
}

/** Skip questions answered earlier in the conversation. */
export function nextIntroductionStep(step: IntroductionStep, details: IntroductionDetails): IntroductionStep {
  const order = Object.keys(INTRODUCTION_QUESTIONS) as IntroductionStep[]
  for (const next of order.slice(order.indexOf(step) + 1)) {
    if (next === 'review' && !Object.keys(details).length) {
      continue
    }
    if (!introductionAnswered(next, details)) {
      return next
    }
  }

  return 'home'
}

export interface IntroductionCoverage {
  memories: number
  messages: number
}

export interface Introduction {
  sessionId: string
  step: IntroductionStep
  suggestedName?: string
  remembered: IntroductionKey[]
  origins?: IntroductionDetails
  coverage?: IntroductionCoverage
  turn?: number
  sources?: IntroductionSource[]
  details?: IntroductionDetails
}
export interface OnboardingStatus {
  machine: MachineKind
  distribution?: LinuxDistribution
  shareMetrics?: boolean
  introduction?: Introduction
  suggestions: { id: string, provider: string, label: string, description?: string, signIn?: boolean, subscription?: boolean }[]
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
