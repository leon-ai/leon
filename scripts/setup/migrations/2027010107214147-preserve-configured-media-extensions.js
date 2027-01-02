import fs from 'node:fs/promises'
import path from 'node:path'

import { parse } from 'yaml'

const DEFAULT_TIMEOUT_MS = 120_000
const EXTENSIONS = [
  ['media_production', 'figcraft'],
  ['media_production', 'lightcraft'],
  ['music_audio', 'chatterbox_onnx'],
  ['music_audio', 'ecapa'],
  ['music_audio', 'ultimate_vocal_remover_onnx']
]

/**
 * Setup seeds empty audio settings and the default editor timeout in every
 * profile. Keep tools explicitly selected or configured by that profile.
 */
export default async function migrate(profilePaths) {
  const config = await fs.readFile(profilePaths.config, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') {
      return ''
    }

    throw error
  })
  const allowed = parse(config)?.availability?.tools?.allowed
  const selected = new Set(Array.isArray(allowed)
    ? allowed.filter((id) => typeof id === 'string').map((id) => id.trim())
    : [])

  for (const [toolkit, tool] of EXTENSIONS) {
    const directory = path.join(profilePaths.tools, toolkit, tool)
    const receipt = path.join(directory, '.installation.json')
    const settings = await fs.readFile(path.join(directory, 'settings.json'), 'utf8')
      .then(JSON.parse).catch((error) => {
        if (error.code === 'ENOENT' || error instanceof SyntaxError) {
          return null
        }

        throw error
      })
    if (!settings || await fs.access(receipt).then(() => true, () => false)) {
      continue
    }

    const configured = toolkit === 'media_production' && Number.isInteger(settings.timeout_ms) &&
      settings.timeout_ms > 0 && settings.timeout_ms !== DEFAULT_TIMEOUT_MS
    if (!configured && !selected.has(tool) && !selected.has(`${toolkit}.${tool}`)) {
      continue
    }

    const temporary = `${receipt}.tmp`
    await fs.writeFile(temporary, '{"installed":true}\n', { mode: 0o600 })
    await fs.rename(temporary, receipt)
  }
}
