import fs from 'node:fs/promises'
import path from 'node:path'

const DEFAULT_TIMEOUT_MS = 600_000

/**
 * A custom timeout indicates a configured profile. Setup seeds the default
 * even for owners who never requested presentations.
 */
export default async function migrate(profilePaths) {
  const directory = path.join(profilePaths.tools, 'document', 'slidev')
  const receipt = path.join(directory, '.installation.json')
  const settings = await fs.readFile(path.join(directory, 'settings.json'), 'utf8')
    .then(JSON.parse).catch((error) => {
      if (error.code === 'ENOENT' || error instanceof SyntaxError) {
        return null
      }

      throw error
    })

  if (!Number.isFinite(settings?.timeout_ms) || settings.timeout_ms === DEFAULT_TIMEOUT_MS ||
    await fs.access(receipt).then(() => true, () => false)) {
    return
  }

  const temporary = `${receipt}.tmp`
  await fs.writeFile(temporary, '{"installed":true}\n', { mode: 0o600 })
  await fs.rename(temporary, receipt)
}
