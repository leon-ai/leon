export const STARTER_TIMEOUT_MS = 15_000
export const RECENT_COUNT = 3
export const PROFILE_COUNT = 2

export const STARTER_THEMES = [
  'code', 'art', 'writing', 'planning', 'learning', 'research',
  'conversation', 'ideas', 'health', 'travel', 'music', 'photography',
  'video', 'design', 'data', 'automation', 'finance', 'cooking',
  'nature', 'fitness', 'languages', 'games'
] as const

export interface SessionStarter {
  message: string
  theme: typeof STARTER_THEMES[number]
}

// These also keep suggestions available when the server cannot reach the model.
export const DEFAULT_STARTERS: SessionStarter[] = [
  { theme: 'ideas', message: 'Brainstorm three ways to get unstuck on a project' },
  { theme: 'writing', message: 'Help me turn a rough idea into a short pitch' },
  { theme: 'research', message: 'Help me weigh the pros and cons of a decision' },
  { theme: 'planning', message: 'Help me plan my day around my priorities' },
  { theme: 'learning', message: 'Teach me something surprising about one of my interests' }
]

/**
 * Keep task manager setup out of the first conversation, including observed app hints.
 */
export function allowedStarter(text: string): boolean {
  return !text.toLowerCase().includes('ticktick')
}
