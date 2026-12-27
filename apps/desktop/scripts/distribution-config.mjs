import path from 'node:path'

import { releaseDownloadURL, UPDATE_FEED_TAG } from '../../../bridges/runtime/contracts/distribution.js'
import { DESKTOP_SCHEME } from '../../../bridges/runtime/contracts/desktop-sign-in.js'
import { appImageDesktopId } from '../src/linux-launcher.mjs'
import { APPIMAGE_ARTIFACT_TEMPLATE } from './appimage-artifact.mjs'

/**
 * Uses native installers for signed releases and a minimal directory build for
 * local experiments. Credentials are supplied by CI, never embedded in assets.
 */
export function distributionConfig({ root, staging, output, manifest, contract, diagnostics, release }) {
  const appId = diagnostics ? `${manifest.appId}.diagnostics` : manifest.appId
  const icon = path.join(root, 'packaging/icons/shell.png')

  return {
    appId, productName: manifest.productName, executableName: manifest.name,
    icon,
    directories: { app: staging, output, buildResources: path.join(root, 'packaging') },
    electronVersion: manifest.devDependencies.electron,
    artifactName: 'leon-desktop-${version}-${os}-${arch}.${ext}',
    asar: true, compression: 'normal', npmRebuild: false, nodeGypRebuild: false,
    allowMissingDependencies: false,
    // Windows packaging hands its executables to SignPath after each build.
    forceCodeSigning: release && process.platform === 'darwin',
    electronFuses: { runAsNode: false, enableNodeOptionsEnvironmentVariable: false,
      // Local macOS sessions are memory-only; ad-hoc rebuilds cannot retain a
      // stable Keychain identity. Signed releases keep OS cookie encryption.
      enableCookieEncryption: release || process.platform !== 'darwin',
      enableNodeCliInspectArguments: diagnostics, enableEmbeddedAsarIntegrityValidation: true, onlyLoadAppFromAsar: true },
    files: ['test/bootstrap-fixture.mjs', 'src/**', 'runtime/**', 'icons/**', 'web/**', 'package.json', 'LICENSE.md', '!node_modules/**', '!**/*.map', '!**/.DS_Store'],
    publish: release ? { provider: 'generic', channel: 'latest', url: releaseDownloadURL(contract.repository, UPDATE_FEED_TAG) } : null,
    mac: { target: release ? ['dmg', 'zip'] : ['dir'], category: 'public.app-category.productivity',
      // macOS also derives the .app filename from the executable name.
      executableName: manifest.productName,
      icon: path.join(root, 'packaging/Leon.icon'),
      hardenedRuntime: release, gatekeeperAssess: false,
      entitlements: path.join(root, 'packaging/entitlements.mac.plist'),
      entitlementsInherit: path.join(root, 'packaging/entitlements.mac.plist'),
      notarize: release,
      identity: release ? undefined : '-',
      extendInfo: { NSMicrophoneUsageDescription: 'Let me use your microphone when you enable voice input.',
        NSCameraUsageDescription: 'Let me use your camera when you choose to share it.' } },
    // Only the ZIP is used for updates. Stapling the DMG after packaging would
    // invalidate any blockmap or update checksum generated for it.
    dmg: { sign: release, writeUpdateInfo: false },
    artifactBuildCompleted: async ({ file, packager }) => {
      if (release && file.endsWith('.dmg')) {
        // Electron Builder notarizes the app automatically, but only signs the DMG.
        await packager.helper.notarizeIfProvided(file)
      }
    },
    win: { target: release ? ['nsis'] : ['dir'], icon: path.join(root, 'packaging/icons/icon.ico'),
      verifyUpdateCodeSignature: true,
      signtoolOptions: { signingHashAlgorithms: ['sha256'],
        publisherName: release ? process.env.SIGNPATH_PUBLISHER : undefined } },
    nsis: { oneClick: true, perMachine: false, differentialPackage: true, deleteAppDataOnUninstall: false },
    deb: { maintainer: `${contract.author.name} <${contract.author.email}>` },
    appImage: {
      // AppImage updates preserve a versionless filename and any shortcuts to it.
      artifactName: APPIMAGE_ARTIFACT_TEMPLATE,
      // Let AppRun detect namespace support for both direct and menu launches.
      executableArgs: [],
      desktop: { entry: { StartupWMClass: appImageDesktopId(appId) } }
    },
    linux: {
      protocols: diagnostics ? [] : [{ name: manifest.productName, schemes: [DESKTOP_SCHEME] }],
      target: release ? ['AppImage', 'deb'] : ['dir'],
      category: 'Utility',
      // Keep the icon at a size listed in hicolor so package launchers can find it.
      // Linux docks add space around the icon, so give the frame most of the canvas.
      icon,
      syncDesktopName: true
    }
  }
}
