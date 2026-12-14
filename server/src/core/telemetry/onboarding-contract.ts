import { Type, type Static } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'

import { ONBOARDING_FAILURES } from './onboarding-reasons'
import { identifier, reportedAt, serverOS, version } from './report-fields'

const INSTALL_STEPS = [
  'setup', 'download', 'verifying', 'extracting', 'provisioning', 'prepare', 'vibes', 'tools', 'start'
] as const
const ONBOARDING_STEPS = [...INSTALL_STEPS, 'model', 'personalization'] as const
const CONNECTION_METHODS = ['key', 'fellow', 'subscription', 'local'] as const
const ONBOARDING_OUTCOMES = ['started', 'failed', 'cancelled', 'completed'] as const

export type InstallStep = typeof INSTALL_STEPS[number]

const onboardingReportSchema = Type.Object({
  kind: Type.Literal('onboarding'), id: identifier, installation: identifier, version, os: serverOS,
  at: reportedAt,
  step: Type.Union(ONBOARDING_STEPS.map((item) => Type.Literal(item))),
  outcome: Type.Union(ONBOARDING_OUTCOMES.map((item) => Type.Literal(item))),
  reason: Type.Optional(Type.Union(ONBOARDING_FAILURES.map((item) => Type.Literal(item)))),
  method: Type.Optional(Type.Union(CONNECTION_METHODS.map((item) => Type.Literal(item))))
}, { additionalProperties: false })

export type OnboardingReport = Static<typeof onboardingReportSchema>

/**
 * Exclude provider responses, account details and free-form answers.
 */
export function isOnboardingReport(value: unknown): value is OnboardingReport {
  if (!Value.Check(onboardingReportSchema, value)) {
    return false
  }
  // Older installers reported only the failed step.
  if (value.reason !== undefined && value.outcome !== 'failed') {
    return false
  }
  if (value.step === 'model') {
    return value.method !== undefined
  }
  if (value.method !== undefined) {
    return false
  }
  if (value.step === 'personalization') {
    return value.outcome === 'started' || value.outcome === 'completed'
  }
  return value.outcome !== 'completed' || value.step === 'start'
}

export type OnboardingMetric = Pick<OnboardingReport, 'step' | 'method' | 'outcome' | 'reason'>
