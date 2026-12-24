import fs from 'node:fs'
import path from 'node:path'

import { RUNTIME_MANIFEST } from '../../bridges/runtime/contracts/distribution.js'
import { CODEBASE_PATH } from '@/constants'

/**
 * Use the same source boundaries when generating and consuming release locks.
 */
export function isReleaseSource(relativePath) {
  const [root, kind] = path.normalize(relativePath).split(path.sep)

  return root === 'tools' || (root === 'skills' && kind === 'native')
}

/**
 * Only sources shipped in a release require its platform-specific locks.
 * Profile extensions and development checkouts keep their own install policy.
 */
export function releaseSourceLock(directory, filename) {
  if (isReleaseSource(path.relative(CODEBASE_PATH, directory)) && fs.existsSync(path.join(CODEBASE_PATH, RUNTIME_MANIFEST))) {
    const lock = path.join(directory, filename)
    try {
      fs.accessSync(lock, fs.constants.R_OK)
    } catch (error) {
      throw Object.assign(error, { setupReason: 'dependency_resolution' })
    }
    return lock
  }
  return undefined
}
