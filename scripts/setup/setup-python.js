import { PYTHON_INSTALL_PATH, PYTHON_MANIFEST_PATH, PYTHON_VERSION, PYTHON_VERSIONS_PATH } from '@/constants'

import { runtimeBinary } from '../runtime/binaries.js'
import { setupRuntimeBinary } from './setup-runtime-binary'

/**
 * Install the pinned Python build for source installations.
 */
export default async function setupPython() {
  await setupRuntimeBinary({
    name: 'Python',
    version: PYTHON_VERSION,
    basePath: PYTHON_INSTALL_PATH,
    manifestPath: PYTHON_MANIFEST_PATH,
    versionsPath: PYTHON_VERSIONS_PATH,
    ...runtimeBinary('python', PYTHON_VERSION)
  })
}
