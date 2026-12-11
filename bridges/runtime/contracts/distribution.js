// Shared by plain-Node release tools, the server and desktop bootstrap bundles.
export const RUNTIME_MANIFEST = 'leon-runtime.json'
export const RUNTIME_RELEASE_ASSET = 'leon-runtime-assets.json'
export const RUNTIME_SCHEMA_VERSION = 1
export const RUNTIME_DIRECTORY = 'runtime'
// Increment only when the server's native-client contract becomes incompatible.
export const DESKTOP_CORE_PROTOCOL_VERSION = 1
export const REQUIRED_RUNTIME_PLATFORMS = ['darwin-arm64', 'linux-x64', 'linux-arm64', 'win32-x64']

/**
 * Returns the release archive name shared by packaging, Desktop and server OTA.
 * @param {string} version
 * @param {string} platform
 */
export function runtimeArchiveName(version, platform) {
  return `leon-server-${version}-${platform}.tar.gz`
}
