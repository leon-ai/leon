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

/**
 * An exception names one reviewed pre-alpha tag. Never infer permission from
 * missing signing credentials or a failed signing request.
 */
export function allowsUnsignedWindows(version, approvedTag) {
  const stage = semver.prerelease(version)
  return approvedTag === `v${version}` && isMainVersion(version) && isGitHubPrerelease(version) &&
    stage?.length === 3 && stage[0] === 'alpha' && stage[1] === 0
}

/**
 * Only signed main releases may require a restart. Each component evaluates
 * its own installed version, independently of Desktop protocol compatibility.
 * @param {{server?: {minimumSupportedVersion?: string}, desktop?: {minimumSupportedVersion?: string}, requiredUpdateReason?: string}} release
 * @param {string} version
 * @param {'server' | 'desktop'} [component]
 * @param {string} [installed]
 */
export function requiredUpdateReason(release, version, component, installed) {
  const floors = [release.server?.minimumSupportedVersion, release.desktop?.minimumSupportedVersion]
    .filter((value) => value !== undefined)
  const reason = release.requiredUpdateReason
  if (floors.some((value) => !value || semver.valid(value) !== value || !isMainVersion(value) || semver.gt(value, version))) {
    throw new Error('minimumSupportedVersion must be a main version at or below the release version.')
  }
  if (floors.length ? typeof reason !== 'string' || !reason.trim() || reason.length > 500 : reason !== undefined) {
    throw new Error('Specify requiredUpdateReason only with a minimumSupportedVersion.')
  }
  const floor = component && release[component]?.minimumSupportedVersion

  return floor && installed && semver.lt(installed, floor) ? reason : undefined
}
