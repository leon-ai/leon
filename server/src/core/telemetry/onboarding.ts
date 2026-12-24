import { createHmac, randomUUID } from 'node:crypto'

import { classifySetupFailure } from '../onboarding/failure'
import { isOnboardingFailure, type OnboardingFailure } from './onboarding-reasons'
import { ensureInstallationIdentity } from '../installation-identity'
import { EVENT_ENDPOINT, getReportingInstallation, sendReport, SERVER_OS } from './reporting'
import type { InstallStep, OnboardingMetric, OnboardingReport } from './onboarding-contract'

type ReportingInstallation = NonNullable<Awaited<ReturnType<typeof getReportingInstallation>>>

/**
 * Select only fixed categories. Durations and repeat attempts follow from milestone times.
 */
export function buildOnboardingReport(
  identity: ReportingInstallation, version: string, at: number, metric: OnboardingMetric
): OnboardingReport {
  return {
    kind: 'onboarding',
    id: createHmac('sha256', identity.key).update('telemetry:onboarding:').update(randomUUID()).digest('hex'),
    installation: identity.installation, version, at, os: SERVER_OS,
    step: metric.step, outcome: metric.outcome,
    ...(metric.outcome === 'failed' ? { reason: isOnboardingFailure(metric.reason) ? metric.reason : 'unknown' } : {}),
    ...(metric.question ? { question: metric.question } : {}),
    ...(metric.method ? { method: metric.method } : {})
  }
}

/**
 * Desktop runs before the server queue exists. Never delay installation for reporting.
 */
export function startSetupReporting(version: string): {
  advance: (step: InstallStep) => void
  preparationFailed: (reason: unknown) => void
  finish: (outcome: 'completed' | 'failed' | 'cancelled', error?: unknown) => void
} {
  const identity = ensureInstallationIdentity().then(getReportingInstallation).catch(() => undefined)
  let current: InstallStep = 'setup'
  let preparationFailure: OnboardingFailure | undefined

  function report(outcome: OnboardingMetric['outcome'], reason?: OnboardingFailure): void {
    const at = Date.now()
    const step = current
    void identity.then(async (installation) => {
      if (installation) {
        const event = buildOnboardingReport(installation, version, at, { step, outcome, ...(reason ? { reason } : {}) })
        await sendReport(EVENT_ENDPOINT, event)
      }
    }).catch(() => undefined)
  }

  report('started')
  return {
    advance(step: InstallStep): void {
      if (step !== current) {
        current = step
        report('started')
      }
    },
    preparationFailed(reason: unknown): void {
      if ((current === 'prepare' || current === 'tools' || current === 'vibes') && isOnboardingFailure(reason)) {
        preparationFailure = reason
      }
    },
    finish(outcome, error): void {
      if (outcome !== 'failed') {
        report(outcome)
        return
      }
      // Only size and checksum assertions run in the archive verification phase.
      const verification = current === 'verifying' && (error as NodeJS.ErrnoException | null)?.code === 'ERR_ASSERTION'
      report(outcome, verification ? 'archive_verification' : preparationFailure ?? classifySetupFailure(error))
    }
  }
}
