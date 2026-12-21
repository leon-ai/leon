import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { CHINA_BINARY_BASE, getDownloadRegion, isDownloadMirrorAvailable } from '../../../bridges/runtime/nodejs/download-region.js'

const OUTPUT = new URL('../packaging/icons/', import.meta.url)
// Matches the checksum-pinned toolset in the installed electron-builder.
const ICON_TOOL_RELEASE = 'icons@1.2.3'
const MIRROR_VARIABLES = ['NPM_CONFIG_ELECTRON_BUILDER_BINARIES_MIRROR',
  'npm_config_electron_builder_binaries_mirror', 'npm_package_config_electron_builder_binaries_mirror',
  'ELECTRON_BUILDER_BINARIES_MIRROR']
const require = createRequire(import.meta.url)
const builderRequire = createRequire(require.resolve('electron-builder'))
const { runIconsTool } = builderRequire('app-builder-lib/out/toolsets/icons.js')

// The PNG and macOS icons are authored exports. Only Windows needs conversion.
const convert = () => runIconsTool({
  inputFile: fileURLToPath(new URL('shell.png', OUTPUT)),
  outputFormat: 'ico',
  outDir: fileURLToPath(OUTPUT)
})

const mirror = `${CHINA_BINARY_BASE}/electron-builder-binaries/`
const regionalMirror = !MIRROR_VARIABLES.some((key) => process.env[key]) &&
  await getDownloadRegion() === 'cn' &&
  await isDownloadMirrorAvailable(`${mirror}${ICON_TOOL_RELEASE}/icons-bundle.tar.gz`)
if (regionalMirror) {
  process.env.ELECTRON_BUILDER_BINARIES_MIRROR = mirror
}
try {
  await convert()
} catch (error) {
  if (!regionalMirror) {
    throw error
  }
  // Keep the converter's embedded checksums and retry the original once.
  delete process.env.ELECTRON_BUILDER_BINARIES_MIRROR
  await convert()
} finally {
  if (regionalMirror) {
    delete process.env.ELECTRON_BUILDER_BINARIES_MIRROR
  }
}
console.log(`Desktop icons ready: ${path.relative(process.cwd(), fileURLToPath(OUTPUT))}`)
