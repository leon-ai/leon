export const APPIMAGE_ARTIFACT_TEMPLATE = 'leon-desktop-${arch}.AppImage'

const APPIMAGE_ARCHITECTURES = {
  'linux-x64': 'x86_64',
  'linux-arm64': 'arm64'
}

/**
 * Resolve the versionless filename used by electron-builder for Linux updates.
 */
export function appImageArtifactName(platform) {
  const arch = APPIMAGE_ARCHITECTURES[platform]

  return arch ? APPIMAGE_ARTIFACT_TEMPLATE.replace('${arch}', arch) : undefined
}
