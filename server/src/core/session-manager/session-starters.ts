import type { SessionStarter } from '@@/bridges/runtime/contracts/session-starters'
import { MEMORY_MANAGER } from '@/core'
import { readOwnerProfileSync } from '../context-manager/owner-profile'
import { generateStarters } from '../onboarding/generate-starters'
import { SESSION_PROMPT, SESSION_SCHEMA, sessionStarters } from '../onboarding/starters'
import { StringHelper } from '@/helpers/string-helper'
import { CONVERSATION_REPOSITORY } from './conversation-repository'

const SESSION_SAMPLE = 20
const MAX_HINTS = 5
const MAX_HINT_LENGTH = 240

/**
 * Limit what the suggestion model sees to short, non-secret hints.
 */
function hints(values: string[]): string[] {
  return values.filter((text) => {
    return text.trim() && text.length <= MAX_HINT_LENGTH && StringHelper.redactSecrets(text) === text
  }).slice(0, MAX_HINTS)
}

/**
 * Use session topics instead of message bodies. Temporary context and the owner profile
 * are profile-wide, while a selected workspace narrows the conversation sample.
 */
export async function suggestSessionMessages(signal: AbortSignal, workspaceId?: string): Promise<SessionStarter[]> {
  const owner = readOwnerProfileSync()
  const temporary = await MEMORY_MANAGER.getTemporaryContext().catch(() => [])
  const sessions = CONVERSATION_REPOSITORY.listSessions({
    limit: SESSION_SAMPLE,
    ...(workspaceId && { workspaceId })
  }).items
  const topics = hints(sessions
    .filter((session) => session.messageCount && session.isTitleGenerated)
    .sort((a, b) => (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0))
    .map((session) => session.title))
  const memory = hints(temporary.filter((item) => !item.currentLocation).map((item) => item.content))
  const work = hints([...(owner.owner_current_role ? [owner.owner_current_role] : []), ...owner.workAndCareer])
  const interests = hints(owner.preferences)
  const hasRecent = Boolean(topics.length || memory.length)
  const hasProfile = Boolean(work.length || interests.length)

  const output = hasRecent || hasProfile ? await generateStarters(
    { recent: { topics, memory }, profile: { work, interests } },
    SESSION_PROMPT, SESSION_SCHEMA, 640, signal
  ) : undefined

  return sessionStarters(output, hasRecent, hasProfile)
}
