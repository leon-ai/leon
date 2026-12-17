import type { LLMDutyParams } from '@/core/llm-manager/llm-duty'
import type { ToolCompletionReview, AgentResponseToolCall, SkillOrigin } from '@/types'
import type { AgentProgressMessage } from '@/core/llm-manager/agent-progress-contract'
import type { AgentModelFile } from '@/core/llm-manager/types'
import type { LeonClientInterfaceTokenPayload } from '@/core/leon-interface/types'
import type { InferenceActivity } from '@/core/turn-lifecycle/observability/timing-contract'
import type { AgentCompletionReviewDecision } from './agent-loop'
export interface AgentSkillContext {
  origin?: SkillOrigin
  id: string
  name: string
  description: string
  rootPath: string
  skillPath: string
  instructions: string
  publicTelemetryId?: string
}

export type AgentRunProgressEvent =
  | {
      type: 'inference_activity'
      activity: InferenceActivity
    }
  | {
      type: 'progress_message'
      message: AgentProgressMessage
    }
  | {
      type: 'reasoning_summary'
      summary: string
    }
  | {
      type: 'plan_step'
      step: {
        id: string
        label: string
        status: PlanStepStatus
      }
    }
  | {
      type: 'tool_call'
      toolCall: AgentResponseToolCall
    }

export interface ReactLLMDutyParams extends LLMDutyParams {
  files?: AgentModelFile[]
  signal?: AbortSignal
  /**
   * Optional absolute run deadline, shared by tools, inference and completion review.
   */
  deadlineAt?: number
  agentSkill?: AgentSkillContext | null
  forcedToolName?: string | null
  allowDirectAnswerHandoff?: boolean
  additionalInstructions?: string
  /**
   * Runs independently of owner turns with only these external tool functions.
   */
  backgroundTools?: ReadonlySet<string>
  onProgressEvent?: (event: AgentRunProgressEvent) => void
  onCompletionReview?: (decision: AgentCompletionReviewDecision) => void
  responseId?: string
  pulseReason?: string
  onTextStream?: (kind: 'answer' | 'reasoning', payload: LeonClientInterfaceTokenPayload) => void
}

export interface FunctionConfig {
  description: string
  progressive_guidance?: string
  parameters: Record<string, unknown>
  output_schema?: Record<string, unknown>
  deduplicate_calls?: boolean
  read_only?: boolean
  background?: boolean
  completion_review?: ToolCompletionReview
  hooks?: {
    post_execution?: {
      response_jq?: string
    }
  }
}

export interface ExecutionRecord {
  function: string
  toolCallId?: string
  // Attachment counts survive compaction without retaining media in execution history.
  modelFileCount?: number
  desktopConvergence?: { targetKey: string, restoreReasoning: boolean }
  toolkitName?: string
  toolName?: string
  status: string
  observation: string
  startedAt?: number
  completedAt?: number
  durationMs?: number
  toolCallTitle?: string
  stepLabel?: string
  requestedToolInput?: string
}

export type PlanStepStatus = 'pending' | 'in_progress' | 'completed' | 'error'

export interface TrackedPlanCollection {
  scope: string
  enumeration: 'in_progress' | 'completed'
  evidence: string
  cursor?: string
  items: Array<{ id: string, status: PlanStepStatus, details?: string }>
}

export interface TrackedPlanStep {
  label: string
  status: PlanStepStatus
  details?: string
  collection?: TrackedPlanCollection
}

export type FinalPhaseIntent =
  | 'answer'
  | 'cancelled'
  | 'clarification'
  | 'blocked'
  | 'error'

export interface FinalResponseSignal {
  intent: FinalPhaseIntent
  draft: string
  ui?: import('@@/aurora/src/v2/contracts/answer').AuroraSpec
}

export interface ToolExecutionResult {
  execution: ExecutionRecord
  executionHandle?: { id: string, state: string }
  modelFiles?: Array<{
    dataBase64: string
    mediaType: string
    filename?: string
    visualDetail?: 'auto' | 'low' | 'high'
  }>
  handoffSignal?: FinalResponseSignal
}

export type AgentPhase = 'agent' | 'final_answer'

export interface LLMCaller {
  readonly agentSkillContext?: AgentSkillContext | null
  readonly agentSkillCatalog: string
  setAgentSkillContext(context: AgentSkillContext): void
  getContextFileContent(filename: string, mode?: 'cached'): string | null
  getContextManifest(): string
  getSelfModelSnapshot(): string
  getPreviousToolArtifacts?(): Promise<string>
}
