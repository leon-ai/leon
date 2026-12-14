import { setupProfile } from '@@/scripts/setup/setup-profile'

// The compiled entry point uses the ordinary profile flow with a prebuilt bridge.
setupProfile({ prebuiltBridge: true }).catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
