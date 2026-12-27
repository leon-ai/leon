import { createHmac, randomUUID } from 'node:crypto'

import { isOnboardingFailure, type OnboardingFailure } from './onboarding-reasons'
import { ensureInstallationIdentity } from '../installation-identity'
import { createPreparationReporter, type PreparationReporter } from './preparation'
import { EVENT_ENDPOINT, getReportingInstallation, sendReport, SERVER_OS } from './reporting'
import type { InstallStep, OnboardingMetric, OnboardingReport } from './onboarding-contract'

type ReportingInstallation = NonNullable<Awaited<ReturnType<typeof getReportingInstallation>>>

/**
 * Keep server processing time distinct from elapsed time between owner actions.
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
    ...(metric.processingMs !== undefined ? { processingMs: metric.processingMs } : {}),
    ...(metric.question ? { question: metric.question } : {}),
    ...(metric.method ? { method: metric.method } : {})
  }
}

/**
 * Desktop runs before the server queue exists. Never delay installation for reporting.
 */
export function startSetupReporting(version: string): {
  (step: InstallStep, outcome: OnboardingMetric['outcome'], reason?: OnboardingFailure): void
  preparation: PreparationReporter
} {
  const identity = ensureInstallationIdentity().then(getReportingInstallation).catch(() => undefined)
  const preparation = createPreparationReporter(version)

  function report(step: InstallStep, outcome: OnboardingMetric['outcome'], reason?: OnboardingFailure): void {
    if (outcome !== 'started') {
      preparation.finish(outcome)
    }
    const at = Date.now()
    void identity.then(async (installation) => {
      if (installation) {
        const event = buildOnboardingReport(installation, version, at, { step, outcome, ...(reason ? { reason } : {}) })
        await sendReport(EVENT_ENDPOINT, event)
      }
    }).catch(() => undefined)
  }

  return Object.assign(report, { preparation })
}
