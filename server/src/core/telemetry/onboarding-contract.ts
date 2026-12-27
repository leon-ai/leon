import { Type, type Static } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'

import { INTRODUCTION_QUESTIONS, type IntroductionStep } from '../../../../bridges/runtime/contracts/onboarding'
import { ONBOARDING_FAILURES } from './onboarding-reasons'
import { identifier, reportedAt, serverOS, TELEMETRY_DAY_MS, version } from './report-fields'

const INSTALL_STEPS = [
  'setup', 'download', 'verifying', 'extracting', 'provisioning', 'prepare', 'vibes', 'tools', 'start'
] as const
export const ACTIVATION_STEPS = ['reached_home', 'first_query', 'first_answer'] as const
export type ActivationStep = typeof ACTIVATION_STEPS[number]
const ONBOARDING_STEPS = [...INSTALL_STEPS, 'model', 'meet', 'personalization', 'question', ...ACTIVATION_STEPS] as const
const QUESTIONS = Object.keys(INTRODUCTION_QUESTIONS) as IntroductionStep[]
const CONNECTION_METHODS = ['key', 'fellow', 'subscription', 'local'] as const
const QUESTION_OUTCOMES = ['presented', 'answered', 'skipped', 'clarification', 'failed'] as const
const ONBOARDING_OUTCOMES = ['started', 'cancelled', 'completed', ...QUESTION_OUTCOMES] as const

export type InstallStep = typeof INSTALL_STEPS[number]

const onboardingReportSchema = Type.Object({
  kind: Type.Literal('onboarding'), id: identifier, installation: identifier, version, os: serverOS,
  at: reportedAt,
  step: Type.Union(ONBOARDING_STEPS.map((item) => Type.Literal(item))),
  outcome: Type.Union(ONBOARDING_OUTCOMES.map((item) => Type.Literal(item))),
  processingMs: Type.Optional(Type.Integer({ minimum: 0, maximum: TELEMETRY_DAY_MS })),
  reason: Type.Optional(Type.Union(ONBOARDING_FAILURES.map((item) => Type.Literal(item)))),
  question: Type.Optional(Type.Union(QUESTIONS.map((item) => Type.Literal(item)))),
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
  if (value.processingMs !== undefined &&
    !((value.step === 'question' && value.outcome !== 'presented') ||
      (value.step === 'model' && value.outcome !== 'started') ||
      (value.step === 'personalization' && value.outcome === 'started'))) {
    return false
  }

  // Older installers reported only the failed step.
  if (value.reason !== undefined && value.outcome !== 'failed') {
    return false
  }
  if ((value.step === 'model') !== (value.method !== undefined)) {
    return false
  }
  if (value.step === 'question') {
    return value.question !== undefined && QUESTION_OUTCOMES.some((outcome) => outcome === value.outcome)
  }
  if (value.question !== undefined) {
    return false
  }
  if (value.step === 'meet') {
    return value.outcome === 'presented' || value.outcome === 'started' || value.outcome === 'failed'
  }
  if (ACTIVATION_STEPS.some((step) => step === value.step)) {
    return value.outcome === 'completed'
  }
  if (value.outcome !== 'started' && value.outcome !== 'completed' &&
      value.outcome !== 'failed' && value.outcome !== 'cancelled') {
    return false
  }
  if (value.step === 'personalization') {
    return value.outcome === 'started' || value.outcome === 'completed'
  }
  return value.outcome !== 'completed' || value.step === 'start' || value.step === 'model'
}

export type OnboardingMetric = Pick<OnboardingReport, 'step' | 'method' | 'outcome' | 'reason' | 'question' | 'processingMs'>
