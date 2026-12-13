import { PNPM_INSTALL_PATH, PNPM_MANIFEST_PATH, PNPM_VERSION, PNPM_VERSIONS_PATH } from '@/constants'

import { runtimeBinary } from '../runtime/binaries.js'
import { setupRuntimeBinary } from './setup-runtime-binary'

/**
 * Install the pinned pnpm build for source installations.
 */
export default async function setupPNPM() {
  await setupRuntimeBinary({
    name: 'pnpm',
    version: PNPM_VERSION,
    basePath: PNPM_INSTALL_PATH,
    manifestPath: PNPM_MANIFEST_PATH,
    versionsPath: PNPM_VERSIONS_PATH,
    ...runtimeBinary('pnpm', PNPM_VERSION)
  })
}
