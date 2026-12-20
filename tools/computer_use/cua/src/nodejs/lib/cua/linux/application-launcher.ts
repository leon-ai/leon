import path from 'node:path'

import { hasText } from '../../utils'

const APP_SUGGESTION_LIMIT = 4

/**
 * Linux desktop entries can omit their publisher from the display name.
 * Keep aliases tied to a registered launcher, never arbitrary commands.
 */
export function linuxAppNames(app: Record<string, unknown>): string[] {
  const id = app['bundle_id']
  const command = app['launch_path']
  const name = app['name']
  if (!hasText(id) || !hasText(command) || !hasText(name)) {
    return []
  }

  const parts = id.split('.')
  const publisher = parts.at(-2)
  const aliases = [id]
  const executable = command.trim().split(' ')[0]
  if (executable && !executable.startsWith('"') && !executable.startsWith('\'')) {
    aliases.push(path.posix.basename(executable))
  }
  if (publisher && parts.length >= 3) {
    aliases.push(`${publisher} ${name}`, `${publisher} ${parts.at(-1)}`)
  }

  return aliases.map((alias) => alias.toLowerCase())
}

/**
 * Suggest possible desktop IDs without treating partial names as launch authority.
 */
export function linuxAppSuggestions(apps: Record<string, unknown>[], requested?: string): string {
  const words = requested?.toLowerCase().split(' ').filter(hasText)
  const ids = new Set<string>()

  for (const app of apps) {
    const id = app['bundle_id']
    const name = app['name']
    if (hasText(id) && hasText(name) && hasText(app['launch_path']) &&
        (!words || words.some((word) => name.toLowerCase().includes(word)))) {
      ids.add(id)
      if (ids.size === APP_SUGGESTION_LIMIT) {
        break
      }
    }
  }

  return ids.size ? ` Possible bundle_id values for open_app: ${JSON.stringify([...ids])}.` : ''
}
