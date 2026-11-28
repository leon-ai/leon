import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

const INTEGRATION_BRANCH = 'develop'
const RELEASE_BRANCH_PREFIX = 'release/'
const SHORT_COMMIT_LENGTH = 8
const semver = createRequire(import.meta.url)('semver') as {
  valid: (value: string) => string | null
}

/**
 * Labels working-branch builds without changing the installed product version.
 * A release branch can identify its target before release metadata is prepared.
 */
export function readBuildVersionLabel(root: string, version: string): string {
  if (!existsSync(path.join(root, '.git'))) {
    return version
  }

  const options: ExecFileSyncOptionsWithStringEncoding = {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true
  }

  try {
    const branch = execFileSync('git', ['branch', '--show-current'], options).trim()
    if (!branch || branch === INTEGRATION_BRANCH) {
      return version
    }

    const commit = execFileSync(
      'git', ['rev-parse', `--short=${SHORT_COMMIT_LENGTH}`, 'HEAD'], options
    ).trim()
    const target = branch.startsWith(RELEASE_BRANCH_PREFIX)
      ? branch.slice(RELEASE_BRANCH_PREFIX.length)
      : ''
    const displayVersion = semver.valid(target) === target ? target : version

    return `${displayVersion}+dev.${commit}`
  } catch {
    return version
  }
}
