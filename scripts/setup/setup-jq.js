import { JQ_INSTALL_PATH, JQ_MANIFEST_PATH, JQ_VERSION, JQ_VERSIONS_PATH } from '@/constants'

import { runtimeBinary } from '../runtime/binaries.js'
import { setupRuntimeBinary } from './setup-runtime-binary'

/**
 * Install the pinned jq build for source installations.
 */
export default async function setupJQ() {
  await setupRuntimeBinary({
    name: 'jq',
    version: JQ_VERSION,
    basePath: JQ_INSTALL_PATH,
    manifestPath: JQ_MANIFEST_PATH,
    versionsPath: JQ_VERSIONS_PATH,
    ...runtimeBinary('jq', JQ_VERSION)
  })
}
