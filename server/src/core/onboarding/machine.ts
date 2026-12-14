import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'

import { ContextProbeHelper } from '../context-manager/context-probe-helper'

const require = createRequire(import.meta.url)
const NAME_SEPARATOR = /[^\p{L}\p{M}]+/u

/**
 * Compare local account and machine labels with packaged first names.
 * Ignore DNS suffixes and never pass the raw identifiers to the conversation.
 */
export function suggestOwnerName(): string | undefined {
  try {
    const username = new ContextProbeHelper().getSafeUsername()
    const folder = path.basename(os.homedir())
    const [host = ''] = os.hostname().split('.')
    const candidates = new Set([username, folder, host].flatMap((value) =>
      value.normalize().toLowerCase().split(NAME_SEPARATOR)
    ))

    // Load only for the first question. The package's combined lists omit some entries.
    const lists = require('human-names') as Record<string, unknown>
    let match: string | undefined
    for (const list of Object.values(lists)) {
      if (!Array.isArray(list)) {
        continue
      }
      for (const name of list as string[]) {
        if (candidates.has(name.normalize().toLowerCase())) {
          if (match && match !== name) {
            return undefined
          }
          match = name
        }
      }
    }
    return match
  } catch {
    // A restricted account can still answer the open question.
    return undefined
  }
}
