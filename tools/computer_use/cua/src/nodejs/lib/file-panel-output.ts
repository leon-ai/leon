import type { Stats } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { join } from 'node:path'

import { isFilePanelPath } from './action-contract'
import { hasText } from './utils'

interface PanelOutput {
  path: string
  change: 'created' | 'updated'
  bytes: number
}

type OutputCheck = () => Promise<PanelOutput | undefined>

/** Resolve only the name read back from the prepared panel on this device. */
export function panelOutputPath(directory: unknown, filename: unknown): string | undefined {
  if (!isFilePanelPath(directory) || !hasText(filename) || filename === '.' || filename === '..' ||
      filename.includes('/') || filename.includes(':') || directory.split('/').includes('..')) {
    return
  }

  const folder = directory.startsWith('~/') ? join(userInfo().homedir, directory.slice(2)) : directory
  return join(folder, filename)
}

/**
 * Compare metadata across a single confirmation. A dismissed sheet, an
 * existing file or a link alone cannot establish that the output changed.
 */
export async function watchPanelOutput(path: string): Promise<OutputCheck | undefined> {
  const read = async (): Promise<Stats | null | undefined> => {
    try {
      const file = await lstat(path)
      return file.isFile() ? file : undefined
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : undefined
    }
  }
  const before = await read()
  if (before === undefined) {
    return
  }

  return async (): Promise<PanelOutput | undefined> => {
    const after = await read()
    if (!after || !after.size || (before && before.ino === after.ino &&
        before.size === after.size && before.mtimeMs === after.mtimeMs)) {
      return
    }
    return { path, change: before ? 'updated' : 'created', bytes: after.size }
  }
}
