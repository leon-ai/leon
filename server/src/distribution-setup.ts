import { SHARE_METRICS_FLAG } from '@@/bridges/runtime/contracts/desktop-setup'
import { classifySetupFailure } from './core/onboarding/failure'
import { reportSetupProgress } from '@@/scripts/setup/setup-progress'
import { setupProfile } from '@@/scripts/setup/setup-profile'

setupProfile({ prebuiltBridge: true, shareMetrics: process.argv.includes(SHARE_METRICS_FLAG) }).catch((error: unknown) => {
  reportSetupProgress({ phase: 'failed', reason: classifySetupFailure(error) })
  console.error(error)
  process.exitCode = 1
})
