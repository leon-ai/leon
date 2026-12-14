import fs from 'node:fs'
import path from 'node:path'

import { LEON_PROFILES_PATH } from '../server/src/leon-roots'
import { getProfilePaths, type ProfilePaths } from '../server/src/core/profile-runtime/profile-paths'
import type { LeonConfig } from '../server/src/config'
import type { ConversationSession } from '../server/src/core/session-manager'

/**
 * Session activity selects the default profile without changing owner state.
 */
export function getLatestProfile(directory = LEON_PROFILES_PATH): string {
  const profiles = (fs.existsSync(directory) ? fs.readdirSync(directory, { withFileTypes: true }) : [])
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const paths = getProfilePaths(entry.name, directory)
      if (!fs.existsSync(paths.config)) {
        return null
      }

      const indexPath = path.join(paths.sessions, 'index.json')
      const index = fs.existsSync(indexPath)
        ? JSON.parse(fs.readFileSync(indexPath, 'utf8')) as {
          sessions: Array<{ lastMessageAt: number | null, createdAt: number }>
        }
        : null

      return {
        name: entry.name,
        lastActivity: Math.max(0, ...(index?.sessions || []).map(
          (session) => session.lastMessageAt || session.createdAt
        )),
        configuredAt: fs.statSync(paths.config).mtimeMs
      }
    })
    .filter((profile) => profile !== null)
    .sort((left, right) => right.lastActivity - left.lastActivity ||
      right.configuredAt - left.configuredAt || left.name.localeCompare(right.name))

  if (!profiles[0]) {
    throw new Error('No configured Leon profile is available.')
  }

  return profiles[0].name
}

/**
 * Honor the active session’s selection before the profile’s agent and default models.
 */
export async function getActiveProfileModel(profile: ProfilePaths, config: LeonConfig['llm']): Promise<string> {
  const indexPath = path.join(profile.sessions, 'index.json')
  const index = await fs.promises.readFile(indexPath, 'utf8').then(
    (content) => JSON.parse(content) as {
      activeSessionId: string
      sessions: ConversationSession[]
    },
    (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') {
        throw error
      }
      return null
    }
  )
  const activeSession = index?.sessions.find(
    (session) => session.id === index.activeSessionId
  )
  return activeSession?.modelTarget || config.agent || config.default || ''
}
