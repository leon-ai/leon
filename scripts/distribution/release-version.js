import semver from 'semver'

const FIRST_PUBLIC_RELEASE = '2.0.0-alpha.1'
const RELEASE_STAGES = ['alpha', 'beta', 'rc']

/**
 * Only numbered Leon milestones and final releases belong on the main feed.
 * GitHub's prerelease flag also covers technical releases and development builds.
 * @param {string} value Version or Git tag.
 */
export function isMainVersion(value) {
  const parsed = semver.parse(value)
  if (!parsed || parsed.build.length) {
    return false
  }
  const [stage, ...numbers] = parsed.prerelease

  return !parsed.prerelease.length ||
    RELEASE_STAGES.includes(stage) && numbers.length > 0 && numbers.every(Number.isInteger)
}

/**
 * Keep the pre-alpha series off GitHub Latest while retaining its OTA path.
 * @param {string} version
 */
export function isGitHubPrerelease(version) {
  return !isMainVersion(version) || semver.lt(version, FIRST_PUBLIC_RELEASE)
}
