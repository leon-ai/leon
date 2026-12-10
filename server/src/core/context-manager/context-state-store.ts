import fs from 'node:fs'
import path from 'node:path'

import { getProfilePaths } from '@/core/profile-runtime/profile-paths'
import { FileHelper } from '@/helpers/file-helper'

/**
 * Context sampling starts with the first known sample. An epoch placeholder
 * gives no evidence of an earlier observation or elapsed sample time.
 */
export function normalizeSampleTime(value: string, fallback: string): string {
  const timestamp = Date.parse(value)

  return Number.isFinite(timestamp) && timestamp > 0 ? value : fallback
}

export class ContextStateStore<T> {
  private readonly stateFilePath: string

  public constructor(
    stateFilename: string,
    private readonly fallback: T,
    private readonly directoryPath = getProfilePaths().context
  ) {
    this.stateFilePath = path.join(this.directoryPath, stateFilename)
  }

  public load(): T {
    if (!fs.existsSync(this.stateFilePath)) {
      return this.clone(this.fallback)
    }

    try {
      const raw = fs.readFileSync(this.stateFilePath, 'utf8')
      return JSON.parse(raw) as T
    } catch {
      return this.clone(this.fallback)
    }
  }

  /**
   * Reports whether the complete snapshot was published for subsequent turns.
   */
  public save(state: T): boolean {
    try {
      FileHelper.writeAtomicJSONSync(this.stateFilePath, state)
      return true
    } catch {
      return false
    }
  }

  private clone(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T
  }
}
