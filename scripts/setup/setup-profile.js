import path from 'node:path'

import { CODEBASE_PATH } from '@/constants'
import { ensureConnectionEncryptionKey } from '@/core/connections/connection-store'
import { prepareOnboarding } from '@/core/onboarding/state'

import ensureLeonHomeStructure from './setup-home'
import setupDotenv from './setup-dotenv'
import setupConfig from './setup-config'
import { reportSetupProgress } from './setup-progress'
import setupVibes from './setup-vibes'
import setupPythonBridgeEnv from './setup-python-bridge-env'
import setupMigrations from './setup-migrations'
import setupToolsDependencies from './setup-tools-dependencies'
import setupToolsSettings from './setup-tools-settings'
import setupSkills from './setup-skills/setup-skills'
import trainSkillRouterDuty from '../train/train-skill-router-duty.js'
import generateProfileToken from '../generate/generate-profile-token'
import createInstanceID from './create-instance-id'
import { SetupUI } from './setup-ui'

/**
 * Prepares one profile using the same ordered steps for source and prebuilt
 * installations. Releases bundle the bridges and install tool and skill
 * dependencies with the same managed runtimes as source setup.
 *
 * @param {object} [options]
 * @param {boolean} [options.prebuiltBridge]
 * @param {boolean} [options.shareMetrics]
 * @param {(name: string) => void} [options.onStep]
 * @param {() => Promise<void>} [options.prepareRuntime]
 */
export async function setupProfile({
  prebuiltBridge = false,
  shareMetrics = false,
  onStep = () => undefined,
  prepareRuntime = async () => undefined
} = {}) {
  // Send only owner-facing steps. Spinner text and installer output can include local paths.
  const run = async (id, label, action) => {
    onStep(id)
    const update = (text) => reportSetupProgress({ phase: 'task', id, label: text })
    update(label)
    await action(update)
    reportSetupProgress({ phase: 'task', id, label, complete: true })
  }

  await run('ensureLeonHomeStructure', 'Create profile folders', () => ensureLeonHomeStructure())
  await run('setupDotenv', 'Prepare the environment', () => setupDotenv())
  if (prebuiltBridge) {
    await prepareOnboarding()
  }
  await run('setupConfig', 'Configure my settings', () => setupConfig({ onboarding: prebuiltBridge, shareMetrics }))
  reportSetupProgress({ phase: 'configuration', id: 'vibes' })
  await run('setupVibes', 'Prepare seasonal artwork', () => setupVibes())
  reportSetupProgress({ phase: 'configuration', id: 'tools' })
  try {
    await prepareRuntime()
    await run('setupPythonBridgeEnv', 'Set up the Python bridge', () => setupPythonBridgeEnv({
      prebuiltPackagesPath: prebuiltBridge
        ? path.join(CODEBASE_PATH, 'runtime/python-bridge/site-packages')
        : undefined
    }))
  } catch (error) {
    error.setupReason ??= 'runtime_provisioning'
    throw error
  }
  await run('generateProfileToken', 'Create a profile token', () => generateProfileToken())
  await run('generateConnectionEncryptionKey', 'Secure saved connections', async () => {
    await ensureConnectionEncryptionKey()
    SetupUI.success('Connection encryption key: ready')
  })
  await run('createInstanceID', 'Create an installation ID', () => createInstanceID())
  await run('setupMigrations', 'Apply profile migrations', () => setupMigrations())
  await run('setupToolsDependencies', 'Install tool dependencies', (update) => {
    return setupToolsDependencies(update, {
      measure: prebuiltBridge && shareMetrics,
      prebuilt: prebuiltBridge
    })
  })
  await run('setupToolsSettings', 'Prepare tool settings', () => setupToolsSettings())
  await run('setupSkills', 'Set up skills', setupSkills)
  if (prebuiltBridge) {
    // Source builds train separately. A packaged profile needs its own list after skills are installed.
    await run('train', 'Index installed skills', () => trainSkillRouterDuty())
  }
}
