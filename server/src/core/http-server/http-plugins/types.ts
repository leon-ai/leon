import type { MemoryActivitySnapshot } from '@/core/llm-manager/memory-activity-contract'
import type { Artifact } from '@/core/artifacts/artifact-types'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'

import type { APIOptions } from '@/core/http-server/http-server'
import type { AgentModelFile } from '@/core/llm-manager/types'
import type { TurnInference } from '@/core/llm-manager/inference-metadata'
import type { AgentResponseTrace, ConversationWidgetData } from '@/types'
import type { AgentSkillSnapshot } from '@/core/llm-manager/agent-progress-contract'

export interface HTTPPluginAuthConfig {
  enabled: boolean
  token: string
}

export interface HTTPPluginRuntimeConfig {
  enabled: boolean
  allowRootRoutes: boolean
  auth: HTTPPluginAuthConfig
}

export interface HTTPPluginRunAgentInput {
  query: string
  attachments?: AgentModelFile[]
  attachment_ids?: string[]
  /**
   * Cancels this turn and its active tools; supplied in-process by the plugin.
   */
  signal?: AbortSignal
  /**
   * Trusted turn-level guidance supplied by the installed HTTP plugin.
   */
  additionalInstructions?: string
  profile_id?: string
  session_id?: string
  create_session?: boolean
  allow_direct_answer_handoff?: boolean
  request_id?: string
  /**
   * Time spent by the host integration choosing this agent path.
   */
  router_response_ms?: number
  metadata?: Record<string, unknown>
}

export interface HTTPPluginToolCall {
  plan_step_id?: string | null
  id?: string
  name: string
  tool_call_title?: string
  toolkit_name?: string
  tool_name?: string
  status: 'preparing' | 'running' | 'success' | 'error'
  toolkit_icon_name?: string
  tool_icon_name?: string
  tool_logo?: import('@@/aurora/src/contracts/package-logo').MaskedPackageLogo
  observation?: string
  started_at?: number
  preparation_started_at?: number
  completed_at?: number
  duration_ms?: number
  step_label?: string
  input?: unknown
  output?: unknown
  command_output?: string
  last_output_at?: number
  progress_message?: string
  preparation?: import('@@/aurora/src/v2/contracts/preparation').ToolPreparationSnapshot
  error_message?: string
  skill_id?: string
  native_skill_path?: string
}

export interface HTTPPluginPlanStep {
  id: string
  label: string
  status: 'pending' | 'in_progress' | 'completed' | 'error'
}

export interface HTTPPluginPlanTransition extends HTTPPluginPlanStep {
  changed_at: number
}

export interface HTTPPluginAgentTrace {
  answer_started_at?: number
  timings?: import('@/core/turn-lifecycle/observability/timing').TurnTiming[]
  inferences?: AgentResponseTrace['inferences']
  reasoning_summary?: string
  progress_messages?: {
    id: string
    content: string
    created_at: number
    plan_step_id?: string | null
    icon_name?: string
    loaded_functions?: string[]
    skill?: AgentSkillSnapshot
    memory?: MemoryActivitySnapshot
  }[]
  plan_steps: HTTPPluginPlanStep[]
  plan_transitions?: HTTPPluginPlanTransition[]
  tool_calls: HTTPPluginToolCall[]
  metrics?: Record<string, unknown>
}

export interface HTTPPluginRunAgentResult {
  artifacts?: Artifact[]
  answer: string
  tier: 'leon-react'
  tool_calls: HTTPPluginToolCall[]
  profile_id: string
  session_id: string | null
  request_id: string | null
  final_intent: string | null
  metrics: unknown
  response_trace: HTTPPluginAgentTrace
}

export interface HTTPPluginRunControlledSkillInput {
  signal?: AbortSignal
  query: string
  skill_name: string
  /**
   * An explicit native action that hands the request back to the caller.
   */
  fallback_action_name?: string
  /**
   * Declared action parameter selecting a skill-local reply locale, not a device argument.
   */
  response_locale_parameter?: string
  profile_id?: string
  session_id?: string
  create_session?: boolean
  request_id?: string
}

export interface HTTPPluginControlledAction {
  name: string
  input: Record<string, unknown>
}

export interface HTTPPluginControlledSkillMetrics {
  total_duration_ms: number
  profile_activation_ms: number
  history_load_ms: number
  inference_duration_ms: number
  action_execution_ms: number
  persistence_ms: number
  input_tokens: number
  output_tokens: number
}

export interface HTTPPluginRunControlledSkillResult {
  answer: string
  tier: 'leon-controlled'
  matched: boolean
  status: 'success' | 'not_found' | 'missing_parameters' | 'error'
  action: HTTPPluginControlledAction | null
  profile_id: string
  session_id: string | null
  request_id: string | null
  metrics: HTTPPluginControlledSkillMetrics
}

export interface HTTPPluginAppendConversationMessageInput {
  profile_id?: string
  session_id: string
  role: 'owner' | 'assistant'
  message: string
  message_id?: string
  response_trace?: HTTPPluginAgentTrace
  widget?: ConversationWidgetData
  artifacts?: Artifact[]
}

export interface HTTPPluginPublishConversationEventInput {
  profile_id?: string
  session_id: string
  turn_id?: string
  response_id?: string
  type: HTTPPluginAgentEventType
  data: Record<string, unknown>
  /**
   * Keep correlated activity in UI history without adding it to model context.
   */
  persist?: boolean
  /**
   * Complete activity snapshot; required when persistence is requested.
   */
  response_trace?: HTTPPluginAgentTrace
}

export interface HTTPPluginAppendConversationMessageResult {
  profile_id: string
  session_id: string
  role: 'owner' | 'assistant'
  message_id: string | null
}

export interface HTTPPluginConversationSession {
  id: string
  title: string
  is_pinned: boolean
  created_at: number
  updated_at: number
  last_message_at: number | null
  message_count: number
}

export interface HTTPPluginListConversationSessionsInput {
  profile_id?: string
}

export interface HTTPPluginListConversationSessionsResult {
  profile_id: string
  active_session_id: string
  sessions: HTTPPluginConversationSession[]
}

export interface HTTPPluginConversationMessage {
  fyi?: import('@/core/fyi/fyi-contract').Fyi
  inference?: TurnInference
  artifacts?: Artifact[]
  widget?: import('@/types').ConversationWidgetData
  role: 'owner' | 'assistant'
  content: string
  created_at: number
  message_id: string | null
  metrics: unknown
  response_trace: HTTPPluginAgentTrace | null
}

export interface HTTPPluginGetConversationHistoryInput {
  profile_id?: string
  session_id: string
  limit?: number
  include_developer_provenance?: boolean
}

export interface HTTPPluginGetConversationHistoryResult {
  profile_id: string
  session_id: string
  messages: HTTPPluginConversationMessage[]
}

export interface HTTPPluginCreateConversationSessionInput {
  profile_id?: string
}

export interface HTTPPluginSelectConversationSessionInput {
  profile_id?: string
  session_id: string
}

export interface HTTPPluginConversationSessionMutationResult {
  profile_id: string
  active_session_id: string
  session: HTTPPluginConversationSession
}

export type HTTPPluginAgentEventType =
  | 'answer_parts'
  | 'fyi'
  | 'inference_activity'
  | 'text_stream'
  | 'turn_status'
  | 'owner_message'
  | 'artifacts'
  | 'widget'
  | 'progress_message'
  | 'reasoning_summary'
  | 'plan_step'
  | 'tool_call'
  | 'final_answer'
  | 'metrics'
  | 'error'
  | 'session_changed'
  | 'mood_changed'

export interface HTTPPluginAgentEvent {
  sequence: number
  profile_id: string
  session_id: string
  turn_id: string | null
  response_id: string | null
  created_at: number
  type: HTTPPluginAgentEventType
  data: Record<string, unknown>
}

export interface HTTPPluginSubscribeAgentEventsInput {
  profile_id?: string
  session_id?: string
  after_sequence?: number
}

export interface HTTPPluginSaveConnectionInput {
  profile_id?: string
  provider: string
  auth_type: 'api_key' | 'oauth'
  credentials: Record<string, unknown>
}

export interface HTTPPluginLeonServices {
  readonly profileId: string
  generateMedia: typeof import('@/core/llm-manager/media-generation/media-generation-service').generateMedia
  readGenerationSettings: typeof import('@/core/llm-manager/media-generation/media-generation-service').readGenerationSettings
  saveGenerationSettings: typeof import('@/core/llm-manager/media-generation/media-generation-service').saveGenerationSettings
  listMediaDefaults: typeof import('@/core/llm-manager/media-generation/media-generation-service').listMediaDefaults
  listMediaCapabilities: typeof import('@/core/llm-manager/media-generation/media-generation-service').listMediaCapabilities
  registerArtifact: typeof import('@/core/artifacts/artifact-store').registerArtifact
  readArtifact: (
    sessionId: string,
    id: string,
    profileId?: string
  ) => ReturnType<typeof import('@/core/artifacts/artifact-store').readArtifact>
  attachArtifacts: typeof import('@/core/artifacts/artifact-service').attachArtifacts
  isLLMEnabled: () => boolean
  runAgent: (
    input: HTTPPluginRunAgentInput
  ) => Promise<HTTPPluginRunAgentResult>
  runControlledSkill: (
    input: HTTPPluginRunControlledSkillInput
  ) => Promise<HTTPPluginRunControlledSkillResult>
  appendConversationMessage: (
    input: HTTPPluginAppendConversationMessageInput
  ) => Promise<HTTPPluginAppendConversationMessageResult>
  publishConversationEvent: (
    input: HTTPPluginPublishConversationEventInput
  ) => Promise<HTTPPluginAgentEvent>
  listConversationSessions: (
    input: HTTPPluginListConversationSessionsInput
  ) => Promise<HTTPPluginListConversationSessionsResult>
  getConversationHistory: (
    input: HTTPPluginGetConversationHistoryInput
  ) => Promise<HTTPPluginGetConversationHistoryResult>
  createConversationSession: (
    input: HTTPPluginCreateConversationSessionInput
  ) => Promise<HTTPPluginConversationSessionMutationResult>
  selectConversationSession: (
    input: HTTPPluginSelectConversationSessionInput
  ) => Promise<HTTPPluginConversationSessionMutationResult>
  subscribeAgentEvents: (
    input: HTTPPluginSubscribeAgentEventsInput,
    listener: (event: HTTPPluginAgentEvent) => void
  ) => Promise<() => void>
  handleConnectionSetup: (
    input: import('@/core/connections/connection-setup').ConnectionSetupInput
  ) => Promise<
    import('@/core/connections/connection-setup').ConnectionSetupResult
  >
  listConnections: (
    profileId?: string,
    callback?: { origin: string, apiVersion: string, setup_values?: Record<string, string> }
  ) => Promise<{
    profile_id: string
    connections: import('@/core/connections/connection-store').ConnectionSummary[]
    tools: Awaited<ReturnType<
      typeof import('@/core/connections/connection-catalog').getConnectionCatalog
    >>
  }>
  saveConnection: (
    input: HTTPPluginSaveConnectionInput
  ) => Promise<import('@/core/connections/connection-store').ConnectionSummary>
  startConnectionOAuth: (input: {
    profile_id?: string
    provider: string
    callback_origin: string
    return_url: string
    api_version: string
    client_id?: string
    client_secret?: string
  }) => Promise<{
    authorization_url: string
    redirect_uri: string
    scopes: string[]
  }>
  removeConnection: (provider: string, profileId?: string) => Promise<boolean>
}

export type HTTPPluginSourceScope = 'global' | 'profile'

export interface HTTPPluginRouteContext extends APIOptions {
  plugin: HTTPPluginRuntimeConfig
  leon: HTTPPluginLeonServices
}

export interface HTTPPluginDefinition {
  id: string
  name: string
  version: string
  description: string
  register: (
    fastify: FastifyInstance,
    context: HTTPPluginRouteContext
  ) => Promise<void>
}

export interface HTTPPluginManifest {
  id: string
  name?: string
  version?: string
  description?: string
  entry?: string
}

export interface DiscoveredHTTPPluginDefinition {
  definition: HTTPPluginDefinition
  source: HTTPPluginSourceScope
  path?: string
}

export type HTTPPluginRequest = FastifyRequest
export type HTTPPluginReply = FastifyReply
