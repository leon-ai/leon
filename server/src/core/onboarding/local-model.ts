import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import path from 'node:path'

import { CODEBASE_PATH, IS_PRODUCTION_ENV, SERVER_PATH } from '@/constants'
import type { LocalModelJob, LocalModelProgress } from '@@/bridges/runtime/contracts/onboarding'
import { runWithConversationSession } from '../session-manager/session-context'
import { CONFIG_STATE } from '../config-states/config-state'
import { LLMProviders } from '../llm-manager/types'
import { recordOnboarding } from '../telemetry/profile-telemetry'
import type { OnboardingFailure } from '../telemetry/onboarding-reasons'

const INSTALLER = path.join(IS_PRODUCTION_ENV ? SERVER_PATH : CODEBASE_PATH, 'scripts/setup/onboarding-local-model.js')

/**
 * Try the selected weights in the onboarding session before changing the
 * profile default. Keep the loaded provider for the introduction.
 */
export async function connectLocalModel(sessionId: string, model: string, signal: AbortSignal): Promise<void> {
  const { LLM_PROVIDER } = await import('@/core')
  const modelTarget = `${LLMProviders.LlamaCPP}/${model}`

  try {
    const ready = await runWithConversationSession({ sessionId, modelTarget }, () => LLM_PROVIDER.init())
    signal.throwIfAborted()
    if (!ready || !LLM_PROVIDER.isLlamaCPPServerReady) {
      throw new Error('Local model unavailable.')
    }

    await CONFIG_STATE.getModelState().setUnifiedTarget(modelTarget)
  } catch (error) {
    LLM_PROVIDER.dispose()
    throw error
  }
}

interface LocalModelSetup {
  job: LocalModelJob
  profile: string
  download: () => boolean
  cancel: () => Promise<void>
}

/**
 * Keep native probes and package installation in the setup process. The child holds
 * the exact recommendation until the owner confirms it or leaves the flow.
 */
export function assessLocalModel(profile: string): LocalModelSetup {
  const job: LocalModelJob = { id: randomUUID(), progress: { stage: 'fitting', steps: [] } }
  const child = fork(INSTALLER, {
    cwd: CODEBASE_PATH,
    env: { ...process.env, LEON_PROFILE: profile, LEON_SETUP_PROGRESS: 'json' },
    execArgv: IS_PRODUCTION_ENV ? [] : ['--import', '@oxc-node/core/register'],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc']
  })
  let cancelled = false
  const closed = new Promise<void>((resolve) => {
    child.once('close', () => {
      if (!cancelled && job.progress.stage !== 'failed' && job.progress.stage !== 'installed') {
        update({ stage: 'failed', message: 'I lost the local installer. Please retry.' })
      }
      resolve()
    })
  })

  function update(progress: LocalModelProgress, reason?: OnboardingFailure): void {
    if (cancelled || job.progress.stage === 'failed' || job.progress.stage === 'installed') {
      return
    }
    job.progress = progress
    if (progress.stage === 'failed') {
      recordOnboarding({ step: 'model', method: 'local', outcome: 'failed', reason: reason ?? 'unknown' }, profile)
    }
  }

  child.on('error', () => update({ stage: 'failed', message: 'I couldn’t run the local installer. Please retry.' }))
  child.on('message', ({ progress, reason }: { progress: LocalModelProgress, reason?: OnboardingFailure }) => {
    update(progress, reason)
  })

  return {
    job, profile,
    download(): boolean {
      if (job.progress.stage !== 'recommended' || !child.connected || cancelled) {
        return false
      }
      job.progress = { stage: 'checking', message: 'I’m checking existing model files...' }
      child.send('download')
      return true
    },
    async cancel(): Promise<void> {
      if (!cancelled && job.progress.stage !== 'failed' && job.progress.stage !== 'installed') {
        cancelled = true
        recordOnboarding({ step: 'model', method: 'local', outcome: 'cancelled' }, profile)
        if (child.connected) {
          child.send('cancel')
        }
      }
      await closed
    }
  }
}
