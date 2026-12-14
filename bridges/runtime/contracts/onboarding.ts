/** The client needs only a silhouette, never hardware identifiers. */
export type MachineKind = 'macbook' | 'imac' | 'windows-laptop' | 'windows-desktop' |
  'linux-laptop' | 'linux-desktop' | 'computer'

export const LINUX_DISTRIBUTIONS = {
  ubuntu: 'Ubuntu', debian: 'Debian', fedora: 'Fedora', arch: 'Arch Linux',
  linuxmint: 'Linux Mint', manjaro: 'Manjaro', opensuse: 'openSUSE'
}
export type LinuxDistribution = keyof typeof LINUX_DISTRIBUTIONS
export const INTRODUCTION_DETAIL_LIMIT = 160
export const INTRODUCTION_REPLY_LIMIT = 160
export const INTRODUCTION_SAVES = {
  name: 'I saved your preferred name in OWNER.md.',
  city: 'I saved your city in OWNER.md.',
  interest: 'I saved your interest in OWNER.md.'
}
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
  music: 'May I put on a little music?',
  city: 'Which city should I use for local weather and Vibes?',
  interest: 'What’s something you’d love to spend more time on?',
  home: 'I’m ready when you are. Shall we go home?'
}
/**
 * Only suggest a name. The owner's reply determines what goes in the profile.
 */
export function introductionNameQuestion(suggestion?: string): string {
  return suggestion ? 'Should I call you ' + suggestion + '?' : INTRODUCTION_QUESTIONS.name
}

export const MUSIC_CHOICES = [{ value: 'play', label: 'Sounds good' }, { value: 'skip', label: 'Skip' }]
export type IntroductionStep = keyof typeof INTRODUCTION_QUESTIONS
export interface IntroductionSource {
  id: string
  fellow: string
}

export interface Introduction {
  sessionId: string
  step: IntroductionStep
  suggestedName?: string
  remembered: Exclude<IntroductionStep, 'music' | 'home'>[]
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
  | { stage: 'recommended', name: string, precision: string, sizeBytes: number, vision: boolean }
  | { stage: 'downloading', kind: 'weights' | 'vision', fileName: string, sizeBytes: number, downloadedBytes: number }
  | { stage: 'installed', model: string }
  | { stage: 'failed', message: string }

export interface LocalModelJob {
  id: string
  progress: LocalModelProgress
}
