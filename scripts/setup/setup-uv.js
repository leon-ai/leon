import { UV_INSTALL_PATH, UV_MANIFEST_PATH, UV_VERSION, UV_VERSIONS_PATH } from '@/constants'

import { runtimeBinary } from '../runtime/binaries.js'
import { setupRuntimeBinary } from './setup-runtime-binary'

/**
 * Install the pinned uv build for source installations.
 */
export default async function setupUV() {
  await setupRuntimeBinary({
    name: 'uv',
    version: UV_VERSION,
    basePath: UV_INSTALL_PATH,
    manifestPath: UV_MANIFEST_PATH,
    versionsPath: UV_VERSIONS_PATH,
    ...runtimeBinary('uv', UV_VERSION)
  })
}
