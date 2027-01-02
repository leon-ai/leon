import type { StepStatus } from '../../../../aurora/src/v2/components/steps'
import type { MemoryActivitySnapshot } from '../../../../server/src/core/llm-manager/memory-activity-contract'
import type { Artifact } from '../../../../server/src/core/artifacts/artifact-types'
import type { ConversationMetrics } from './conversation'
import type { AgentSkillSnapshot } from '../../../../server/src/core/llm-manager/agent-progress-contract'
import { PreparationStatus, type ToolPreparationSnapshot } from '../../../../aurora/src/v2/contracts/preparation'

export enum FeedTurnStatus {
  InProgress = 'in_progress',
  Completed = 'completed'
}

export type FeedPlanStepStatus = StepStatus

export type FeedToolCallStatus = 'preparing' | 'running' | 'success' | 'error'

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue }

interface FeedActivityTime {
  planStepId?: string | null | undefined
  startedAt?: number | undefined
}

export interface FeedToolCall extends FeedActivityTime {
  preparationStartedAt?: number | undefined
  id: string
  toolCallTitle: string
  toolkitId: string
  toolName: string
  toolIconName: string
  toolLogo?: import('../../../../aurora/src/contracts/package-logo').MaskedPackageLogo
  toolkitIconName?: string
  functionName: string
  status: FeedToolCallStatus
  durationMs?: number
  input: JsonValue
  output?: JsonValue
  commandOutput?: string
  progressMessage?: string
}

/**
 * Keeps untitled argument previews behind the group's preparation status.
 * Executed or finished calls remain inspectable even without an action title.
 */
export function isToolCallVisible(toolCall: FeedToolCall): boolean {
  return toolCall.status !== 'preparing' || toolCall.toolCallTitle.trim().length > 0
}

export interface FeedPlanStep {
  id: string
  label: string
  status: FeedPlanStepStatus
  toolCalls: FeedToolCall[]
  activities?: LeonFeedActivity[]
  startedAt?: number | undefined
}

/**
 * Finds ongoing preparation in the step's progress activities.
 */
export function hasActiveStepPreparation(step: FeedPlanStep): boolean {
  return step.activities?.some(hasActiveActivityPreparation) ?? false
}

/**
 * Opens the disclosures above ongoing preparation by default.
 */
export function hasActiveActivityPreparation(activity: LeonFeedActivity): boolean {
  return activity.type === 'preparation' && activity.isActive ||
    activity.type === 'model-preparation' && activity.status === PreparationStatus.Preparing ||
    activity.type === 'prefill' ||
    activity.type === 'plan' && activity.steps.some(hasActiveStepPreparation)
}

export interface FeedThinkingActivity extends FeedActivityTime {
  id: string
  type: 'thinking'
  details: string[]
  durationMs: number | undefined
  isActive: boolean
}

export interface FeedSummaryActivity extends FeedActivityTime {
  id: string
  type: 'summary'
  content: string
  iconName?: string
  loadedFunctions?: string[]
  skill?: AgentSkillSnapshot
  memory?: MemoryActivitySnapshot
}

export interface FeedPreparationActivity extends FeedActivityTime {
  id: string
  type: 'preparation'
  toolCallId: string
  preparation: ToolPreparationSnapshot
  isActive: boolean
}

export interface FeedPlanActivity extends FeedActivityTime {
  id: string
  type: 'plan'
  steps: FeedPlanStep[]
  complete?: boolean
  durationMs?: number | undefined
}

export interface FeedToolsActivity extends FeedActivityTime {
  id: string
  type: 'tools'
  toolCalls: FeedToolCall[]
}

export interface FeedWorkingActivity extends FeedActivityTime {
  id: string
  type: 'working'
  label?: string
}

export interface FeedReviewActivity extends FeedActivityTime {
  id: string
  type: 'review'
  durationMs: number
}

export interface FeedAnswerActivity extends FeedActivityTime {
  id: string
  type: 'answer'
  durationMs: number
}

export interface FeedRetryActivity extends FeedActivityTime {
  id: string
  type: 'retry'
  count: number
}

export interface FeedOtherProcessingActivity extends FeedActivityTime {
  id: string
  type: 'other'
  durationMs: number
}

export interface FeedModelProcessingActivity extends FeedActivityTime {
  id: string
  type: 'processing'
  durationMs: number
  isActive?: boolean
  inline?: boolean
  requests?: {
    id: string
    label: string
    iconName: string
    durationMs: number
    isActive?: boolean
    activeLabel?: string
    isGeneric?: boolean
    retainsToolGroup?: boolean
    isRuntime?: boolean
    startedAt?: number | undefined
    planStepId?: string | null | undefined
  }[]
}

export interface FeedCompactionActivity extends FeedActivityTime {
  id: string
  type: 'compaction'
  status: 'in_progress' | 'completed' | 'error'
  durationMs?: number
}

export interface FeedModelPreparationActivity extends FeedActivityTime {
  id: string
  type: 'model-preparation'
  status: PreparationStatus
  percentage?: number
}

export interface FeedPrefillActivity extends FeedActivityTime {
  id: string
  type: 'prefill'
  percentage?: number | undefined
}

// Preserve agent-loop chronology by representing each phase as its own node.
// Later reasoning must create another thinking activity.
export type LeonFeedActivity =
  | FeedWorkingActivity
  | FeedThinkingActivity
  | FeedSummaryActivity
  | FeedPreparationActivity
  | FeedPlanActivity
  | FeedToolsActivity
  | FeedReviewActivity
  | FeedAnswerActivity
  | FeedRetryActivity
  | FeedOtherProcessingActivity
  | FeedModelProcessingActivity
  | FeedModelPreparationActivity
  | FeedPrefillActivity
  | FeedCompactionActivity

export interface OwnerFeedEntry {
  artifacts?: Artifact[]
  sentAt?: number | undefined
  id: string
  role: 'owner'
  content: string
}

export interface LeonFeedEntry {
  origin?: 'pulse'
  pulseReason?: string
  connections?: import('../../../../aurora/src/contracts/connection-setup').ConnectionSetupDescriptor[]
  connection?: import('../../../../aurora/src/contracts/connection-setup').ConnectionSetupDescriptor
  computerUsePermission?: boolean
  macPermission?: import('../../../../bridges/runtime/contracts/device-execution').MacComputerPermission
  browserUsePermission?: import('../../../../bridges/runtime/contracts/desktop-client').BrowserUsePermissionRequest
  answerParts?: import('../../../../aurora/src/v2/contracts/answer').AnswerPart[]
  sentAt?: number | undefined
  metrics?: ConversationMetrics | undefined
  isMaintenance?: boolean
  // Presentation segments share one durable response and its lazy disclosures.
  responseId?: string
  continues?: boolean
  hasTurnWork?: boolean
  answerStartedAt?: number | undefined
  answerGenerationId?: string
  artifacts?: Artifact[]
  id: string
  role: 'leon'
  status: FeedTurnStatus
  // Whole-turn wall-clock time, not a sum of overlapping activity durations.
  durationMs: number
  activities: LeonFeedActivity[]
  finalAnswer: string
  bonusResponse?: string
}

export type FeedEntry = OwnerFeedEntry | LeonFeedEntry
