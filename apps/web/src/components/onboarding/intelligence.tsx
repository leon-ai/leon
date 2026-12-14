import type { ConnectionSetupView } from '../../../../../aurora/src/contracts/connection-setup'

export type ConnectionScreen =
  | { stage: 'credentials', view: ConnectionSetupView }
  | { stage: 'confirm', description: string, action: string }
  | { stage: 'authorizing' }
  | { stage: 'checking', message: string }
  | { stage: 'downloading', percent: number }
  | { stage: 'failed', message: string }
