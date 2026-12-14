// Shared by plain-Node release tools, the server and desktop bootstrap bundles.
export const RUNTIME_MANIFEST = 'leon-runtime.json'
export const RUNTIME_RELEASE_ASSET = 'leon-runtime-assets.json'
export const RUNTIME_SCHEMA_VERSION = 1
export const RUNTIME_DIRECTORY = 'runtime'
// Increment only when the server's native-client contract becomes incompatible.
export const DESKTOP_CORE_PROTOCOL_VERSION = 1
export const REQUIRED_RUNTIME_PLATFORMS = ['darwin-arm64', 'linux-x64', 'linux-arm64', 'win32-x64']

// Desktop metadata and the signed server manifest share one GitHub release.
export const UPDATE_FEED_TAG = 'updates-main'

/**
 * Resolves assets from the selected repository, never a URL supplied by a feed.
 */
export function releaseDownloadURL(repository, tag) {
  return `${repository}/releases/download/${encodeURIComponent(tag)}/`
}

/**
 * Returns the release archive name shared by packaging, Desktop and server OTA.
 * @param {string} version
 * @param {string} platform
 */
export function runtimeArchiveName(version, platform) {
  return `leon-server-${version}-${platform}.tar.gz`
}
