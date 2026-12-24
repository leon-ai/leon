// Desktop validates subprocess progress before forwarding a reason. Keep this list dependency-free.
export const ONBOARDING_FAILURES = [
  'connection', 'timeout', 'disk_space', 'permission', 'archive_verification',
  'dependency_resolution', 'registry', 'download', 'runtime_provisioning', 'package_install',
  'archive_extraction', 'installation_locked', 'server_startup',
  'authorization', 'rate_limit', 'insufficient_credits', 'port_in_use', 'model_unavailable',
  'unexpected_reply', 'unknown'
] as const

export type OnboardingFailure = typeof ONBOARDING_FAILURES[number]

/**
 * Only fixed categories can cross the setup process boundary.
 */
export function isOnboardingFailure(value: unknown): value is OnboardingFailure {
  return ONBOARDING_FAILURES.some((reason) => reason === value)
}
