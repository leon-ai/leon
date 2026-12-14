import type { LinuxDistribution, MachineKind } from './onboarding'

export const SHARE_METRICS_FLAG = '--share-metrics'

/**
 * Shared lifecycle states for managed server setup and its native client view.
 */
export enum SetupPhase {
  Idle = 'idle', Running = 'running', Complete = 'complete', Failed = 'failed', Cancelled = 'cancelled'
}
export interface SetupStep {
  id: string
  label: string
  phase: SetupPhase
  group?: 'prepare' | 'vibes' | 'tools' | 'provisioning'
  sublabel?: string | null
  value?: number | null
  total?: number | null
  details: string[]
}
export interface SetupState {
  firstRun?: { machine: MachineKind, shareMetrics: boolean, distribution?: LinuxDistribution | undefined } | undefined
  preparing?: 'vibes' | 'tools' | undefined
  phase: SetupPhase
  steps: SetupStep[]
  installation?: string | null
  service: boolean
  logAvailable?: boolean
  external?: boolean
  error?: string | null
}
