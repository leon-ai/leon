import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

/**
 * Publishes complete profile state atomically, optionally without replacing a
 * file created concurrently. Partial writes never become visible to readers.
 */
export async function writeAtomicJSON(
  filename: string,
  value: unknown,
  options: { exclusive?: boolean } = {}
): Promise<void> {
  const temporary = `${filename}.${randomUUID()}.tmp`
  await fs.mkdir(path.dirname(filename), { recursive: true, mode: 0o700 })
  try {
    await fs.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
    if (options.exclusive) {
      await fs.link(temporary, filename)
    } else {
      await fs.rename(temporary, filename)
    }
  } finally {
    await fs.unlink(temporary).catch(() => undefined)
  }
}
