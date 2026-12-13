import { NODE_INSTALL_PATH, NODE_MANIFEST_PATH, NODE_VERSION, NODE_VERSIONS_PATH } from '@/constants'

import { runtimeBinary } from '../runtime/binaries.js'
import { setupRuntimeBinary } from './setup-runtime-binary'

/**
 * Install the pinned Node.js build for source installations.
 */
export default async function setupNode() {
  await setupRuntimeBinary({
    name: 'Node.js',
    version: NODE_VERSION,
    basePath: NODE_INSTALL_PATH,
    manifestPath: NODE_MANIFEST_PATH,
    versionsPath: NODE_VERSIONS_PATH,
    ...runtimeBinary('node', NODE_VERSION)
  })
}
