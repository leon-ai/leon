import { ensureInstallationIdentity } from '@/core/installation-identity'

import { createSetupStatus } from './setup-status'

export default async () => {
  const status = createSetupStatus('Checking instance ID...').start()

  try {
    await ensureInstallationIdentity()
    status.succeed('Instance ID: ready')
  } catch (error) {
    status.warn(`Failed to create the instance ID: ${error}`)
  }
}
