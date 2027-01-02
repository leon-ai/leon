import { runWithSelectedDevice } from '@/core/satellite/device-context'
import { CORE_DEVICE_SELECTION } from '@@/bridges/runtime/contracts/device-execution'
import { ToolCompletionReview, ToolConcurrency } from '@/types'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { APICallError } from '@ai-sdk/provider'
import { saveConnection } from '@/core/connections/connection-service'
import { ConnectionStatus } from '@/core/connections/connection-store'
import { AuroraMode } from '@/core/aurora/agent-ui-contract'
import * as agentConstants from '@/core/llm-manager/llm-duties/react-llm-duty/agent-constants'
import * as agentCatalog from '@/core/tool-manager/catalog/agent-catalog'
import { ToolExecutionState } from '@/core/tool-manager/tool-execution-manager'
import { TOOL_RESULT_INLINE_MAX_CHARS } from '@/constants'
import fileTool from '../../../tools/file_system/file/tool.json' with { type: 'json' }
import memoryTool from '../../../tools/structured_knowledge/memory/tool.json' with { type: 'json' }

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { LogHelper } from '@/helpers/log-helper'
import { CONFIG_STATE } from '@/core/config-states/config-state'
import { EXPERIENCE_PREFIX, ExperienceLoadLimit } from '@/core/experience-manager/experience-manager'
import { runWithConversationSession } from '@/core/session-manager/session-context'
import { runWithTurnClient } from '@/core/leon-interface/turn-client'
import { ConversationSessionManager } from '@/core/session-manager'
import { DeferredToolLoading, type AgentToolLoading } from '@/core/llm-manager/llm-model-catalog'
import { ReActLLMDuty } from '@/core/llm-manager/llm-duties/react-llm-duty'
import type { AgentRunProgressEvent } from '@/core/llm-manager/llm-duties/react-llm-duty/agent-types'
import Persona from '@/core/llm-manager/persona'
import { normalizeDesktopAction } from '@/core/llm-manager/llm-duties/react-llm-duty/desktop-tools'
import { DesktopInteractionLoop, INTERACTION_APPROVAL } from '@/core/llm-manager/llm-duties/react-llm-duty/desktop-interaction-loop'
import { AgentHistoryManager } from '@/core/llm-manager/llm-duties/react-llm-duty/agent-history-manager'
import { AgentRunBudget, AgentRunDeadlineError } from '@/core/llm-manager/llm-duties/react-llm-duty/agent-run-budget'
import { AgentSessionState, type AgentConversationState } from '@/core/llm-manager/llm-duties/react-llm-duty/agent-session-state'
import { ContextStateStore } from '@/core/context-manager/context-state-store'
import type { MessageLog } from '@/types'
import DeepSeekLLMProvider from '@/core/llm-manager/llm-providers/deepseek/deepseek-llm-provider'
import { runCompletionAttempt } from '@/core/llm-manager/llm-provider/llm-provider-attempt'
import { getTurnTimings, runWithTurnTiming, TurnPhase } from '@/core/turn-lifecycle/observability/timing'
import { prepareCompletionRequest } from '@/core/llm-manager/llm-provider/llm-provider-request'
import type { PreparedCompletionParams } from '@/core/llm-manager/llm-provider/llm-provider-types'
import type {
  AgentCallableFunction,
  AgentToolCatalog,
  AgentLoopParams
} from '@/core/llm-manager/llm-duties/react-llm-duty/agent-loop'
import {
  AGENT_CLARIFICATION_TOOL_NAME,
  AGENT_CANCELLATION_TOOL_NAME,
  AGENT_PLAN_TOOL_NAME,
  AGENT_SKILL_TOOL_NAME,
  AGENT_TOOLKIT_LOADER_NAME,
  AGENT_SYSTEM_PROMPT,
  AGENT_INTERACTION_SYSTEM_PROMPT,
  AgentModelProviderError,
  AgentModelResponseTimeoutError,
  buildAgentProgressiveGuidanceSystemPrompt,
  buildAgentTranscriptHistory,
  buildAgentToolCatalog,
  buildAgentToolkitPreload,
  evaluateAgentToolkitPreloadCost,
  findHighConfidenceAgentToolSelection,
  runAgentLoop as runAgentLoopWithCompletionReview
} from '@/core/llm-manager/llm-duties/react-llm-duty/agent-loop'
import {
  hasOnlyCompactTools,
  localFileLoader,
  preloadLocalFileTools,
  workspacePaths,
  offerInteractionTools
} from '@/core/llm-manager/llm-duties/react-llm-duty/preloaded-functions'
import {
  AGENT_PLAN_GUIDANCE,
  createAgentPlanTool,
  parseAgentPlan,
  isAgentPlanComplete
} from '@/core/llm-manager/llm-duties/react-llm-duty/agent-plan'
import { appendAgentRuntimeContext, findDuplicateToolInputMatch } from '@/core/llm-manager/llm-duties/react-llm-duty/agent-helpers'
import { runToolExecution } from '@/core/llm-manager/llm-duties/react-llm-duty/tool-execution'
import { emitPlanWidget } from '@/core/llm-manager/llm-duties/react-llm-duty/plan-widget'
import {
  type AgentLoopContinuationState,
  createAgentLoopContinuationState,
  isAgentLoopContinuationStateValid
} from '@/core/llm-manager/llm-duties/react-llm-duty/agent-loop-continuation'
import {
  buildBoundedToolObservation,
  prepareAgentModelContext,
  resolveAgentContextRecoveryTriggerTokens,
  retainRecentToolImages,
  reuseToolContext
} from '@/core/llm-manager/llm-duties/react-llm-duty/agent-context-budget'
import {
  AGENT_MAX_PARALLEL_TOOL_CALLS,
  AGENT_TOOL_CALL_WAIT_NOTICE_DELAY_MS,
  AGENT_TOOL_CALL_DIAGNOSIS_DELAY_MS,
  AGENT_TOOL_CALL_TITLE_ARGUMENT_NAME,
  CHARS_PER_TOKEN,
  AGENT_MODEL_RESPONSE_TIMEOUT_MS,
  AGENT_COMPLETION_REVIEW_TIMEOUT_MS,
  AGENT_MODEL_RESPONSE_MAX_DURATION_MS,
  SHELL_COMMAND
} from '@/core/llm-manager/llm-duties/react-llm-duty/agent-constants'
import {
  LLMDuties,
  LLMProviders,
  CompletionFailureKind,
  ProviderConnectionErrorCode,
  ProviderRetryReason,
  InferencePurpose,
  type AgentToolTranscriptMessage,
  type ProviderReasoningItem,
  type OpenAIToolCall,
  type OpenAITool,
  type CompletionParams
} from '@/core/llm-manager/types'
import { ModelResponseState, type ModelResponseStatus } from '@/core/leon-interface/types'
import { AURORA_CHOICE_SPEC, AURORA_FORM_SPEC, AURORA_GENERATED_SPEC, AURORA_PRESENTATION_SPEC, AURORA_RETIRED_RESULTS_SPEC } from '../../fixtures/aurora'
import { isAuroraSpec } from '../../../aurora/src/v2/contracts/answer'
import { validateGeneratedSurfaces } from '@/core/aurora/generated-validation'

const coreMocks = vi.hoisted(() => ({
  getToolDeviceSelection: vi.fn(),
  getToolSatelliteDevice: vi.fn(),
  getToolAvailability: vi.fn(),
  getFlattenedTools: vi.fn(),
  getToolFunctions: vi.fn(),
  hasRecallMemory: vi.fn().mockResolvedValue(false),
  getTemporaryContextSnapshot: vi.fn().mockResolvedValue({ entries: [], hasMore: false }),
  getOpeningFacts: vi.fn().mockResolvedValue([]),
  needsToolConnection: vi.fn().mockReturnValue(true),
  resolveToolById: vi.fn(),
  executeTool: vi.fn(),
  emitAnswerToChatClients: vi.fn(),
  emitToChatClients: vi.fn(),
  prompt: vi.fn(),
  loadConversationLogs: vi.fn(),
  consumeLastProviderErrorMessage: vi.fn(),
  prepareAgentTranscript: vi.fn(async (transcript: AgentToolTranscriptMessage[]) => transcript),
  getAgentNativeModelCapabilities: vi.fn<() => Promise<{
    agentToolLoading?: AgentToolLoading
    contextWindowTokens?: number | undefined
    reasoningEffortLevels?: readonly string[]
  }>>().mockResolvedValue({})
}))

vi.mock('@/core/connections/connection-service', () => ({
  saveConnection: vi.fn(),
  saveOAuthApplicationSettings: vi.fn()
}))

vi.mock('@/core', () => ({
  EXPERIENCE_MANAGER: {
    list: (): never[] => [],
    getContext: (): never[] => [],
    search: (): never[] => [],
    load: (): null => null,
    releaseTask: (): void => undefined,
    recordUse: (): void => undefined
  },
  CONVERSATION_LOGGER: { loadContextWindow: coreMocks.loadConversationLogs, upsert: vi.fn() },
  POST_TURN_MAINTENANCE_QUEUE: { enqueueIfNeeded: vi.fn() },
  MEMORY_MANAGER: {
    hasRecallMemory: coreMocks.hasRecallMemory,
    getOpeningFacts: coreMocks.getOpeningFacts,
    getTemporaryContextSnapshot: coreMocks.getTemporaryContextSnapshot
  },
  PERSONA: {
    getDutyRuntimeContextFields: (): object => ({}),
    getCompactDutySystemPrompt: (prompt: string): string => prompt
  },
  LLM_PROVIDER: {
    prompt: coreMocks.prompt,
    consumeLastProviderErrorMessage: coreMocks.consumeLastProviderErrorMessage,
    prepareAgentTranscript: coreMocks.prepareAgentTranscript,
    getAgentNativeModelCapabilities: coreMocks.getAgentNativeModelCapabilities
  },
  BRAIN: {
    wernicke: (
      key: string,
      _fallback: string,
      values: Record<string, string> = {}
    ): string => values['{{ message }}'] || key
  },
  SOCKET_SERVER: {
    emitAnswerToChatClients: coreMocks.emitAnswerToChatClients,
    emitToChatClients: coreMocks.emitToChatClients
  },
  TOOL_EXECUTOR: {
    executeTool: coreMocks.executeTool
  },
  TOOLKIT_REGISTRY: {
    getToolDeviceSelection: coreMocks.getToolDeviceSelection,
    getToolSatelliteDevice: coreMocks.getToolSatelliteDevice,
    getToolAvailability: coreMocks.getToolAvailability,
    getConnectionTools: (): never[] => [],
    getConnectionTool: (): Record<string, unknown> => ({
      toolkit_id: 'example', tool_id: 'account',
      connection: { methods: { api_key: { settings: { access_token: null } } } }
    }),
    needsToolConnection: coreMocks.needsToolConnection,
    getFlattenedTools: coreMocks.getFlattenedTools,
    getToolFunctions: coreMocks.getToolFunctions,
    getToolkitContextFiles: (): string[] => [],
    getToolTelemetryLabel: (
      _toolkit: string, _tool: string, _function: string,
      counts: { calls: number, failed: number, durationMs?: number }
    ): { kind: 'tool', source: 'other', calls: number, failed: number, durationMs?: number } =>
      ({ kind: 'tool', source: 'other', ...counts }),
    getToolConcurrency: (): ToolConcurrency => ToolConcurrency.Parallel,
    resolveToolById: coreMocks.resolveToolById,
    getToolIconLogo: (): undefined => undefined
  }
}))

const CALLABLE_TOOL_NAME = 'test__lookup__run'

it('emits plan replacements with their current display time and a stable message ID', () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(1_000)
  emitPlanWidget([], null, 'plan-first', false)

  expect(coreMocks.emitAnswerToChatClients).toHaveBeenLastCalledWith(
    expect.objectContaining({ id: 'plan-first', widget: 'PlanWidget', sentAt: 1_000 })
  )

  now.mockReturnValue(3_000)
  emitPlanWidget([], null, 'plan-first', true)

  expect(coreMocks.emitAnswerToChatClients).toHaveBeenLastCalledWith(
    expect.objectContaining({
      id: 'plan-first', widget: 'PlanWidget', replaceMessageId: 'plan-first', sentAt: 3_000
    })
  )
})

it.each(['success', 'error', 'background', 'throw'])(
  'reports title and dispatch duration for a %s call to live cards and durable progress',
  async (outcome) => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(1_000)
    vi.spyOn(Date, 'now').mockReturnValue(1_000)
    const onProgress = vi.fn()
    const toolCallTitle = 'Look up the requested value'
    const displayNames = { toolkitName: 'Test Toolkit', toolName: 'Official Lookup' }

    coreMocks.resolveToolById.mockReturnValue(displayNames)

    const output = outcome === 'background'
      ? { execution: { id: 'job-1', state: 'running' } }
      : { value: 42 }

    coreMocks.executeTool.mockImplementationOnce(async (input) => {
      input.onProgress({ message: 'Working.' })
      input.onProgress({ key: 'bridges.tools.command_started', message: 'Executing command.' })
      input.onProgress({
        key: 'bridges.tools.output_delta', message: 'First line\n',
        data: { output: 'First line\n' }
      })
      input.onProgress({
        key: 'bridges.tools.command_output_delta', message: 'Second line\n',
        data: { output: 'Second line\n' }
      })
      now.mockReturnValue(2_234)

      if (outcome === 'throw') {
        input.onProgress({
          source: 'report', key: 'bridges.tools.download_progress_with_details',
          message: 'Downloading fixture: 40%.', data: { percentage: 40 }
        })
        throw new Error('Worker disconnected.')
      }

      return {
        status: outcome === 'error' ? 'error' : 'success',
        message: 'Result returned.',
        data: { output }
      }
    })

    const execution = runToolExecution(
      'test', 'lookup', 'run', '{}', {}, undefined, toolCallTitle, onProgress
    )

    if (outcome === 'throw') {
      await expect(execution).rejects.toThrow('Worker disconnected.')
      await expect(execution).rejects.toThrow('Last preparation report (not proof of ongoing work): Downloading fixture: 40%.')
    } else {
      await execution
    }

    const status = outcome === 'error' || outcome === 'throw' ? 'error' : 'success'
    expect(coreMocks.emitAnswerToChatClients).toHaveBeenCalledWith(expect.objectContaining({
      toolPhase: 'progress', message: 'Executing command.'
    }))
    expect(coreMocks.emitAnswerToChatClients).toHaveBeenCalledWith(expect.objectContaining({
      toolPhase: 'output_delta', outputDelta: 'Second line\n'
    }))
    expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({
      status: 'running', commandOutput: 'First line\n',
      lastOutputAt: expect.any(Number)
    }))
    expect(onProgress).not.toHaveBeenCalledWith(expect.objectContaining({
      status: 'running', commandOutput: 'First line\nSecond line\n'
    }))
    expect(onProgress).toHaveBeenLastCalledWith(expect.objectContaining({
      status,
      toolCallTitle,
      ...displayNames,
      durationMs: 1_234,
      commandOutput: 'First line\nSecond line\n'
    }))
    expect(coreMocks.emitAnswerToChatClients).toHaveBeenLastCalledWith(
      expect.objectContaining({ toolPhase: 'output', status, toolCallTitle, ...displayNames, durationMs: 1_234 })
    )
    expect(onProgress.mock.calls.every(([event]) => event.toolCallTitle === toolCallTitle))
      .toBe(true)
    expect(onProgress.mock.calls.every(([event]) =>
      event.toolkitName === displayNames.toolkitName &&
      event.toolName === displayNames.toolName
    )).toBe(true)

    if (outcome === 'background') {
      const callCount = onProgress.mock.calls.length
      const input = coreMocks.executeTool.mock.lastCall?.[0]
      input.onProgress({ message: 'Still working.' })
      expect(onProgress).toHaveBeenCalledTimes(callCount)
    }

    coreMocks.resolveToolById.mockReturnValue(null)
  }
)

it('reports binary readiness only after actual preparation starts', async () => {
  const preparationUpdates = vi.fn()
  const readyReport = {
    key: 'bridges.tools.binary_ready',
    message: 'Binary ready.',
    data: { binary_name: 'fixture' }
  }
  const run = async (): Promise<void> => {
    await runToolExecution(
      'test',
      'lookup',
      'run',
      '{}',
      {},
      undefined,
      undefined,
      preparationUpdates
    )
  }

  coreMocks.executeTool.mockImplementationOnce(async (input) => {
    input.onProgress(readyReport)

    return { status: 'success', data: { output: {} } }
  })

  await run()

  expect(preparationUpdates.mock.calls.some(([event]) => event.preparation)).toBe(false)
  expect(coreMocks.emitAnswerToChatClients).not.toHaveBeenCalledWith(
    expect.objectContaining({ toolPhase: 'preparation' })
  )

  coreMocks.executeTool.mockImplementationOnce(async (input) => {
    input.onProgress({
      key: 'bridges.tools.binary_not_found',
      message: 'Downloading missing binary.',
      data: { binary_name: 'fixture' }
    })
    input.onProgress(readyReport)
    input.onProgress(readyReport)

    return { status: 'success', data: { output: {} } }
  })

  await run()

  expect(preparationUpdates).toHaveBeenLastCalledWith(expect.objectContaining({
    preparation: expect.objectContaining({ status: 'ready' })
  }))

  expect(coreMocks.emitAnswerToChatClients).toHaveBeenCalledWith(
    expect.objectContaining({
      toolPhase: 'preparation',
      message: 'Downloading missing binary.'
    })
  )

  const onProgress = vi.fn()
  const stream = { id: 'preparing-fixture', state: 'running' }
  const followUp = new AbortController()
  const turn = new AbortController()
  coreMocks.executeTool.mockImplementationOnce(async (input) => {
    input.onProgress({
      source: 'report', key: 'bridges.tools.download_progress_with_details',
      message: 'Downloading fixture: 40%.', data: { percentage: 40 }, stream
    })
    followUp.abort(new Error('New owner instructions require reassessment.'))

    return { status: 'success', data: { output: { execution: { ...stream,
      progress: { message: 'Downloading fixture: 40%.', data: { percentage: 40 } }
    } } } }
  })
  const retained = await runToolExecution(
    'test', 'lookup', 'run', '{}', {}, undefined, undefined, onProgress,
    followUp.signal, undefined, turn.signal
  )
  expect(retained.executionHandle).toEqual(stream)
  expect(JSON.parse(retained.execution.observation).execution.progress.data.percentage).toBe(40)
  expect(onProgress).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'running', preparation: {
    status: 'downloading', detail: 'Downloading fixture: 40%.', executionId: stream.id, completed: 40, total: 100
  } }))
  coreMocks.executeTool.mock.lastCall![0].onProgress({
    source: 'report', message: 'Done.', data: { result: 'Prepared' },
    stream: { ...stream, state: 'completed' }
  })
  expect(onProgress).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'success',
    preparation: expect.objectContaining({ status: 'ready', executionId: stream.id }) }))
})

it.each(['failure', 'cancellation', 'execution failure'])(
  'retains truthful preparation state through %s', async (outcome) => {
    const updates = vi.fn()
    coreMocks.executeTool.mockImplementationOnce(async (input) => {
      input.onProgress({ source: 'report', phase: 'preparation', message: 'Preparing files.',
        data: { percentage: -1 }, stream: { id: 'preparation', state: 'running' } })
      expect(updates).toHaveBeenLastCalledWith(expect.objectContaining({ preparation: {
        status: 'preparing', detail: 'Preparing files.', executionId: 'preparation'
      } }))
      const files = [
        { id: 'first/model', fileName: 'model', status: 'downloading', downloadedBytes: 40, totalBytes: 100, etaMs: 1_000 },
        { id: 'second/model', fileName: 'model', status: 'queued', downloadedBytes: 0, totalBytes: null, etaMs: null }
      ]
      input.onProgress({ source: 'report', message: 'File download progress.', downloads: files,
        stream: { id: 'preparation', state: 'running' } })
      if (outcome === 'execution failure') {
        input.onProgress({ source: 'report', message: 'File download progress.',
          downloads: files.map((file) => ({ ...file, status: 'complete', etaMs: null })),
          stream: { id: 'preparation', state: 'running' } })
        input.onProgress({ source: 'report', phase: 'execution', message: 'Files ready.', preparationComplete: true })
      } else {
        input.onProgress({ source: 'report', phase: 'execution', message: 'Preparation scope exited.' })
        expect(updates).toHaveBeenLastCalledWith(expect.objectContaining({
          preparation: expect.objectContaining({ status: 'downloading' })
        }))
      }
      input.onProgress({ source: 'report', message: 'Stopped.', stream: {
        id: 'preparation', state: 'failed', ...(outcome === 'cancellation' ? { canceled: true } : {})
      } })

      return { status: 'error', message: 'Stopped.', data: { output: {} } }
    })
    await runToolExecution('test', 'lookup', 'run', '{}', {}, undefined, undefined, updates)
    expect(updates).toHaveBeenLastCalledWith(expect.objectContaining({ preparation: expect.objectContaining({
      status: outcome === 'execution failure' ? 'ready' : outcome === 'cancellation' ? 'cancelled' : 'failed',
      downloads: [
        expect.objectContaining({ id: 'first/model', status: outcome === 'execution failure' ? 'complete'
          : outcome === 'cancellation' ? 'cancelled' : 'failed' }),
        expect.objectContaining({ id: 'second/model', status: outcome === 'execution failure' ? 'complete'
          : outcome === 'cancellation' ? 'cancelled' : 'failed' })
      ]
    }) }))
  }
)

it('submits connection secrets without retaining them in the loop transcript', async () => {
  const secret = 'fixture-connection-secret'
  const call: OpenAIToolCall = {
    id: 'connect', type: 'function',
    function: {
      name: 'setup_connection',
      arguments: JSON.stringify({
        provider: 'example.account', method: 'api_key',
        credentials: { access_token: secret }
      })
    }
  }
  const transcript: AgentToolTranscriptMessage[] = []
  const blocked = {
    function: callable.qualifiedName, status: 'error',
    observation: JSON.stringify({
      connection_required: true, required_connections: ['example.account']
    })
  }
  coreMocks.needsToolConnection.mockReturnValue(true)
  const callModel = vi.fn()
    .mockImplementationOnce(async (_messages, tools) => {
      expect(tools.some((tool: { function: { name: string } }) => tool.function.name === 'setup_connection')).toBe(false)
      return { toolCalls: [toolCall('lookup', CALLABLE_TOOL_NAME, { query: 'account' })] }
    })
    .mockImplementationOnce(async (_messages, tools) => {
      const setup = tools.find((tool: { function: { name: string } }) => tool.function.name === 'setup_connection')
      expect(setup.function.parameters.properties.provider.enum).toEqual(['example.account'])
      return { toolCalls: [call], textContent: '' }
    })
    .mockImplementationOnce(async (_messages, tools) => {
      expect(tools.some((tool: { function: { name: string } }) => tool.function.name === 'setup_connection')).toBe(false)
      return { textContent: 'Connected.' }
    })
  vi.mocked(saveConnection).mockImplementationOnce(async () => {
    coreMocks.needsToolConnection.mockReturnValue(false)
    return {
      status: ConnectionStatus.Connected, provider: 'example.account',
      auth_type: 'api_key', connected_at: '2026-09-30T00:00:00Z'
    }
  })

  const result = await runAgentLoop({
    transcript, catalog: createCatalog(), callModel,
    executeFunction: vi.fn().mockResolvedValue({ execution: blocked }),
    loadAgentSkill: async () => null, maxIterations: 3
  })

  expect(saveConnection).toHaveBeenCalledWith({
    provider: 'example.account', auth_type: 'api_key',
    credentials: { access_token: secret }
  })
  expect(JSON.stringify(result)).not.toContain(secret)
  expect(JSON.stringify(transcript)).toContain('***')

  vi.mocked(saveConnection).mockRejectedValueOnce(new Error(secret))
  coreMocks.needsToolConnection.mockReturnValue(true)
  callModel.mockImplementationOnce(async (_messages, tools) => {
    expect(tools.some((tool: { function: { name: string } }) => tool.function.name === 'setup_connection')).toBe(true)
    return { toolCalls: [call], textContent: '' }
  })
    .mockResolvedValueOnce({ textContent: 'Setup failed.' })
  const failure = await runAgentLoop({
    transcript: [], catalog: createCatalog(), callModel,
    initialExecutionHistory: [blocked],
    executeFunction: vi.fn(), loadAgentSkill: async () => null, maxIterations: 2
  })
  expect(JSON.stringify(failure)).not.toContain(secret)
  expect(JSON.stringify(failure)).toContain('Connection setup failed')
})

const callable: AgentCallableFunction = {
  qualifiedName: 'test.lookup.run',
  toolkitId: 'test',
  toolId: 'lookup',
  functionName: 'run',
  functionConfig: {
    description: 'Run a lookup.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' }
      },
      required: ['query'],
      additionalProperties: false
    }
  }
}

/**
 * Supply a configured target even when the test profile has no model connection.
 */
function useAgentModel(provider = LLMProviders.OpenAI, model = 'test-model'): void {
  const state = CONFIG_STATE.getModelState()

  vi.spyOn(state, 'getAgentTarget').mockReturnValue({
    ...state.getAgentTarget(),
    provider,
    model
  })
}

function createCatalog(): AgentToolCatalog {
  return {
    tools: [
      {
        type: 'function',
        function: {
          name: CALLABLE_TOOL_NAME,
          description: callable.functionConfig.description,
          parameters: callable.functionConfig.parameters
        }
      }
    ],
    functionsByToolName: new Map([[CALLABLE_TOOL_NAME, callable]]),
    availableToolkitsById: new Map(),
    loadedToolkitIds: new Set(['test']),
    loadedToolNames: new Set(['test.lookup']),
    loadedProgressiveGuidance: new Map()
  }
}

function toolCall(
  id: string,
  name: string,
  args: Record<string, unknown>
): OpenAIToolCall {
  return {
    id,
    type: 'function',
    function: {
      name,
      arguments: JSON.stringify(args)
    }
  }
}

// Exercise review without filling each transcript with unrelated tool calls.
async function runLongAgentTurn(params: AgentLoopParams): ReturnType<typeof runAgentLoopWithCompletionReview> {
  const threshold = vi.spyOn(agentConstants, 'AGENT_ANSWER_REVIEW_TOOL_ROUNDS', 'get').mockReturnValue(0)

  try {
    return await runAgentLoopWithCompletionReview(params)
  } finally {
    threshold.mockRestore()
  }
}

// Protocol fixtures accept any review that the loop requests.
function runAgentLoop(params: AgentLoopParams): ReturnType<typeof runAgentLoopWithCompletionReview> {
  return runAgentLoopWithCompletionReview({
    ...params,
    callModel: (messages, tools, options, state) => options.isCompletionReview
      ? Promise.resolve({ textContent: JSON.stringify({ status: 'complete', reason: 'The fixture task is complete.' }) })
      : params.callModel(messages, tools, options, state)
  })
}

describe('continuous agent loop', () => {
  it.each([
    ['computer_use.cua.observe', false],
    ['browser_use.browser-use.run', false],
    ['computer_use.cua.observe', true],
    ['browser_use.browser-use.run', true]
  ] as const)('bounds repeated refusals across %s reads with changing evidence=%s', async (reader, changed) => {
    const catalog = createCatalog()
    const [toolkitId, toolId, functionName] = reader.split('.') as [string, string, string]
    const readName = [toolkitId, toolId, functionName].join('__')
    const writeName = [toolkitId, toolId, 'act'].join('__')
    const base = {
      ...callable, toolkitId, toolId,
      functionConfig: { ...callable.functionConfig, deduplicate_calls: false }
    }
    catalog.loadedToolkitIds.add(toolkitId)
    catalog.functionsByToolName.set(readName, { ...base, functionName, qualifiedName: reader })
    catalog.functionsByToolName.set(writeName, {
      ...base, functionName: 'act', qualifiedName: [toolkitId, toolId, 'act'].join('.')
    })
    let attempts = 0
    let reads = 0
    const result = await runAgentLoop({
      catalog, transcript: [{ role: 'user', content: 'Apply the selected setting.' }],
      loadAgentSkill: async () => null,
      callModel: async (_messages, _tools, options) => {
        if (options.isFinalizationAttempt) return { textContent: 'The setting is still blocked.' }
        if (attempts === 6) return { textContent: 'Stopped at the fixture limit.' }
        const read = attempts === reads
        return { toolCalls: [toolCall(String(attempts + reads), read ? readName : writeName, {
          query: read ? 'status' : 'apply'
        })] }
      },
      executeFunction: async (fn, requestedToolInput) => {
        if (fn.functionName === 'act') {
          attempts++
          throw new Error('Action refused')
        }
        reads++
        const text = changed ? String(reads) : 'Waiting'
        const result = functionName === 'run' ? { stdout: text } : {
          pid: 7, window_id: 8, snapshot_id: String(reads), tree_markdown: text
        }
        return { execution: {
          function: reader, requestedToolInput, status: 'success',
          observation: JSON.stringify({ data: { output: { result } } })
        } }
      }
    })
    expect(attempts).toBe(changed ? 6 : 4)
    expect(result.answer).toContain(changed ? 'fixture limit' : 'still blocked')
  })

  it('bounds missing window targets even as fresh snapshots replace element handles', async () => {
    const catalog = createCatalog()
    const prefix = 'computer_use__cua__'
    for (const functionName of ['observe', 'click']) {
      catalog.functionsByToolName.set(prefix + functionName, {
        toolkitId: 'computer_use', toolId: 'cua', functionName, qualifiedName: 'computer_use.cua.' + functionName,
        functionConfig: { description: 'Control a window.', deduplicate_calls: false, parameters: { type: 'object' } }
      })
    }
    let reads = 0
    let calls = 0
    const result = await runAgentLoop({
      catalog, transcript: [{ role: 'user', content: 'Pick the active document.' }],
      loadAgentSkill: async () => null,
      callModel: async (_messages, _tools, options) => {
        if (options.isFinalizationAttempt) return { textContent: 'No selection was made.' }
        if (reads === 6) return { textContent: 'Fixture limit.' }
        const read = calls++ % 2 === 0
        return { toolCalls: [toolCall(String(calls), prefix + (read ? 'observe' : 'click'),
          read ? {} : { element_token: 'snapshot' + reads + ':1' })] }
      },
      executeFunction: async (fn, requestedToolInput) => {
        expect(fn.functionName).toBe('observe')
        const result = { pid: 7, window_id: 8, snapshot_id: 'snapshot' + ++reads, tree_markdown: '[1] Document' }
        return { execution: { function: fn.qualifiedName, requestedToolInput, status: 'success',
          observation: JSON.stringify({ data: { output: { result } } }) } }
      }
    })
    expect(result.answer).toBe('No selection was made.')
    expect(result.executionHistory.map(({ function: name }) => name)).toEqual(Array(3).fill('computer_use.cua.observe'))
  })

  it('settles repeated rejected reads and synthesizes without replaying completed work', async () => {
    const executeFunction = vi.fn(async () => ({ execution: {
      function: callable.qualifiedName, status: 'success', observation: 'Already inspected.',
      requestedToolInput: JSON.stringify({ query: 'same' })
    } }))
    let calls = 0
    const result = await runAgentLoop({
      transcript: [{ role: 'user', content: 'Use the inspected result.' }],
      catalog: createCatalog(), executeFunction, loadAgentSkill: async () => null,
      callModel: async (messages, _tools, options) => {
        calls += 1
        if (options.isFinalizationAttempt) {
          expect(messages.some((message) => message.content.includes('Repeated unsuccessful operation'))).toBe(true)
          return { textContent: 'The inspected result is available; no write was performed.' }
        }
        return { toolCalls: [toolCall(`repeat-${calls}`, CALLABLE_TOOL_NAME, {
          [AGENT_TOOL_CALL_TITLE_ARGUMENT_NAME]: `Inspection ${calls}`, query: 'same'
        })] }
      }
    })

    expect(calls).toBe(6)
    expect(executeFunction).toHaveBeenCalledOnce()
    expect(result.executionHistory).toHaveLength(1)
    expect(result.transcript.filter((message) => message.role === 'tool')).toHaveLength(5)
    expect(result.answer).toContain('no write was performed')
  })

  it.each([false, true])('bounds overlapping reads and allows a corrected write when offered: %s', async (correctsCall) => {
    const outputLogPath = '/tmp/tool-output.log'
    const reader: AgentCallableFunction = {
      ...callable,
      qualifiedName: 'test.lookup.readArtifact',
      functionName: 'readArtifact',
      functionConfig: {
        description: 'Read an artifact range.',
        read_only: true,
        parameters: {
          type: 'object',
          properties: {
            outputLogPath: { type: 'string' },
            options: { type: 'object' }
          },
          required: ['outputLogPath']
        }
      }
    }
    const writer: AgentCallableFunction = {
      ...callable,
      qualifiedName: 'test.lookup.write',
      functionName: 'write',
      functionConfig: { ...callable.functionConfig, description: 'Write the result.' }
    }
    const readName = 'test__lookup__readArtifact'
    const writeName = 'test__lookup__write'
    const catalog = createCatalog()
    catalog.functionsByToolName = new Map([[readName, reader], [writeName, writer]])
    catalog.tools = [...catalog.functionsByToolName].map(([name, entry]) => ({
      type: 'function',
      function: {
        name,
        description: entry.functionConfig.description,
        parameters: entry.functionConfig.parameters
      }
    }))
    const executeFunction = vi.fn(async (entry: AgentCallableFunction, input: string) => ({
      execution: {
        function: entry.qualifiedName,
        status: 'success' as const,
        observation: entry === reader ? 'Artifact prefix read.' : 'Result written.',
        requestedToolInput: input
      }
    }))
    let readsEmitted = 0
    const result = await runAgentLoop({
      transcript: [{ role: 'user', content: 'Read the artifact prefix and write a summary.' }],
      catalog,
      executeFunction,
      loadAgentSkill: async () => null,
      callModel: async (_messages, _tools, options, state) => {
        if (options.isFinalizationAttempt) {
          return { textContent: 'I read the artifact. The summary is unfinished.' }
        }
        if (correctsCall && readsEmitted === 4) {
          if (state.executionHistory.some((entry) => entry.function === writer.qualifiedName)) {
            return { textContent: 'I wrote the summary.' }
          }

          return { toolCalls: [toolCall('write-summary', writeName, { query: 'Artifact summary' })] }
        }

        readsEmitted += 1
        return {
          toolCalls: [toolCall(`read-${readsEmitted}`, readName, {
            outputLogPath,
            options: { offset: readsEmitted, maxChars: 3_000 }
          })]
        }
      }
    })

    expect(result.transcript.some((entry) => entry.content.includes('Repeated unsuccessful operation'))).toBe(true)
    expect(executeFunction.mock.calls.map(([entry]) => entry.qualifiedName)).toEqual(
      correctsCall ? [reader.qualifiedName, writer.qualifiedName] : [reader.qualifiedName]
    )
    expect(readsEmitted).toBe(correctsCall ? 4 : 5)
    expect(result.answer).toContain(correctsCall ? 'wrote the summary' : 'summary is unfinished')
  })

  it('allows a corrected operation after repeated argument rejection', async () => {
    const executeFunction = vi.fn(async () => ({ execution: {
      function: callable.qualifiedName, status: 'success', observation: 'Corrected lookup completed.'
    } }))
    let calls = 0
    const result = await runAgentLoop({
      transcript: [{ role: 'user', content: 'Look up the value.' }],
      catalog: createCatalog(), executeFunction, loadAgentSkill: async () => null,
      callModel: async () => {
        calls += 1
        if (calls <= 3) {
          return { toolCalls: [toolCall(`invalid-${calls}`, CALLABLE_TOOL_NAME, {})] }
        }
        if (calls === 4) {
          return { toolCalls: [toolCall('corrected', CALLABLE_TOOL_NAME, { query: 'value' })] }
        }
        return { textContent: 'The corrected lookup completed.' }
      }
    })

    expect(result.intent).toBe('answer')
    expect(executeFunction).toHaveBeenCalledOnce()
    expect(result.executionHistory).toHaveLength(1)
    expect(result.transcript.some((message) => message.content.includes('Repeated unsuccessful operation'))).toBe(true)
  })

  it('recovers reasoning-only output exhaustion once without carrying the unfinished reasoning forward', async () => {
    const callModel = vi.fn()
      .mockResolvedValueOnce({ reasoning: 'Repeated private deliberation.', isTruncated: true })
      .mockResolvedValueOnce({ textContent: 'Here is the completed answer.' })
    const result = await runAgentLoop({
      transcript: [{ role: 'user', content: 'Explain this preference.' }],
      catalog: createCatalog(), callModel,
      executeFunction: vi.fn(), loadAgentSkill: async () => null
    })

    expect(callModel).toHaveBeenCalledTimes(2)
    expect(callModel.mock.calls[1]?.[2]).toMatchObject({
      isRecoveryAttempt: true, isOutputRecoveryAttempt: true,
      isStallRecoveryAttempt: true, isContextRecoveryAttempt: true
    })
    expect(JSON.stringify(result.transcript)).not.toContain('Repeated private deliberation.')
    expect(result.answer).toBe('Here is the completed answer.')
  })

  it('uses completed UI work after reasoning exhaustion even after switching tools', async () => {
    const executeFunction = vi.fn()
    const result = await runAgentLoop({
      transcript: [{ role: 'user', content: 'Summarize the selected thread.' }],
      initialExecutionHistory: [
        { function: 'computer_use.cua.observe', status: 'success', observation: 'Thread selected.' },
        { function: 'system_utilities.tool_executions.read', status: 'success', observation: 'Release approved.' }
      ],
      catalog: createCatalog(), executeFunction, loadAgentSkill: async () => null,
      callModel: async (messages, _tools, options) => {
        if (!options.isRecoveryAttempt) return { reasoning: 'Unfinished.', isTruncated: true }
        expect(messages.at(-1)?.content).toContain('without repeating completed work')
        return { textContent: 'Release approved.' }
      }
    })

    expect(result.answer).toBe('Release approved.')
    expect(executeFunction).not.toHaveBeenCalled()
  })

  it('explains function selection errors and loads the corrected schema without executing it', async () => {
    coreMocks.getFlattenedTools.mockReturnValue([{
      toolkitId: 'test', toolkitName: 'Test', toolkitDescription: 'Test discovery.',
      toolId: 'journal', toolName: 'Journal', toolDescription: 'Read and write a journal.'
    }])
    coreMocks.getToolFunctions.mockReturnValue({
      read: { description: 'Read entries.', parameters: { type: 'object', properties: {} } },
      write: { description: 'Write entries.', parameters: { type: 'object', properties: {} } }
    })
    const catalog = buildAgentToolCatalog()
    const executeFunction = vi.fn()
    let calls = 0
    await runAgentLoop({
      transcript: [{ role: 'user', content: 'Prepare the journal writer.' }],
      catalog, executeFunction, loadAgentSkill: async () => null,
      callModel: async (messages, tools) => {
        calls += 1
        if (calls === 1) {
          return { toolCalls: [toolCall('invalid-selection', AGENT_TOOLKIT_LOADER_NAME, {
            toolkit_id: 'test', tool_id: 'journal.write'
          })] }
        }
        if (calls === 2) {
          expect(messages.at(-1)?.content).toContain('"tool_id":"journal","functions":["journal.write"]')
          expect(tools.some((tool) => tool.function.name === 'test__journal__write')).toBe(false)
          return { toolCalls: [toolCall('correct-selection', AGENT_TOOLKIT_LOADER_NAME, {
            toolkit_id: 'test', tool_id: 'journal', functions: ['journal.write']
          })] }
        }
        expect(tools.some((tool) => tool.function.name === 'test__journal__write')).toBe(true)
        expect(tools.some((tool) => tool.function.name === 'test__journal__read')).toBe(false)
        return { textContent: 'The writer is ready.' }
      }
    })
    expect(executeFunction).not.toHaveBeenCalled()
  })

  it.each([
    ...[
      { keys: ['cmd', ','], settle_ms: 1_000 },
      { action: 'hotkey', keys: ['cmd', ','], settle_ms: 1_000 },
      { action: 'hotkey', parameters: { keys: ['cmd', ','] }, settle_ms: 1_000 }
    ].map((step) => ({
      target: { kind: 'window', pid: 42, window_id: 7 }, step,
      expected: { steps: [{ action: 'hotkey', parameters: { keys: ['cmd', ','], settle_ms: 1_000 } }] }
    })),
    ...[
      { action: 'click', x: 20, y: 10 },
      { action: 'click', parameters: { x: 20, y: 10 } }
    ].map((step) => ({
      target: { kind: 'window', pid: 42, window_id: 7 }, step, expected: { focus: { x: 20, y: 10 } }
    })),
    ...[
      { element_token: 's00000002:48' },
      { element_token: 's00000002:48', modifier: ['cmd'] },
      { name: 'Roadmap.pdf', count: 2 }
    ].map((parameters) => ({
      target: { kind: 'window', pid: 42, window_id: 7 },
      step: { action: 'click', ...parameters },
      expected: { steps: [{ action: 'click', parameters }] }
    })),
    { target: { kind: 'window', pid: 42, window_id: 7 },
      step: [{ key: 'return', modifiers: ['shift'] }, { text: 'Friday', settle_ms: 300 }, { key: 'tab' }],
      expected: { steps: [
        { action: 'press_key', parameters: { key: 'return', modifiers: ['shift'] } },
        { action: 'type_text', parameters: { text: 'Friday', settle_ms: 300 } },
        { key: 'tab' }
      ] } },
    { target: { kind: 'window', pid: 42, window_id: 7 },
      step: { action: 'set_value', name: 'Appearance', role: 'AXPopUpButton', value: 'Light' },
      expected: { steps: [
        { action: 'set_value', parameters: { name: 'Appearance', role: 'AXPopUpButton', value: 'Light' } }
      ] } },
    { target: { kind: 'window', pid: 42, window_id: 7 },
      step: [{ action: 'set_value', element_token: 's00000003:48', value: 'Light', settle_ms: 100 }, { key: 'tab' }],
      expected: { steps: [
        { action: 'set_value', parameters: { element_token: 's00000003:48', value: 'Light', settle_ms: 100 } },
        { key: 'tab' }
      ] } },
    { target: { kind: 'window', pid: 42, window_id: 7 },
      step: { action: 'hotkey', keys: ['cmd', ','] },
      expected: { steps: [{ action: 'hotkey', parameters: { keys: ['cmd', ','] } }] } },
    { target: { kind: 'window', pid: 42, window_id: 7 },
      step: { action: 'press_key', key: 'f', modifiers: ['cmd'] },
      expected: { steps: [{ action: 'press_key', parameters: { key: 'f', modifiers: ['cmd'] } }] } },
    { target: { kind: 'desktop', display_id: 'primary' },
      step: { action: 'click', parameters: { x: 120, y: 48 } },
      expected: { focus: { x: 120, y: 48 } } },
    {
      target: { kind: 'window', pid: 42, window_id: 7 },
      step: [{ action: 'type_text', text: 'Draft' }, { action: 'hotkey', keys: ['cmd', 's'] }],
      expected: { steps: [
        { action: 'type_text', parameters: { text: 'Draft' } },
        { action: 'hotkey', parameters: { keys: ['cmd', 's'] } }
      ] }
    },
    {
      target: { kind: 'window', pid: 42, window_id: 7 },
      step: [
        { key: 'tab' },
        { action: 'press_key', key: 'f', modifiers: ['cmd'], settle_ms: 100 },
        { action: 'type_text', parameters: { text: 'Query' }, wait_for: 'Search' }
      ],
      expected: { steps: [
        { key: 'tab' },
        { action: 'press_key', parameters: { key: 'f', modifiers: ['cmd'], settle_ms: 100 } },
        { action: 'type_text', parameters: { text: 'Query' }, wait_for: 'Search' }
      ] }
    }
  ])('normalizes Cua input $step before dispatch and transcript storage', async ({ target, step, expected }) => {
    const name = 'computer_use__cua__act'
    const catalog = createCatalog()
    catalog.functionsByToolName.set(name, {
      toolkitId: 'computer_use', toolId: 'cua', functionName: 'act', qualifiedName: 'computer_use.cua.act',
      functionConfig: { description: 'Act', parameters: { type: 'object', properties: { target: {}, steps: {}, focus: {} } } }
    })
    const call = toolCall('input', name, {
      target, steps: Array.isArray(step) ? step : [step], [AGENT_TOOL_CALL_TITLE_ARGUMENT_NAME]: 'Use control'
    })
    const executeFunction = vi.fn().mockResolvedValue({
      execution: { function: 'computer_use.cua.act', status: 'success', observation: 'Done.' }
    })
    const result = await runAgentLoop({
      transcript: [{ role: 'user', content: 'Use the selected control.' }],
      catalog, executeFunction, loadAgentSkill: async () => null,
      callModel: vi.fn().mockResolvedValueOnce({ toolCalls: [call] }).mockResolvedValue({ textContent: 'Done.' })
    })
    expect(executeFunction).toHaveBeenCalledOnce()
    expect(JSON.parse(executeFunction.mock.calls[0]![1])).toEqual({ target, ...expected })
    expect(executeFunction.mock.calls[0]![2]).toBe('Use control')
    const entry = result.transcript.find((message) => message.role === 'assistant' && message.toolCalls?.length)
    expect(entry?.role === 'assistant' && JSON.parse(entry.toolCalls![0]!.function.arguments)).toEqual({
      target, ...expected, [AGENT_TOOL_CALL_TITLE_ARGUMENT_NAME]: 'Use control'
    })
  })

  it('preserves the verification request when wrapping inline field arguments', () => {
    const target = { kind: 'window', pid: 42, window_id: 7 }
    const parameters = { name: 'Color', role: 'AXPopUpButton', value: 'Light' }
    const call = toolCall('field', 'computer_use__cua__act', {
      target, finish_if_verified: true, steps: [{ action: 'set_value', ...parameters }]
    })
    expect(JSON.parse(normalizeDesktopAction(call).function.arguments)).toEqual({
      target, finish_if_verified: true, steps: [{ action: 'set_value', parameters }]
    })
  })

  it('maps only explicit screenshot requests for exact window activation', () => {
    const name = 'computer_use__cua__bring_to_front'
    const window = { pid: 42, window_id: 7, [AGENT_TOOL_CALL_TITLE_ARGUMENT_NAME]: 'Activate' }
    const input = { ...window, include_screenshot: true }
    const normalized = normalizeDesktopAction(toolCall('activate', name, input))
    expect(JSON.parse(normalized.function.arguments)).toEqual({ ...window, capture_after: true })
    for (const args of [
      { ...input, window_id: undefined }, { ...input, pid: 0 }, { ...input, capture_after: false },
      { ...input, include_screenshot: false }, { ...input, extra: true }
    ]) {
      const call = toolCall('activate', name, args)
      expect(normalizeDesktopAction(call)).toBe(call)
    }
  })

  it('leaves ambiguous or guarded Cua inputs unchanged for validation', () => {
    const target = { kind: 'desktop', display_id: 'primary' }
    const point = { x: 10, y: 20 }
    const click = { action: 'click', parameters: point }
    const key = { action: 'press_key', key: 'f' }
    const window = { kind: 'window', pid: 42, window_id: 7 }
    for (const input of [
      { steps: [click] },
      { target, steps: [{ action: 'click', element_token: 's00000002:48' }] },
      { target: window, steps: [{ action: 'click', name: 'Next', count: 2, modifier: ['cmd'] }] },
      { target: window, steps: [{ action: 'click', name: 'Next', modifier: 'cmd' }] },
      { target: window, steps: [{ key: 'f', modifiers: ['cmd'], text: 'different' }, { key: 'tab' }] },
      { target: window, steps: [{ action: 'click', name: 'Next', element_token: 's00000002:48' }] },
      { target: window, steps: [{ action: 'click', element_token: 's00000002:48', expect: 'Done' }] },
      { target: window, steps: [{ action: 'click', element_token: 's00000002:48', ...point }] },
      { target: window, steps: [{ action: 'set_value', element_token: 's00000002:48', value: 'Light', target }] },
      { target: { ...window, window_id: 0 }, steps: [click] },
      { target: window, steps: [{ ...click, x: 10, y: 20 }] },
      { target: window, steps: [{ ...click, parameters: { ...point, element_token: 'view:3' } }] },
      { target: window, steps: [{ ...click, parameters: { ...point, x: -1 } }] },
      { target: window, steps: [{ ...key, expect: 'Saved' }] },
      { target: window, steps: [{ keys: ['cmd', 's'], wait_for: 'Ready', settle_ms: 100 }] },
      { target: window, steps: [{ ...key, wait_for_title: 'Editor' }] },
      { target: window, steps: [{ ...key, settle_ms: -1 }] },
      { target: window, steps: [{ ...key, settle_ms: 2_001 }] },
      { target: window, steps: [{ action: 'press_key', parameters: { key: 'f', settle_ms: 50 }, settle_ms: 100 }] },
      { target, steps: [click, key] },
      { target: window, steps: [click, { key: 'tab' }] },
      { target: window, steps: [{ text: 'Draft' }, { ...key, keys: ['cmd', 'f'] }] },
      { target: window, steps: [{ ...key, expect: 'Saved' }, { key: 'tab' }] },
      { target: window, steps: [{ ...key, parameters: { key: 'g' } }, { key: 'tab' }] },
      { target: window, steps: [{ ...key, target }, { key: 'tab' }] },
      { target: window, steps: [key, key], focus: point },
      { target, steps: [click], focus: point },
      { target, steps: [{ ...click, expect: 'Done' }] },
      { target, steps: [{ ...click, parameters: { ...point, count: 2 } }] },
      { target, steps: [{ ...click, parameters: { x: 10, y: '20' } }] },
      { target: window, steps: [{ ...key, parameters: { key: 'g' } }] },
      { target: window, steps: [{ ...key, modifiers: 'cmd' }] },
      { target: window, steps: [{ action: 'hotkey', keys: ['cmd'] }] },
      { target: window, steps: [{ action: 'hotkey', keys: ['cmd', 'w'], key: 'x' }] },
      { target: window, steps: [{ ...key, text: 'different' }] }
    ]) {
      const call = toolCall('mixed', 'computer_use__cua__act', input)
      expect(normalizeDesktopAction(call)).toBe(call)
    }
  })

  it.each([
    ['computer_use.cua.list_windows', true],
    ['computer_use.cua.act', false],
    ['cua.list_windows', false]
  ] as const)('loads only a matching qualified UI selector (%s)', async (selection, accepted) => {
    coreMocks.getFlattenedTools.mockReturnValue([{
      toolkitId: 'computer_use', toolkitName: 'Computer', toolkitDescription: 'UI tools.',
      toolId: 'cua', toolName: 'Cua', toolDescription: 'Desktop.'
    }])
    coreMocks.getToolFunctions.mockReturnValue({
      list_windows: { description: 'List windows.', parameters: { type: 'object', properties: {} } },
      act: { description: 'Act.', parameters: { type: 'object', properties: {} } }
    })
    const catalog = buildAgentToolCatalog()
    const executeFunction = vi.fn()
    await runAgentLoop({
      transcript: [{ role: 'user', content: 'Prepare window discovery.' }],
      catalog, executeFunction, loadAgentSkill: async () => null,
      callModel: vi.fn().mockResolvedValueOnce({ toolCalls: [toolCall('load', AGENT_TOOLKIT_LOADER_NAME, {
        toolkit_id: 'computer_use', tool_id: 'computer_use.cua.list_windows', functions: [selection]
      })] }).mockResolvedValue({ textContent: 'Checked.' })
    })
    expect(catalog.functionsByToolName.has('computer_use__cua__list_windows')).toBe(accepted)
    expect(catalog.functionsByToolName.has('computer_use__cua__act')).toBe(false)
    expect(executeFunction).not.toHaveBeenCalled()
  })

  it('accepts bounded native presentations with safe destinations and complete, aligned data', () => {
    expect(isAuroraSpec(AURORA_PRESENTATION_SPEC)).toBe(true)
    expect(validateGeneratedSurfaces(AURORA_PRESENTATION_SPEC)).toEqual([])
    expect(isAuroraSpec(AURORA_RETIRED_RESULTS_SPEC)).toBe(true)
    expect(validateGeneratedSurfaces(AURORA_RETIRED_RESULTS_SPEC).join('\n')).toContain('retired Results widget')
    const result = AURORA_RETIRED_RESULTS_SPEC.elements['results']!
    const table = AURORA_PRESENTATION_SPEC.elements['data-table']!
    const chart = AURORA_PRESENTATION_SPEC.elements['chart']!
    const comparison = AURORA_PRESENTATION_SPEC.elements['comparison']!
    if (result.type !== 'Results' || table.type !== 'DataTable' || chart.type !== 'Chart' || comparison.type !== 'Comparison') {
      throw new Error('The presentation fixture must cover every native data widget.')
    }

    const invalid = [
      { ...result, props: { ...result.props, items: [{ id: 'link', title: 'Unsafe', url: 'javascript:alert(1)' }] } },
      { ...result, props: { ...result.props, items: [result.props.items[0], result.props.items[0]] } },
      { ...table, props: { ...table.props, rows: [{ id: 'row', values: { day: 'Monday' } }] } },
      { ...table, props: { ...table.props, rows: [{ id: 'row', values: { day: 'Monday', minutes: 20, extra: true } }] } },
      { ...table, props: { ...table.props, rows: Array.from({ length: 129 }, (_, id) => ({ id: String(id), values: { day: 'Monday', minutes: 20 } })) } },
      { ...comparison, props: { ...comparison.props, options: comparison.props.options.map((option) => ({ ...option, values: {} })) } },
      { ...chart, props: { ...chart.props, series: [{ label: 'Reading', values: [20] }] } },
      { ...chart, props: { ...chart.props, kind: 'pie', series: [{ label: 'Reading', values: [20, -35, 25, 45] }] } }
    ]
    for (const node of invalid) {
      expect(isAuroraSpec({ root: 'view', elements: { view: node } })).toBe(false)
    }
  })

  it.each([
    { css: '.panel{color:#abcdef}', html: '<div class="panel"></div>', issue: 'color tokens' },
    { css: '.panel{background:rebeccapurple}', html: '<div class="panel"></div>', issue: 'color tokens' },
    { css: '.panel{border:1px solid rgb(20,30,40)}', html: '<div class="panel"></div>', issue: 'color tokens' },
    { css: '.panel{color:var(--color-primary)}', html: '<div class="panel"></div>', issue: 'Unknown Aurora token' },
    { css: '.panel{border-radius:var(--radius-lg)}', html: '<div class="panel"></div>', issue: 'Unknown Aurora token' },
    { css: ':root{--color-accent:var(--color-success)}', html: '<div></div>', issue: 'Do not redefine' },
    { css: '.panel{color:var(--color-text)!important}', html: '<div class="panel"></div>', issue: 'Remove !important' },
    { css: '.action{padding:var(--space-sm)}', html: '<button class="action">Continue</button>', issue: 'Do not restyle control' },
    { css: '', html: '<button style="border-radius:12px">Continue</button>', issue: 'Do not restyle control' },
    { css: '', html: '<svg><circle fill="red"/></svg>', issue: 'color tokens' },
    { css: '.panel{font-family:monospace}', html: '<div class="panel"></div>', issue: 'font/line-height token' }
  ])('returns repairable design diagnostics instead of accepting an invented skin: $css $html', ({ css, html, issue }) => {
    const spec = structuredClone(AURORA_GENERATED_SPEC)
    const node = spec.elements['reading']!
    if (node.type === 'Generated') {
      node.props.css = css
      node.props.html = html
    }
    expect(validateGeneratedSurfaces(spec).join('\n')).toContain(issue)
  })

  it('accepts custom geometry, semantic paints, native controls and responsive token-based typography', () => {
    const spec = structuredClone(AURORA_GENERATED_SPEC)
    const node = spec.elements['reading']!
    if (node.type === 'Generated') {
      node.props.html = '<div class="panel"><button data-variant="primary">Continue</button><svg><defs><mask id="coverage"><rect fill="white" style="stroke:black"/></mask></defs><circle fill="var(--color-accent)"/></svg></div>'
      node.props.css = '.panel{--progress:45%;width:min(100%,720px);color:var(--color-text);font-size:var(--font-size-md);border-radius:var(--border-radius-lg);background:linear-gradient(90deg,var(--color-accent-soft),transparent)}button{margin-top:var(--space-sm)}'
    }
    expect(validateGeneratedSurfaces(spec)).toEqual([])
  })
  it('returns generated source diagnostics without executing code and publishes only repaired source', async () => {
    coreMocks.getFlattenedTools.mockReturnValue([])
    const onPresentUI = vi.fn().mockResolvedValue('surface-one')
    const invalid = structuredClone(AURORA_GENERATED_SPEC)
    const node = invalid.elements['reading']!
    if (node.type === 'Generated') {
      node.props.javascript = 'const broken = ;'
    }
    const callModel = vi.fn()
      .mockResolvedValueOnce({ toolCalls: [toolCall('load', 'load_ui', {})] })
      .mockResolvedValueOnce({ toolCalls: [toolCall('check', 'preview_ui', { spec: invalid })] })
      .mockImplementationOnce(async (messages: AgentToolTranscriptMessage[]) => {
        expect(JSON.parse(messages.at(-1)!.content)).toMatchObject({ valid: false, browserRendered: false })
        expect(onPresentUI).not.toHaveBeenCalled()
        return { toolCalls: [toolCall('publish-broken', 'present_ui', { spec: invalid })] }
      })
      .mockImplementationOnce(async (messages: AgentToolTranscriptMessage[]) => {
        expect(messages.at(-1)!.content).toContain('Visual answer rejected')
        expect(onPresentUI).not.toHaveBeenCalled()
        return { toolCalls: [toolCall('check-fixed', 'preview_ui', { spec: AURORA_GENERATED_SPEC })] }
      })
      .mockImplementationOnce(async (messages: AgentToolTranscriptMessage[]) => {
        expect(JSON.parse(messages.at(-1)!.content)).toMatchObject({ valid: true, browserRendered: false })
        return { toolCalls: [toolCall('publish', 'present_ui', { preview_id: JSON.parse(messages.at(-1)!.content).preview_id })] }
      })
      .mockResolvedValueOnce({ textContent: 'Here is your reading time, with room to explore a goal.' })
    const result = await runAgentLoop({ transcript: [], catalog: buildAgentToolCatalog(), callModel,
      onPresentUI, executeFunction: vi.fn(), loadAgentSkill: async () => null })
    expect(result.intent).toBe('answer')
    expect(onPresentUI).toHaveBeenCalledExactlyOnceWith(AURORA_GENERATED_SPEC, 'answer', undefined)
    const restored = buildAgentToolCatalog(undefined, [], true, [], [], {
      toolOrder: ['load_ui', 'preview_ui', 'present_ui', AGENT_CLARIFICATION_TOOL_NAME], planTracking: false
    })
    expect(restored.tools.map((tool) => tool.function.name)).toEqual(expect.arrayContaining(['present_ui', 'preview_ui']))
  })
  it('upgrades visual capabilities when custom source is useful without downgrading an active workflow', async () => {
    coreMocks.getFlattenedTools.mockReturnValue([])
    const onPresentUI = vi.fn().mockResolvedValue('surface-one')
    let generatedContracts: string
    const callModel = vi.fn()
      .mockResolvedValueOnce({ toolCalls: [toolCall('native', 'load_ui', { mode: AuroraMode.Native })] })
      .mockImplementationOnce(async (messages, tools) => {
        expect(messages.at(-1).content).not.toContain('Runtime globals: Aurora')
        expect(JSON.stringify(tools)).not.toContain('"Generated"')
        return { toolCalls: [toolCall('bespoke', 'present_ui', { spec: AURORA_GENERATED_SPEC })] }
      })
      .mockImplementationOnce(async (messages) => {
        expect(messages.at(-1).content).toContain('mode generated')
        expect(onPresentUI).not.toHaveBeenCalled()
        return { toolCalls: [toolCall('generated', 'load_ui', { mode: AuroraMode.Generated })] }
      })
      .mockImplementationOnce(async (messages, tools) => {
        expect(messages.at(-1).content).toContain('Runtime globals: Aurora')
        expect(messages.at(-1).content).not.toContain('Do not repeat the spec')
        generatedContracts = JSON.stringify(tools)
        return { toolCalls: [toolCall('inputs', 'load_ui', { mode: AuroraMode.Input })] }
      })
      .mockImplementationOnce(async (messages, tools) => {
        expect(JSON.stringify(tools)).toBe(generatedContracts)
        expect(messages.at(-1).content).toContain('already loaded')
        expect(messages.at(-1).content).not.toContain('Runtime globals: Aurora')
        return { toolCalls: [toolCall('check', 'preview_ui', { spec: AURORA_GENERATED_SPEC })] }
      })
      .mockImplementationOnce(async (messages) => ({ toolCalls: [toolCall('publish', 'present_ui', {
        preview_id: JSON.parse(messages.at(-1).content).preview_id
      })] }))
      .mockResolvedValueOnce({ textContent: 'You can explore the goal in the chart.' })
    const result = await runAgentLoop({ transcript: [], catalog: buildAgentToolCatalog(), callModel,
      onPresentUI, executeFunction: vi.fn(), loadAgentSkill: async () => null })
    expect(result.intent).toBe('answer')
    expect(onPresentUI).toHaveBeenCalledExactlyOnceWith(AURORA_GENERATED_SPEC, 'answer', undefined)
  })

  it('loads native UI on demand and publishes an approved clarification only after review', async () => {
    coreMocks.getFlattenedTools.mockReturnValue([])
    const catalog = buildAgentToolCatalog()
    const onPresentUI = vi.fn().mockResolvedValue('surface-one')
    let reviewed = false
    let calls = 0
    const result = await runAgentLoopWithCompletionReview({
      transcript: [{ role: 'user', content: 'Ask me to choose how to start.' }],
      catalog, onPresentUI, executeFunction: vi.fn(), loadAgentSkill: async () => null,
      callModel: async (messages, tools, options) => {
        if (options.isCompletionReview) {
          expect(onPresentUI).not.toHaveBeenCalled()
          reviewed = true
          return { textContent: JSON.stringify({ status: 'complete', reason: 'The owner must choose.' }) }
        }
        calls += 1
        if (calls === 1) {
          expect(tools.some((tool) => tool.function.name === 'present_ui')).toBe(false)
          return { toolCalls: [toolCall('load', 'load_ui', { mode: AuroraMode.Native })] }
        }
        expect(tools.some((tool) => tool.function.name === 'present_ui')).toBe(true)
        expect(JSON.stringify(tools)).not.toContain('"Generated"')
        const presentation = tools.find((tool) => tool.function.name === 'present_ui')!
        expect(presentation.function.parameters.properties).not.toHaveProperty('spec')
        expect(presentation.function.parameters.required).toContain('preview_id')
        const clarification = tools.find((tool) => tool.function.name === AGENT_CLARIFICATION_TOOL_NAME)!
        expect(clarification.function.parameters.properties).not.toHaveProperty('ui')
        expect(clarification.function.parameters.properties).toHaveProperty('preview_id')
        if (calls === 2) {
          return { toolCalls: [toolCall('stale-question', AGENT_CLARIFICATION_TOOL_NAME, {
            question: 'How would you like to start?', preview_id: 'expired-preview'
          })] }
        }
        if (calls === 3) {
          expect(messages.at(-1)!.content).toContain('preview is unavailable')
          expect(onPresentUI).not.toHaveBeenCalled()
          return { toolCalls: [toolCall('check-question', 'preview_ui', { spec: AURORA_CHOICE_SPEC })] }
        }
        return { toolCalls: [toolCall('ask', AGENT_CLARIFICATION_TOOL_NAME, {
          question: 'How would you like to start?', preview_id: JSON.parse(messages.at(-1)!.content).preview_id
        })] }
      }
    })
    expect(reviewed).toBe(true)
    expect(result.intent).toBe('clarification')
    expect(onPresentUI).toHaveBeenCalledExactlyOnceWith(AURORA_CHOICE_SPEC, 'clarification')
  })

  it('restores visual capabilities and guidance without restoring turn-local previews', async () => {
    coreMocks.getFlattenedTools.mockReturnValue([])
    const catalog = buildAgentToolCatalog(undefined, [], true, [], [], {
      toolOrder: ['load_ui', 'preview_ui', 'present_ui', AGENT_CLARIFICATION_TOOL_NAME],
      planTracking: false, auroraMode: AuroraMode.Generated
    })
    const onPresentUI = vi.fn().mockResolvedValue('surface-one')
    const callModel = vi.fn()
      .mockResolvedValueOnce({ toolCalls: [toolCall('load', 'load_ui', { mode: AuroraMode.Generated })] })
      .mockImplementationOnce(async (messages: AgentToolTranscriptMessage[]) => {
        expect(messages.at(-1)!.content).toContain('Runtime globals: Aurora')
        return { toolCalls: [toolCall('stale', 'present_ui', { preview_id: 'expired-preview' })] }
      })
      .mockImplementationOnce(async (messages: AgentToolTranscriptMessage[]) => {
        expect(messages.at(-1)!.content).toContain('preview is unavailable')
        expect(onPresentUI).not.toHaveBeenCalled()
        return { toolCalls: [toolCall('check', 'preview_ui', { spec: AURORA_GENERATED_SPEC })] }
      })
      .mockImplementationOnce(async (messages: AgentToolTranscriptMessage[]) => ({
        toolCalls: [toolCall('publish', 'present_ui', { preview_id: JSON.parse(messages.at(-1)!.content).preview_id })]
      }))
      .mockResolvedValueOnce({ textContent: 'Your chart is ready to explore.' })
    const result = await runAgentLoop({ transcript: [], catalog, callModel,
      onPresentUI, executeFunction: vi.fn(), loadAgentSkill: async () => null })

    expect(result.intent).toBe('answer')
    expect(onPresentUI).toHaveBeenCalledExactlyOnceWith(AURORA_GENERATED_SPEC, 'answer', undefined)
  })

  it('reports actionable native schema errors so a required form can be repaired before clarification', async () => {
    coreMocks.getFlattenedTools.mockReturnValue([])
    const onPresentUI = vi.fn().mockResolvedValue('surface-one')
    const callModel = vi.fn()
      .mockResolvedValueOnce({ toolCalls: [toolCall('load', 'load_ui', {})] })
      .mockResolvedValueOnce({ toolCalls: [toolCall('ask', AGENT_CLARIFICATION_TOOL_NAME, {
        question: 'What are the project details?',
        ui: { root: 'form', elements: { form: { type: 'Form', props: {
          fields: [{ name: 'name', label: 'Project name', type: 'text' }], submitLabel: 'Save'
        } } } }
      })] })
      .mockImplementationOnce(async (messages: AgentToolTranscriptMessage[]) => {
        expect(messages.at(-1)?.content).toContain('/elements/form/props/title: Required property')
        expect(messages.at(-1)?.content).toContain('/elements/form/props/submitLabel: Unexpected property')
        expect(onPresentUI).not.toHaveBeenCalled()
        return { toolCalls: [toolCall('repair', AGENT_CLARIFICATION_TOOL_NAME, {
          question: 'What are the project details?', ui: AURORA_FORM_SPEC
        })] }
      })
    const result = await runAgentLoop({ transcript: [], catalog: buildAgentToolCatalog(), callModel,
      onPresentUI, executeFunction: vi.fn(), loadAgentSkill: async () => null })
    expect(result.intent).toBe('clarification')
    expect(onPresentUI).toHaveBeenCalledExactlyOnceWith(AURORA_FORM_SPEC, 'clarification')
  })

  it('reviews a native yes/no question without loading a visual toolkit first', async () => {
    coreMocks.getFlattenedTools.mockReturnValue([])
    const onPresentUI = vi.fn().mockResolvedValue('confirmation')
    const callModel = vi.fn()
      .mockResolvedValueOnce({ toolCalls: [toolCall('ask', AGENT_CLARIFICATION_TOOL_NAME, {
        question: 'May I save the draft?', confirmation: true
      })] })
      .mockImplementationOnce(async (_messages, tools, options) => {
        expect(tools).toEqual([])
        expect(options.completionReviewIntent).toBe('clarification')
        expect(onPresentUI).not.toHaveBeenCalled()

        return { textContent: JSON.stringify({ status: 'complete', reason: 'The owner requires approval.' }) }
      })
    const result = await runAgentLoopWithCompletionReview({
      transcript: [{ role: 'user', content: 'Ask me before saving the draft.' }],
      catalog: buildAgentToolCatalog(), callModel, onPresentUI,
      executeFunction: vi.fn(), loadAgentSkill: async () => null
    })

    expect(result.intent).toBe('clarification')
    expect(callModel).toHaveBeenCalledTimes(2)
    expect(onPresentUI).toHaveBeenCalledExactlyOnceWith({
      root: 'input', elements: { input: { type: 'BooleanChoice', props: { title: 'May I save the draft?' } } }
    }, 'clarification')
  })

  it.each([
    { type: 'BooleanChoice', props: { title: 'Keep this idea?' } },
    AURORA_CHOICE_SPEC.elements['choice']!,
    { type: 'Choice', props: { title: 'Which ideas?', multiple: true, options: [
      { value: 'garden', label: 'A garden' }, { value: 'drawing', label: 'A drawing' }
    ] } },
    AURORA_FORM_SPEC.elements['project']!
  ])('loads only input contracts for a required $type clarification', async (input) => {
    coreMocks.getFlattenedTools.mockReturnValue([])
    const onPresentUI = vi.fn().mockResolvedValue('surface-one')
    const catalog = buildAgentToolCatalog()
    const callModel = vi.fn()
      .mockImplementationOnce(async (_messages, tools) => {
        const clarification = tools.find((tool: OpenAITool) => tool.function.name === AGENT_CLARIFICATION_TOOL_NAME)!
        expect(clarification.function.parameters.properties).not.toHaveProperty('input')
        return { toolCalls: [toolCall('load', 'load_ui', { mode: AuroraMode.Input })] }
      })
      .mockImplementationOnce(async (messages, tools) => {
        expect(messages.at(-1).content).not.toContain('Runtime globals: Aurora')
        expect(tools.some((tool: OpenAITool) => tool.function.name === 'present_ui')).toBe(false)
        return { toolCalls: [toolCall('ask', AGENT_CLARIFICATION_TOOL_NAME, {
          question: 'What would you like?', input
        })] }
      })
    const result = await runAgentLoop({ transcript: [], catalog, callModel,
      onPresentUI, executeFunction: vi.fn(), loadAgentSkill: async () => null })
    expect(callModel).toHaveBeenCalledTimes(2)
    expect(result.intent).toBe('clarification')
    expect(onPresentUI).toHaveBeenCalledExactlyOnceWith({ root: 'input', elements: { input } }, 'clarification')
    const restored = buildAgentToolCatalog(undefined, [], true, [], [], {
      toolOrder: catalog.tools.map((tool) => tool.function.name), planTracking: false, auroraMode: catalog.auroraMode!
    })
    const resumedModel = vi.fn().mockImplementation(async (_messages, tools) => {
      const clarification = tools.find((tool: OpenAITool) => tool.function.name === AGENT_CLARIFICATION_TOOL_NAME)!
      expect(clarification.function.parameters.properties).toHaveProperty('input')
      expect(clarification.function.parameters.properties).not.toHaveProperty('ui')
      expect(clarification.function.parameters.properties).not.toHaveProperty('preview_id')
      return { textContent: 'Thank you, I have what I need.' }
    })
    await runAgentLoop({ transcript: result.transcript, catalog: restored, callModel: resumedModel,
      onPresentUI, executeFunction: vi.fn(), loadAgentSkill: async () => null })
    expect(resumedModel).toHaveBeenCalledOnce()
  })

  it('rejects invalid or competing clarification input instead of silently dropping its widget', async () => {
    coreMocks.getFlattenedTools.mockReturnValue([])
    const onPresentUI = vi.fn()
    const callModel = vi.fn()
      .mockResolvedValueOnce({ toolCalls: [toolCall('load', 'load_ui', { mode: AuroraMode.Input })] })
      .mockResolvedValueOnce({ toolCalls: [toolCall('invalid', AGENT_CLARIFICATION_TOOL_NAME, {
        question: 'Choose a pace.', input: { type: 'Choice', props: { title: 'Pace', options: [] } }
      })] })
      .mockImplementationOnce(async (messages: AgentToolTranscriptMessage[]) => {
        expect(messages.at(-1)?.content).toContain('Clarification input rejected')
        return { toolCalls: [toolCall('competing', AGENT_CLARIFICATION_TOOL_NAME, {
          question: 'Choose a pace.', input: AURORA_CHOICE_SPEC.elements['choice'], ui: AURORA_CHOICE_SPEC
        })] }
      })
      .mockImplementationOnce(async (messages: AgentToolTranscriptMessage[]) => {
        expect(messages.at(-1)?.content).toContain('provide input or one composed visual, not both')
        return { toolCalls: [toolCall('open', AGENT_CLARIFICATION_TOOL_NAME, { question: 'What do you have in mind?' })] }
      })
    const result = await runAgentLoop({ transcript: [], catalog: buildAgentToolCatalog(), callModel,
      onPresentUI, executeFunction: vi.fn(), loadAgentSkill: async () => null })
    expect(result.intent).toBe('clarification')
    expect(onPresentUI).not.toHaveBeenCalled()
  })

  it.each([
    { root: 'script', elements: { script: { type: 'script', props: { src: 'https://example.com/script.js' } } } },
    { root: 'text', elements: { text: { type: 'Text', props: { text: { $expr: 'window.location' } } } } },
    { root: 'text', elements: { text: { type: 'Text', props: { text: 'A note' }, events: { press: { action: 'execute' } } } } },
    { root: 'layout', elements: { layout: { type: 'Stack', props: {}, children: ['layout'] } } }
  ])('returns invalid UI as a repairable observation without rendering executable content: $root', async (spec) => {
    coreMocks.getFlattenedTools.mockReturnValue([])
    const onPresentUI = vi.fn()
    const callModel = vi.fn()
      .mockResolvedValueOnce({ toolCalls: [toolCall('load', 'load_ui', {})] })
      .mockResolvedValueOnce({ toolCalls: [toolCall('unsafe', 'present_ui', {
        spec
      })] })
      .mockImplementationOnce(async (messages: AgentToolTranscriptMessage[]) => {
        expect(messages.at(-1)?.content).toContain('Visual answer rejected')
        return { textContent: 'Here is an ordinary text answer.' }
      })
    const result = await runAgentLoop({ transcript: [], catalog: buildAgentToolCatalog(), callModel,
      onPresentUI, executeFunction: vi.fn(), loadAgentSkill: async () => null })
    expect(onPresentUI).not.toHaveBeenCalled()
    expect(result.intent).toBe('answer')
  })

  it.each([undefined, 'The account has no credits. Top up to continue.'])(
    'retains provider failure facts for the owner and the resumed agent (reason: %s)', async (providerErrorReason) => {
      const diagnostics = {
        providerEventCount: 2, providerCompleted: false, elapsedMs: 20_000,
        responseId: 'response-1', requestAcceptedMs: 100,
        lastProviderEvent: 'tool.running', providerIdleMs: 10_000,
        providerErrorReason,
        failureSummary: 'The provider accepted the request, but no completed response was confirmed.'
      }
      const result = await runAgentLoop({
        transcript: [{ role: 'user', content: 'Finish the authorized task.' }],
        catalog: createCatalog(), executeFunction: vi.fn(), loadAgentSkill: async () => null,
        callModel: vi.fn().mockRejectedValue(new AgentModelProviderError(
          'Provider interrupted', false, CompletionFailureKind.Provider, diagnostics
        ))
      })

      expect(result.intent).toBe('error')
      expect(result.answer.split('\n\n')[0]).toBe(providerErrorReason ?? diagnostics.failureSummary)
      expect(result.answer).toContain('progress is saved in this session')
      expect(result.transcript.at(-1)).toMatchObject({
        role: 'user', runtimeContext: { providerFailure: diagnostics }
      })
    }
  )

  it.each([
    { recovers: true, retryReason: ProviderRetryReason.ReasoningTimeout, reasoningOnly: true },
    { recovers: false, retryReason: ProviderRetryReason.ReasoningTimeout, reasoningOnly: true },
    { recovers: true, retryReason: ProviderRetryReason.Exhausted, reasoningOnly: true },
    { recovers: false, retryReason: ProviderRetryReason.Exhausted, reasoningOnly: true },
    { recovers: true, retryReason: ProviderRetryReason.Output, reasoningOnly: false },
    { recovers: false, retryReason: ProviderRetryReason.Output, reasoningOnly: false }
  ])('bounds $retryReason recovery at the iteration limit while preserving completed actions (recovers: $recovers)', async ({ recovers, retryReason, reasoningOnly }) => {
    const timeout = new AgentModelResponseTimeoutError({
      providerEventCount: 3, providerCompleted: false, elapsedMs: 90_000,
      reasoningOnly, replaySafe: true, retryReason
    })
    const executeFunction = vi.fn().mockResolvedValue({
      execution: { function: callable.qualifiedName, status: 'success', observation: 'Receipt saved: release-42.' }
    })
    const checkpoints: unknown[] = []
    const onCheckpoint = vi.fn((state) => {
      checkpoints.push(structuredClone(state))
    })
    const callModel = vi.fn()
      .mockResolvedValueOnce({ toolCalls: [toolCall('save-receipt', CALLABLE_TOOL_NAME, { query: 'release' })] })
      .mockRejectedValueOnce(timeout)
      .mockImplementationOnce(async (messages, _tools, options) => {
        expect(options.isContextRecoveryAttempt).toBeFalsy()
        expect(messages.some((message: AgentToolTranscriptMessage) => message.content.includes('release-42'))).toBe(true)
        expect(onCheckpoint).toHaveBeenCalledOnce()
        if (!recovers) {
          throw timeout
        }

        return { textContent: 'Receipt saved: release-42.' }
      })
      .mockResolvedValueOnce({ textContent: JSON.stringify({ status: 'complete', reason: 'The receipt is verified.' }) })

    const result = await runLongAgentTurn({
      transcript: [{ role: 'user', content: 'Save the release receipt.' }], catalog: createCatalog(),
      callModel, executeFunction, onCheckpoint, loadAgentSkill: async () => null,
      maxIterations: recovers ? 3 : 2
    })

    expect(result.intent).toBe(recovers ? 'answer' : 'error')
    expect(callModel).toHaveBeenCalledTimes(recovers ? 4 : 3)
    expect(executeFunction).toHaveBeenCalledOnce()
    expect(result.executionHistory).toHaveLength(1)
    expect(result.executionHistory[0]?.observation).toContain('release-42')
    expect(checkpoints[0]).toMatchObject({
      transcript: expect.arrayContaining([expect.objectContaining({ role: 'tool', content: 'Receipt saved: release-42.' })])
    })
  })

  it('recovers from later and consecutive stalls while retaining completed actions', async () => {
    vi.useFakeTimers()

    const timeout = new AgentModelResponseTimeoutError({
      providerEventCount: 3, providerCompleted: false, elapsedMs: 30_000,
      reasoningOnly: true, replaySafe: true, retryReason: ProviderRetryReason.ReasoningTimeout
    })
    const firstReceipt = 'Release receipt saved.'
    const secondReceipt = 'Delivery receipt saved.'
    const executeFunction = vi.fn()
      .mockResolvedValueOnce({
        execution: { function: callable.qualifiedName, status: 'success', observation: firstReceipt }
      })
      .mockResolvedValueOnce({
        execution: { function: callable.qualifiedName, status: 'success', observation: secondReceipt }
      })
    const onProgressMessage = vi.fn()
    const callModel = vi.fn()
      .mockResolvedValueOnce({
        toolCalls: [toolCall('release', CALLABLE_TOOL_NAME, { query: 'release' })]
      })
      .mockRejectedValueOnce(timeout)
      .mockResolvedValueOnce({
        toolCalls: [toolCall('delivery', CALLABLE_TOOL_NAME, { query: 'delivery' })]
      })
      .mockRejectedValueOnce(timeout)
      .mockRejectedValueOnce(timeout)
      .mockImplementationOnce(async (messages: AgentToolTranscriptMessage[]) => {
        expect(messages.filter((message) => message.role === 'tool').map((message) => message.content))
          .toEqual(expect.arrayContaining([firstReceipt, secondReceipt]))

        return { textContent: 'Both receipts are saved.' }
      })
      .mockResolvedValueOnce({ textContent: JSON.stringify({ status: 'complete', reason: 'Both receipts are verified.' }) })

    try {
      const pending = runAgentLoopWithCompletionReview({
        transcript: [{ role: 'user', content: 'Save both receipts.' }],
        catalog: createCatalog(), callModel, executeFunction, onProgressMessage,
        loadAgentSkill: async () => null, maxIterations: 5
      })

      await vi.advanceTimersByTimeAsync(0)
      expect(callModel).toHaveBeenCalledTimes(5)
      expect(onProgressMessage).toHaveBeenCalledTimes(2)
      await vi.advanceTimersToNextTimerAsync()

      const result = await pending
      expect(result.intent).toBe('answer')
      expect(result.answer).toBe('Both receipts are saved.')
      expect(executeFunction).toHaveBeenCalledTimes(2)
      expect(result.executionHistory.map((execution) => execution.observation)).toEqual([firstReceipt, secondReceipt])
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    { reasoningOnly: false, replaySafe: true, providerCompleted: false, retryReason: ProviderRetryReason.Exhausted },
    { reasoningOnly: true, replaySafe: false, providerCompleted: false, retryReason: ProviderRetryReason.Exhausted },
    { reasoningOnly: true, replaySafe: true, providerCompleted: true, retryReason: ProviderRetryReason.Exhausted },
    { reasoningOnly: false, replaySafe: false, providerCompleted: false, retryReason: ProviderRetryReason.Output },
    { reasoningOnly: false, replaySafe: true, providerCompleted: true, retryReason: ProviderRetryReason.Output },
    { reasoningOnly: false, replaySafe: true, providerCompleted: false, retryReason: ProviderRetryReason.Deadline }
  ])('does not replay a stall without safe unfinished output: %j', async (evidence) => {
    const callModel = vi.fn().mockRejectedValue(new AgentModelResponseTimeoutError({
      providerEventCount: 3, elapsedMs: 90_000,
      ...evidence
    }))
    const result = await runAgentLoopWithCompletionReview({
      transcript: [], catalog: createCatalog(), callModel,
      executeFunction: vi.fn(), loadAgentSkill: async () => null
    })

    expect(result.intent).toBe('error')
    expect(callModel).toHaveBeenCalledOnce()
  })

  it.each([
    { stop: 'cancellation', retryReason: ProviderRetryReason.Exhausted, reasoningOnly: true },
    { stop: 'deadline', retryReason: ProviderRetryReason.Exhausted, reasoningOnly: true },
    { stop: 'cancellation', retryReason: ProviderRetryReason.Output, reasoningOnly: false },
    { stop: 'deadline', retryReason: ProviderRetryReason.Output, reasoningOnly: false }
  ])('honors $stop before dispatching $retryReason recovery', async ({ stop, retryReason, reasoningOnly }) => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
    const budget = new AgentRunBudget(Date.now() + 120_000)
    const owner = new AbortController()
    const cancellation = new Error('Stopped by the owner.')
    const callModel = vi.fn().mockRejectedValue(new AgentModelResponseTimeoutError({
      providerEventCount: 3, providerCompleted: false, elapsedMs: 90_000,
      reasoningOnly, replaySafe: true, retryReason
    }))

    try {
      const pending = runAgentLoopWithCompletionReview({
        transcript: [], catalog: createCatalog(), callModel, runBudget: budget, signal: owner.signal,
        executeFunction: vi.fn(), loadAgentSkill: async () => null,
        onProgressMessage: () => {
          if (stop === 'cancellation') {
            owner.abort(cancellation)
          } else {
            clock.mockReturnValue(120_000)
          }
        }
      })

      if (stop === 'cancellation') {
        await expect(pending).rejects.toBe(cancellation)
      } else {
        expect(await pending).toMatchObject({
          intent: 'error', answer: expect.stringContaining('progress is saved')
        })
        expect(budget.isExpired).toBe(true)
      }
      expect(callModel).toHaveBeenCalledOnce()
    } finally {
      budget.dispose()
      clock.mockRestore()
    }
  })

  it.each([
    { diagnostics: {}, explanation: 'The connection to my model provider was interrupted before I could finish.' },
    {
      diagnostics: { provider: LLMProviders.OpenAI, connectionErrorCode: ProviderConnectionErrorCode.Unresponsive },
      explanation: 'My connection to OpenAI stopped responding.'
    },
    {
      diagnostics: { provider: LLMProviders.OpenAI, connectionErrorCode: ProviderConnectionErrorCode.Closing },
      explanation: 'My connection to OpenAI was interrupted.'
    },
    {
      diagnostics: { provider: LLMProviders.OpenAI, connectionErrorCode: 'ECONNREFUSED' },
      explanation: 'I could not reach OpenAI.'
    },
    {
      diagnostics: {
        provider: LLMProviders.OpenAI, connectionErrorCode: ProviderConnectionErrorCode.Unresponsive,
        retryReason: ProviderRetryReason.Exhausted, connectionRetryAttempt: 5
      },
      explanation: 'I could not reconnect to OpenAI after several attempts.'
    },
    {
      diagnostics: {
        provider: LLMProviders.OpenAI, connectionErrorCode: ProviderConnectionErrorCode.Unresponsive,
        retryReason: ProviderRetryReason.Exhausted, connectionRetryAttempt: 0
      },
      explanation: 'My connection to OpenAI stopped responding.'
    }
  ])('explains connection failures alongside saved work: $explanation', async ({ diagnostics, explanation }) => {
    const trackedSteps = [
      { label: 'Inspect originals', status: 'completed' as const },
      { label: 'Review the saved edit', status: 'in_progress' as const }
    ]
    const result = await runAgentLoopWithCompletionReview({
      transcript: [{ role: 'user', content: 'Continue.' }], catalog: createCatalog(),
      initialTrackedSteps: trackedSteps,
      callModel: async () => {
        throw new AgentModelProviderError('Connection failed', false, CompletionFailureKind.Connection, {
          ...diagnostics, providerEventCount: 0, providerCompleted: false, elapsedMs: 10_000
        })
      },
      executeFunction: vi.fn(), loadAgentSkill: async () => null
    })

    expect(result.answer).toContain(explanation)
    expect(result.answer).toContain('progress is saved')
    expect(result.answer).toContain('Inspect originals')
    expect(result.answer).toContain('Review the saved edit')
    expect(result.answer).not.toContain('local network instability')
    expect(result.trackedSteps).toEqual(trackedSteps)
  })

  it('keeps unplanned work unfinished when the provider disconnects', async () => {
    const result = await runAgentLoopWithCompletionReview({
      transcript: [{ role: 'user', content: 'Finish the authorized task.' }],
      catalog: createCatalog(),
      callModel: async () => {
        throw new AgentModelProviderError('Connection failed', false, CompletionFailureKind.Connection)
      },
      executeFunction: vi.fn(), loadAgentSkill: async () => null
    })

    expect(result.answer).toContain('Check the saved progress and continue the unfinished task')
    expect(result.answer).not.toContain('Produce the final answer')
    expect(result.intent).toBe('error')
  })

  it('drains large image collections through bounded inspection turns before resuming the task', async () => {
    const transcript: AgentToolTranscriptMessage[] = [{
      role: 'user', content: 'Compare all nine photos and choose the best.',
      files: Array.from({ length: 9 }, (_, index) => ({
        dataBase64: 'x'.repeat(3 * 1_024 * 1_024),
        mediaType: 'image/jpeg', filename: `/photos/${index}.jpg`
      }))
    }]
    const inspected: string[] = []
    const pages: number[] = []
    const checkpoints: number[] = []
    const executeFunction = vi.fn()
    const result = await runAgentLoop({
      transcript, catalog: createCatalog(), executeFunction,
      loadAgentSkill: async () => null,
      onCheckpoint: (state) => {
        checkpoints.push(state.transcript.flatMap((message) =>
          message.role === 'assistant' ? [] : message.files ?? []).length)
      },
      callModel: async (messages, _tools, options) => {
        const files = messages.flatMap((message) => message.role === 'assistant' ? [] : message.files ?? [])
        if (options.isImageInspection) {
          expect(files.reduce((bytes, file) => bytes + file.dataBase64.length, 0))
            .toBeLessThanOrEqual(12 * 1_024 * 1_024)
          const { sources } = JSON.parse(messages.at(-1)!.content).image_inspection
          pages.push(sources.length)
          inspected.push(...sources.map((source: { filename: string }) => source.filename))
          return { textContent: JSON.stringify({ observations: sources.map((source: { id: string, filename: string }) => ({
            source_id: source.id, findings: `Useful visual facts from ${source.filename}`
          })) }) }
        }

        expect(files).toHaveLength(0)
        expect(inspected).toHaveLength(9)
        expect(messages.filter((message) => message.role === 'user' &&
          message.runtimeContext?.visualInspectionBatch)).toHaveLength(3)
        return { textContent: 'The comparison is complete; photo 3 is the best fit.' }
      }
    })

    expect(result.intent).toBe('answer')
    expect(pages).toEqual([4, 4, 1])
    expect(checkpoints).toEqual([5, 1, 0])
    expect(new Set(inspected).size).toBe(9)
    expect(executeFunction).not.toHaveBeenCalled()
  })

  it('applies owner cancellation before another queued inspection and preserves unseen sources', async () => {
    const transcript: AgentToolTranscriptMessage[] = [{
      role: 'user', content: 'Inspect the collection.',
      files: Array.from({ length: 9 }, () => ({ dataBase64: 'image', mediaType: 'image/png' }))
    }]
    let cancelled = false
    const result = await runAgentLoop({
      transcript, catalog: createCatalog(), executeFunction: vi.fn(),
      loadAgentSkill: async () => null,
      drainOwnerMessages: async () => {
        if (cancelled) {
          return []
        }

        cancelled = true
        return [{ role: 'user', content: 'Cancel that task.' }]
      },
      callModel: async (messages, _tools, options) => {
        expect(options.isImageInspection).toBe(false)
        expect(messages.some((message) => message.content === 'Cancel that task.')).toBe(true)
        expect(messages.every((message) => message.role === 'assistant' || !message.files?.length)).toBe(true)
        return { toolCalls: [toolCall('cancel', AGENT_CANCELLATION_TOOL_NAME, { acknowledgment: 'Stopped.' })] }
      }
    })

    expect(result.intent).toBe('cancelled')
    expect(result.transcript[0]).toMatchObject({ files: expect.any(Array) })
    expect(result.transcript[0]!.role === 'user' && result.transcript[0]!.files).toHaveLength(9)
  })

  it('checkpoints uninspected sources at the iteration cap and resumes only the remaining images', async () => {
    const transcript: AgentToolTranscriptMessage[] = [{
      role: 'user', content: 'Compare every photo.',
      files: Array.from({ length: 9 }, (_, index) => ({
        dataBase64: 'image', mediaType: 'image/png', filename: `${index}.png`
      }))
    }]
    const seen: string[] = []
    const callModel: AgentLoopParams['callModel'] = async (messages, _tools, options) => {
      if (!options.isImageInspection) {
        return { textContent: 'All nine photos have been compared.' }
      }

      const { sources } = JSON.parse(messages.at(-1)!.content).image_inspection
      seen.push(...sources.map((source: { filename: string }) => source.filename))
      return { textContent: JSON.stringify({ observations: sources.map((source: { id: string }) => ({
        source_id: source.id, findings: 'Task-relevant visual facts.'
      })) }) }
    }
    const params = {
      transcript, catalog: createCatalog(), callModel, executeFunction: vi.fn(),
      loadAgentSkill: async (): Promise<null> => null
    }

    const first = await runAgentLoop({ ...params, maxIterations: 1 })
    expect(first.intent).toBe('error')
    expect(first.answer).toContain('uninspected: 1')
    expect(seen).toHaveLength(8)
    const checkpoint = createAgentLoopContinuationState({
      originalInput: 'Compare every photo.', clarificationQuestion: '', planWidgetId: '',
      trackedSteps: [], executionHistory: [], loadedToolkitIds: [], activeSkillId: null,
      transcript: first.transcript
    })

    const resumed = await runAgentLoop({ ...params, transcript: checkpoint.transcript })
    expect(resumed.intent).toBe('answer')
    expect(seen).toHaveLength(9)
    expect(new Set(seen).size).toBe(9)
  })

  it.each([
    'optional', 'default', 'nondefault', 'required', 'failed', 'compacted', 'partial', 'retained',
    'planned', 'resumed', 'recovered', 'steered', 'multiple', 'slow', 'pending discovery'
  ])('applies the routine lookup policy to a %s result before streaming', async (scenario) => {
    const catalog = createCatalog()
    catalog.functionsByToolName.set(CALLABLE_TOOL_NAME, {
      ...callable,
      functionConfig: {
        ...callable.functionConfig,
        parameters: {
          ...callable.functionConfig.parameters,
          properties: { query: { type: 'string' }, detail: { default: 'summary' } }
        },
        ...(scenario !== 'required'
          ? { completion_review: ToolCompletionReview.Optional }
          : {})
      }
    })
    const observation = {
      status: scenario === 'failed' ? 'error' : 'success',
      data: { output: { result: {
        success: scenario !== 'failed',
        ...(scenario === 'partial' ? { truncated: true } : {})
      } } },
      ...(scenario === 'compacted' ? { observation_compacted: true } : {}),
      ...(scenario === 'retained' ? { execution: { id: 'lookup', state: 'running' } } : {})
    }
    const executeFunction = vi.fn(async () => ({ execution: {
      function: callable.qualifiedName,
      status: observation.status,
      observation: JSON.stringify(observation),
      requestedToolInput: JSON.stringify({
        query: 'first',
        ...(['default', 'nondefault'].includes(scenario)
          ? { detail: scenario === 'default' ? 'summary' : 'hourly' }
          : {})
      })
    } }))
    const calls = [toolCall('lookup', CALLABLE_TOOL_NAME, { query: 'first' })]
    if (scenario === 'multiple') {
      calls.push(toolCall('second', CALLABLE_TOOL_NAME, { query: 'second' }))
    }

    const callModel = vi.fn()
    if (scenario === 'recovered') {
      callModel.mockResolvedValueOnce({ textContent: '' })
    }
    callModel.mockResolvedValueOnce({ toolCalls: calls })

    if (scenario === 'pending discovery') {
      catalog.tools.push(agentCatalog.createCatalogSearchTool())
      vi.spyOn(agentCatalog, 'searchAgentCatalog').mockResolvedValue(JSON.stringify({ tools: [] }))
      callModel.mockResolvedValueOnce({
        toolCalls: [toolCall('discover', agentCatalog.CATALOG_SEARCH_TOOL_NAME, { query: 'handoff' })]
      })
    }

    callModel
      .mockResolvedValueOnce({ textContent: 'The requested result.' })
      .mockResolvedValueOnce({ textContent: JSON.stringify({
        status: 'complete', reason: 'The result supports the answer.'
      }) })
    let delivered = false
    const run = scenario === 'pending discovery' ? runAgentLoopWithCompletionReview : runLongAgentTurn
    const result = await run({
      transcript: [{
        role: 'user',
        content: scenario === 'pending discovery' ? 'Look up the value and draft a handoff.' : 'Look up the value.'
      }],
      catalog, callModel, executeFunction,
      ...(scenario === 'planned' ? { initialTrackedSteps: [
        { label: 'Look up the value', status: 'completed' as const }
      ] } : {}),
      ...(scenario === 'resumed' ? { initialExecutionHistory: [] } : {}),
      drainOwnerMessages: async () => {
        if (scenario === 'steered' && executeFunction.mock.calls.length && !delivered) {
          delivered = true
          return [{ role: 'user' as const, content: 'Use the revised scope.' }]
        }

        return []
      },
      loadAgentSkill: async () => null
    })

    expect(result.intent).toBe('answer')
    const routine = ['optional', 'default', 'slow'].includes(scenario)
    const answerCall = callModel.mock.calls.findLast(([, , options]) => !options.isCompletionReview)

    expect(result.routineLookup === true).toBe(routine)
    expect(Boolean(answerCall?.[2].deferAnswerStream)).toBe(!routine)
    expect(callModel.mock.calls.some(([, , options]) => options.isCompletionReview)).toBe(!routine)
  })

  it.each([
    'confirmed', 'draft', 'batch', 'rejected', 'ambiguous', 'empty', 'retained', 'expanded', 'replacement', 'steered',
    'attached', 'unregistered', 'wrong-size', 'catalog', 'copy', 'mismatch', 'missing-hashes',
    'complete command', 'command warning'
  ])(
    'only releases a prepared reply after every requested file is created (%s)',
    async (outcome) => {
      const catalog = createCatalog()
      const copy = ['copy', 'mismatch', 'missing-hashes'].includes(outcome)
      const operation = copy ? 'copyText' : 'write'
      const name = `file_system__file__${operation}`
      const source = copy ? 'sourcePath' : 'content'
      const destination = '/workspace/report.md'
      const content = 'Verified'
      const parameters = {
        type: 'object',
        properties: { path: { type: 'string' }, [source]: { type: 'string' } },
        required: ['path', source]
      }
      catalog.functionsByToolName.set(name, {
        qualifiedName: `file_system.file.${operation}`,
        toolkitId: 'file_system',
        toolId: 'file',
        functionName: operation,
        functionConfig: { description: 'Write a file.', parameters }
      })
      catalog.tools.push({ type: 'function', function: { name, description: 'Write a file.', parameters } })

      const answerOnSuccess = 'I saved the requested files.'
      const attach = ['attached', 'unregistered', 'wrong-size'].includes(outcome)
      const calls = [toolCall('create', name, {
        path: destination,
        [source]: copy ? 'source.md' : content,
        ...(attach ? { options: { attachMimeType: 'text/markdown' } } : {}),
        ...(!['confirmed', 'batch'].includes(outcome) ? { answerOnSuccess } : {}),
        ...(['batch', 'ambiguous'].includes(outcome) ? { options: { answerOnSuccess } } : {})
      })]
      let written = false
      let steered = false

      if (outcome === 'batch' || outcome === 'rejected') {
        calls.unshift(toolCall('index', name, {
          path: '/workspace/index.md',
          ...(outcome === 'batch' ? { content: 'Report' } : {})
        }))
      }

      const callModel = vi.fn()

      const command = outcome === 'complete command' || outcome === 'command warning'
      if (command) {
        callModel.mockResolvedValueOnce({
          toolCalls: [toolCall('scan', CALLABLE_TOOL_NAME, { query: 'manifest' })]
        })
      }
      if (outcome === 'catalog') {
        catalog.tools.push(agentCatalog.createCatalogSearchTool())
        vi.spyOn(agentCatalog, 'searchAgentCatalog').mockResolvedValue(JSON.stringify({ tools: [] }))
        callModel.mockResolvedValueOnce({
          toolCalls: [toolCall('check', agentCatalog.CATALOG_SEARCH_TOOL_NAME, { query: 'sharing' })]
        })
      }

      callModel.mockResolvedValueOnce({ toolCalls: calls })
        .mockResolvedValueOnce({ textContent: 'I saved the report.' })
        .mockResolvedValueOnce({ textContent: JSON.stringify({ status: 'complete', reason: 'Verified.' }) })
      const result = await runLongAgentTurn({
        transcript: [{ role: 'user', content: 'Save the verified report in my workspace.' }],
        catalog,
        callModel,
        isLocalFileTurn: () => outcome !== 'expanded',
        drainOwnerMessages: async () => {
          if (outcome === 'steered' && !steered && written) {
            steered = true
            return [{ role: 'user' as const, content: 'Tell me only whether the write succeeded.' }]
          }

          return []
        },
        executeFunction: async (_, input) => {
          const request = JSON.parse(input)
          if (command && request.query) {
            return {
              execution: {
                function: SHELL_COMMAND,
                status: 'success',
                observation: JSON.stringify({
                  status: 'success',
                  data: { output: { result: {
                    success: true, commandSucceeded: true, returncode: 0, stdout: '7',
                    stderr: outcome === 'command warning' ? 'Partial archive' : ''
                  } } }
                })
              }
            }
          }

          expect(request).not.toHaveProperty('answerOnSuccess')
          expect(request).not.toHaveProperty('options.answerOnSuccess')
          written = true

          return {
            execution: {
              function: `file_system.file.${operation}`,
              requestedToolInput: input,
              status: 'success',
              observation: JSON.stringify({
                status: 'success',
                ...(outcome === 'retained' ? { execution: { id: 'pending' } } : {}),
                data: {
                  toolkit_id: 'file_system', tool_id: 'file', function_name: operation,
                  output: {
                    ...(attach && outcome !== 'unregistered' ? {
                      artifacts: [{ id: 'report', size_bytes: outcome === 'wrong-size' ? 1 : content.length }]
                    } : {}),
                    result: {
                      success: true,
                      ...(copy && outcome !== 'missing-hashes' ? {
                        sourceContentHash: 'original',
                        destinationContentHash: outcome === 'mismatch' ? 'changed' : 'original'
                      } : {}),
                      data: {
                        path: request.path, bytesWritten: outcome === 'empty' ? 0 : content.length,
                        ...(outcome === 'replacement' ? { backupPath: '/workspace/report.bak' } : {})
                      }
                    }
                  }
                }
              })
            }
          }
        },
        loadAgentSkill: async () => null
      })

      expect(result.intent).toBe('answer')
      const released = ['draft', 'batch', 'attached', 'copy', 'complete command'].includes(outcome)
      const priorCalls = outcome === 'catalog' || command ? 1 : 0
      expect(result.answer).toBe(released ? answerOnSuccess : 'I saved the report.')
      expect(callModel.mock.calls.filter(([, , options]) => !options.isCompletionReview))
        .toHaveLength(priorCalls + (released ? 1 : 2))
      expect(callModel.mock.calls.some(([, , options]) => options.isCompletionReview))
        .toBe(!released && !['confirmed', 'ambiguous'].includes(outcome))
    }
  )

  it.each([
    { calls: 9, batch: 1, elapsed: 60_000, review: false },
    { calls: 10, batch: 1, elapsed: 0, review: true },
    { calls: 10, batch: 5, elapsed: 60_000, review: false }
  ])('decides review before streaming for $calls calls in batches of $batch', async ({ calls, batch, elapsed, review }) => {
    const clock = vi.spyOn(Date, 'now')
    const turnStartedAt = 50_000
    const executeFunction = vi.fn(async () => ({ execution: {
      function: callable.qualifiedName, status: 'success', observation: 'Verified.'
    } }))
    const callModel = vi.fn<AgentLoopParams['callModel']>(async (_messages, _tools, options) => {
      if (options.isCompletionReview) {
        return { textContent: JSON.stringify({ status: 'complete', reason: 'Verified.' }) }
      }

      const executed = executeFunction.mock.calls.length
      if (executed < calls) {
        const batchSize = Math.min(batch, calls - executed)
        return { toolCalls: Array.from({ length: batchSize }, (_, index) => {
          const id = String(executed + index)
          return toolCall(id, CALLABLE_TOOL_NAME, { query: id })
        }) }
      }

      expect(Boolean(options.deferAnswerStream)).toBe(review)
      clock.mockReturnValue(turnStartedAt + 30_000)
      return { textContent: 'Verified.' }
    })

    try {
      clock.mockReturnValue(turnStartedAt + elapsed)
      const result = await runAgentLoopWithCompletionReview({
        turnStartedAt, catalog: createCatalog(), transcript: [], executeFunction, callModel,
        initialExecutionHistory: [{ function: callable.qualifiedName, status: 'success', observation: 'Earlier turn.' }],
        loadAgentSkill: async () => null
      })

      expect(result.answer).toBe('Verified.')
      expect(executeFunction).toHaveBeenCalledTimes(calls)
      expect(callModel.mock.calls.filter(([, , options]) => options.isCompletionReview))
        .toHaveLength(review ? 1 : 0)
    } finally {
      clock.mockRestore()
    }
  })

  it('keeps a synthesis retry under the same review policy', async () => {
    const callModel = vi.fn<AgentLoopParams['callModel']>()
      .mockResolvedValueOnce({ isTruncated: true, textContent: '' })
      .mockResolvedValueOnce({ textContent: 'Verified.' })
      .mockResolvedValueOnce({ textContent: JSON.stringify({ status: 'complete', reason: 'Verified.' }) })

    const result = await runLongAgentTurn({
      maxIterations: 0, transcript: [], catalog: createCatalog(), callModel,
      executeFunction: vi.fn(), loadAgentSkill: async () => null
    })

    expect(result.answer).toBe('Verified.')
    expect(callModel.mock.calls[2]?.[2].isCompletionReview).toBe(true)
  })

  it.each(['context', 'truncated'])('recovers a %s completion review without repeating completed tools', async (failure) => {
    const answer = 'The verified receipt is release-42.'
    const executeFunction = vi.fn(async () => ({ execution: {
      function: callable.qualifiedName, status: 'success', observation: answer
    } }))
    const reviews: Array<{ messages: AgentToolTranscriptMessage[], recovering: boolean }> = []
    let operationalCalls = 0
    const result = await runLongAgentTurn({
      transcript: [{ role: 'user', content: 'Read the saved receipt and report it.' }],
      catalog: createCatalog(), executeFunction, loadAgentSkill: async () => null,
      callModel: async (messages, _tools, options) => {
        if (!options.isCompletionReview) {
          operationalCalls += 1
          return operationalCalls === 1
            ? { toolCalls: [toolCall('receipt', CALLABLE_TOOL_NAME, { query: 'receipt' })] }
            : { textContent: answer }
        }

        reviews.push({ messages: structuredClone(messages), recovering: options.isContextRecoveryAttempt === true })
        if (reviews.length === 1) {
          if (failure === 'context') {
            throw new AgentModelProviderError('The review exceeds native capacity.', true)
          }

          return { textContent: '{"status":', isTruncated: true }
        }

        return { textContent: JSON.stringify({ status: 'complete', reason: 'The tool evidence verifies the receipt.' }) }
      }
    })

    expect(result.intent).toBe('answer')
    expect(result.answer).toBe(answer)
    expect(executeFunction).toHaveBeenCalledOnce()
    expect(reviews.map((review) => review.recovering)).toEqual([false, true])
    expect(reviews[1]!.messages).toEqual(reviews[0]!.messages)
    expect(JSON.parse(reviews[1]!.messages.at(-2)!.content).completion_review).toBe(true)
    expect(JSON.parse(reviews[1]!.messages.at(-1)!.content).proposed_ending).toBe(answer)
  })

  it('bounds completion review recovery and retains evidence when capacity remains insufficient', async () => {
    const providerErrorReason = 'The review exceeds the context window.'
    const warning = vi.spyOn(LogHelper, 'warning').mockImplementation(() => {})
    let reviews = 0
    const result = await runLongAgentTurn({
      transcript: [{ role: 'user', content: 'Report the verified receipt.' }],
      catalog: createCatalog(), initialExecutionHistory: [{
        function: callable.qualifiedName, status: 'success', observation: 'Verified release-42.'
      }],
      executeFunction: vi.fn(), loadAgentSkill: async () => null,
      callModel: async (_messages, _tools, options) => {
        if (!options.isCompletionReview) {
          return { textContent: 'Verified release-42.' }
        }

        reviews += 1
        throw new AgentModelProviderError(
          'The request cannot fit.', !options.isContextRecoveryAttempt, CompletionFailureKind.Context,
          { providerErrorReason, elapsedMs: 10, providerEventCount: 0, providerCompleted: false }
        )
      }
    })

    expect(reviews).toBe(2)
    expect(result.intent).toBe('blocked')
    expect(result.answer).toBe(`Verified release-42.\n\n${providerErrorReason}`)
    expect(warning).toHaveBeenCalledWith('Agent completion review could not finish (context)')
    expect(result.executionHistory).toHaveLength(1)
  })

  it('does not accept or retry a completion review that outlives the run deadline', async () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
    const runBudget = new AgentRunBudget(Date.now() + 180_000)
    const callModel = vi.fn()
      .mockResolvedValueOnce({ toolCalls: [
        toolCall('inspect', CALLABLE_TOOL_NAME, { query: 'inspect' })
      ] })
      .mockResolvedValueOnce({ textContent: 'Inspection completed.' })
      .mockImplementationOnce(async () => {
        clock.mockReturnValue(180_000)
        return { textContent: JSON.stringify({ status: 'complete', reason: 'Complete.' }) }
      })

    try {
      const result = await runLongAgentTurn({
        transcript: [{ role: 'user', content: 'Inspect the source.' }],
        catalog: createCatalog(), runBudget, callModel,
        executeFunction: async () => ({ output: 'Source inspected.' }),
        loadAgentSkill: async () => null
      })

      expect(result.intent).toBe('blocked')
      expect(result.answer).toBe('Inspection completed.')
      expect(callModel).toHaveBeenCalledTimes(3)
    } finally {
      runBudget.dispose()
      clock.mockRestore()
    }
  })

  it('retains completed tool receipts when the shared deadline expires', async () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
    const runBudget = new AgentRunBudget(Date.now() + 180_000)
    const callModel = vi.fn(async () => ({ toolCalls: [
      toolCall('completed-work', CALLABLE_TOOL_NAME, { query: 'inspect' }),
      toolCall('unstarted-plan', AGENT_PLAN_TOOL_NAME, {
        steps: [{ label: 'Inspect and verify', status: 'completed' }]
      }),
      toolCall('unstarted-work', CALLABLE_TOOL_NAME, { query: 'verify' })
    ] }))

    try {
      const result = await runAgentLoop({
        transcript: [{ role: 'user', content: 'Inspect the source.' }],
        catalog: createCatalog(),
        initialTrackedSteps: [{ label: 'Inspect and verify', status: 'in_progress' }],
        runBudget,
        callModel,
        executeFunction: async () => {
          clock.mockReturnValue(180_000)
          return { output: 'Inspection completed.' }
        },
        loadAgentSkill: async () => null
      })

      expect(result.intent).toBe('error')
      expect(result.answer).toContain('run deadline')
      expect(result.trackedSteps[0]?.status).toBe('in_progress')
      expect(result.transcript).toContainEqual(expect.objectContaining({
        role: 'tool', toolCallId: 'completed-work'
      }))
      expect(result.transcript.filter((message) => message.role === 'tool')
        .map((message) => message.toolCallId)).toEqual([
        'completed-work', 'unstarted-plan', 'unstarted-work'
      ])
      expect(callModel).toHaveBeenCalledOnce()
    } finally {
      runBudget.dispose()
      clock.mockRestore()
    }
  })

  it('enters finishing once without spending its reserve on auxiliary compaction', async () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
    const runBudget = new AgentRunBudget(Date.now() + 180_000)
    clock.mockReturnValue(125_000)
    const prepareContinuation = vi.fn()
    const callModel = vi.fn()
      .mockResolvedValueOnce({ toolCalls: [
        toolCall('required-check', CALLABLE_TOOL_NAME, { query: 'verify' })
      ] })
      .mockResolvedValueOnce({ textContent: 'Verified the result.' })

    try {
      const result = await runAgentLoop({
        transcript: [{ role: 'user', content: 'Finish and verify.' }],
        catalog: createCatalog(), runBudget, callModel, prepareContinuation,
        executeFunction: async () => ({ output: 'Required check passed.' }),
        loadAgentSkill: async () => null
      })

      expect(result.intent).toBe('answer')
      expect(prepareContinuation).not.toHaveBeenCalled()
      expect(callModel).toHaveBeenCalledTimes(2)
      expect(result.transcript.filter((message) => message.role === 'user'
        && message.content.includes('<execution_finishing_pass>'))).toHaveLength(1)
      expect(result.transcript).toContainEqual(expect.objectContaining({
        role: 'tool', toolCallId: 'required-check'
      }))
    } finally {
      runBudget.dispose()
      clock.mockRestore()
    }
  })

  it.each(['model', 'tool', 'review'])(
    'interrupts %s work for owner cancellation and ends without reviewing unfinished plans',
    async (phase) => {
      const manager = new ConversationSessionManager()
      const turn = manager.openAgentTurn('cancel-session')
      const receipts: Array<Promise<boolean>> = []
      const originalSignal = turn.getOwnerMessageSignal()
      const interrupt = (): never => {
        receipts.push(manager.queueAgentMessage('cancel-session', async () => ({
          role: 'user', content: 'Stop the current task.'
        }))!)
        originalSignal.throwIfAborted()

        throw new Error('Owner input must interrupt the active execution.')
      }
      const executeFunction = vi.fn(async () => interrupt())
      const callModel = vi.fn()
        .mockImplementationOnce(async () => {
          if (phase === 'model') {
            interrupt()
          }

          if (phase === 'review') {
            return { textContent: 'The research is complete.' }
          }

          return { toolCalls: [
            toolCall('running', CALLABLE_TOOL_NAME, { query: 'original' }),
            toolCall('unstarted-plan', AGENT_PLAN_TOOL_NAME, {
              steps: [{ label: 'Finish the research', status: 'completed' }]
            })
          ] }
        })
        .mockImplementation(async (messages, _tools, options) => {
          if (options.isCompletionReview) {
            interrupt()
          }

          expect(messages.at(-1)).toMatchObject({
            role: 'user', content: 'Stop the current task.'
          })
          expect(turn.getOwnerMessageSignal().aborted).toBe(false)

          return { toolCalls: [
            toolCall('unwanted', CALLABLE_TOOL_NAME, { query: 'more work' }),
            toolCall('cancel', AGENT_CANCELLATION_TOOL_NAME, {
              acknowledgment: 'Stopped.'
            })
          ] }
        })

      try {
        const result = await runLongAgentTurn({
          transcript: [{ role: 'user', content: 'Research the topic.' }],
          catalog: createCatalog(),
          initialTrackedSteps: [{ label: 'Finish the research', status: 'in_progress' }],
          callModel,
          executeFunction,
          drainOwnerMessages: turn.drainOwnerMessages,
          getOwnerMessageSignal: turn.getOwnerMessageSignal,
          loadAgentSkill: async () => null
        })

        expect(result).toMatchObject({ intent: 'cancelled', answer: 'Stopped.' })
        expect(callModel).toHaveBeenCalledTimes(phase === 'review' ? 3 : 2)
        expect(executeFunction).toHaveBeenCalledTimes(phase === 'tool' ? 1 : 0)
        expect(await Promise.all(receipts)).toEqual([true])
        expect(result.trackedSteps[0]?.status).toBe('in_progress')
        expect(result.transcript.filter((message) => message.role === 'tool')
          .map((message) => message.toolCallId)).toEqual(phase === 'tool'
          ? ['running', 'unstarted-plan', 'unwanted', 'cancel']
          : ['unwanted', 'cancel'])
      } finally {
        turn.close()
      }
    }
  )

  it.each(['tool', 'answer'])(
    'reconsiders a proposed %s when owner messages arrive during model generation',
    async (responseKind) => {
      const manager = new ConversationSessionManager()
      const turn = manager.openAgentTurn('steering')
      const receipts: Array<Promise<boolean>> = []
      const files = [{ mediaType: 'image/png', dataBase64: 'aW1hZ2U=' }]
      const prepare = vi.fn(async () => ({
        role: 'user' as const,
        content: 'Use this reference.',
        files
      }))
      const executeFunction = vi.fn()
      const applied = vi.fn()
      const transcript: AgentToolTranscriptMessage[] = []
      const callModel = vi.fn()
        .mockImplementationOnce(async () => {
          receipts.push(manager.queueAgentMessage('steering', prepare)!)
          receipts.push(manager.queueAgentMessage('steering', async () => ({
            role: 'user', content: 'Keep the answer brief.'
          }))!)

          return responseKind === 'tool'
            ? { toolCalls: [toolCall('stale', CALLABLE_TOOL_NAME, { query: 'old' })] }
            : { textContent: 'An answer without the new instructions.' }
        })
        .mockImplementationOnce(async (messages) => {
          expect(messages).toEqual([
            { role: 'user', content: 'Use this reference.', files },
            { role: 'user', content: 'Keep the answer brief.' }
          ])

          return { textContent: 'Updated answer.' }
        })

      try {
        const result = await runAgentLoop({
          transcript, catalog: createCatalog(), callModel, executeFunction,
          drainOwnerMessages: turn.drainOwnerMessages,
          onOwnerMessagesApplied: applied,
          loadAgentSkill: async () => null
        })

        expect(result.answer).toBe('Updated answer.')
        expect(executeFunction).not.toHaveBeenCalled()
        expect(callModel).toHaveBeenCalledTimes(2)
        expect(prepare).toHaveBeenCalledTimes(1)
        expect(applied).toHaveBeenCalledTimes(1)
        expect(await Promise.all(receipts)).toEqual([true, true])
      } finally {
        turn.close()
      }
    }
  )

  it('settles a running parallel batch before skipping unstarted calls and applying owner instructions', async () => {
    const catalog = createCatalog()
    const serialName = 'test__lookup__serial'
    catalog.functionsByToolName.set(serialName, {
      ...callable,
      concurrency: ToolConcurrency.Serial
    })
    const pending: AgentToolTranscriptMessage[] = []
    const finished: string[] = []
    const transcript: AgentToolTranscriptMessage[] = []
    const executeFunction = vi.fn(async (_fn, input) => {
      const { query } = JSON.parse(input)

      if (query === 'one') {
        pending.push({ role: 'user', content: 'Stop the remaining lookups.' })
      }

      await Promise.resolve()
      finished.push(query)

      return { execution: {
        function: callable.qualifiedName, status: 'success', observation: input
      } }
    })
    const callModel = vi.fn()
      .mockResolvedValueOnce({ toolCalls: [
        toolCall('one', CALLABLE_TOOL_NAME, { query: 'one' }),
        toolCall('two', CALLABLE_TOOL_NAME, { query: 'two' }),
        toolCall('barrier', serialName, { query: 'barrier' }),
        toolCall('three', CALLABLE_TOOL_NAME, { query: 'three' })
      ] })
      .mockImplementationOnce(async (messages) => {
        expect(finished).toEqual(['one', 'two'])
        expect(messages.filter((message: AgentToolTranscriptMessage) => message.role === 'tool'))
          .toEqual([
            expect.objectContaining({ toolCallId: 'one' }),
            expect.objectContaining({ toolCallId: 'two' }),
            expect.objectContaining({ toolCallId: 'barrier', content: expect.stringContaining('skipped') }),
            expect.objectContaining({ toolCallId: 'three', content: expect.stringContaining('skipped') })
          ])
        expect(messages.at(-1)).toEqual({ role: 'user', content: 'Stop the remaining lookups.' })

        return { textContent: 'Stopped.' }
      })

    const result = await runAgentLoop({
      transcript, catalog, callModel, executeFunction,
      drainOwnerMessages: async () => pending.splice(0),
      loadAgentSkill: async () => null
    })

    expect(result.answer).toBe('Stopped.')
    expect(executeFunction).toHaveBeenCalledTimes(2)
    expect(result.executionHistory).toHaveLength(2)
    expect(callModel).toHaveBeenCalledTimes(2)
  })

  it('reconsiders an ending when owner input arrives during completion review', async () => {
    const pending: AgentToolTranscriptMessage[] = []
    let reviewed = false
    const callModel = vi.fn()
      .mockResolvedValueOnce({ toolCalls: [toolCall('lookup', CALLABLE_TOOL_NAME, { query: 'one' })] })
      .mockResolvedValueOnce({ textContent: 'Original answer.' })
      .mockImplementationOnce(async (_messages, _tools, options) => {
        expect(options.isCompletionReview).toBe(true)
        pending.push({ role: 'user', content: 'Also explain the result.' })
        reviewed = true

        return { textContent: JSON.stringify({ status: 'complete', reason: 'Verified.' }) }
      })
      .mockImplementationOnce(async (messages, _tools, options) => {
        expect(reviewed).toBe(true)
        expect(options.isCompletionReview).toBeUndefined()
        expect(messages.at(-1)).toEqual({ role: 'user', content: 'Also explain the result.' })

        return { textContent: 'Answer with explanation.' }
      })
      .mockResolvedValueOnce({ textContent: JSON.stringify({ status: 'complete', reason: 'Verified.' }) })

    const result = await runLongAgentTurn({
      transcript: [], catalog: createCatalog(), callModel,
      executeFunction: async () => ({ execution: {
        function: callable.qualifiedName, status: 'success', observation: 'Verified result.'
      } }),
      drainOwnerMessages: async () => pending.splice(0),
      loadAgentSkill: async () => null
    })

    expect(result.answer).toBe('Answer with explanation.')
    expect(result.transcript.some((message) => message.content === 'Original answer.')).toBe(false)
  })

  it('retains owner updates and attachments when final synthesis retries with reduced evidence', async () => {
    const files = [{ mediaType: 'image/png', dataBase64: 'aW1hZ2U=' }]
    const update: AgentToolTranscriptMessage = {
      role: 'user', content: 'Explain this reference instead.', files
    }
    const transcript: AgentToolTranscriptMessage[] = [
      { role: 'user', content: 'Original request.' },
      {
        role: 'assistant', content: '',
        toolCalls: [toolCall('old', CALLABLE_TOOL_NAME, { query: 'old' })]
      },
      { role: 'tool', toolCallId: 'old', toolName: CALLABLE_TOOL_NAME, content: 'Earlier result.' },
      update
    ]
    const callModel = vi.fn()
      .mockResolvedValueOnce({ isTruncated: true, textContent: 'Partial answer.' })
      .mockImplementationOnce(async (messages) => {
        expect(messages.at(-1)).toEqual(update)
        expect(messages.filter((message: AgentToolTranscriptMessage) => message.role === 'tool'))
          .toEqual([])

        return { textContent: 'Reference explained.' }
      })

    const result = await runAgentLoop({
      transcript, catalog: createCatalog(), callModel,
      executeFunction: vi.fn(), loadAgentSkill: async () => null,
      maxIterations: 0
    })

    expect(result.answer).toBe('Reference explained.')
  })

  it('rechecks owner input received during synthesis without renewing the tool budget', async () => {
    const pending: AgentToolTranscriptMessage[] = []
    const executeFunction = vi.fn()
    const callModel = vi.fn()
      .mockImplementationOnce(async () => {
        pending.push({ role: 'user', content: 'Use a shorter explanation.' })

        return { textContent: 'Stale explanation.' }
      })
      .mockImplementationOnce(async (messages, tools, options) => {
        expect(messages.at(-1)).toEqual({ role: 'user', content: 'Use a shorter explanation.' })
        expect(options.isFinalizationAttempt).toBe(true)
        expect(tools.map((tool: { function: { name: string } }) => tool.function.name))
          .toEqual([AGENT_CLARIFICATION_TOOL_NAME, AGENT_CANCELLATION_TOOL_NAME])

        return { textContent: 'Short explanation.' }
      })

    const result = await runAgentLoop({
      transcript: [], catalog: createCatalog(), callModel, executeFunction,
      drainOwnerMessages: async () => pending.splice(0),
      loadAgentSkill: async () => null, maxIterations: 0
    })

    expect(result.answer).toBe('Short explanation.')
    expect(executeFunction).not.toHaveBeenCalled()
  })

  it.each([
    { state: ToolExecutionState.Running, compacted: false, functions: ['wait', 'read', 'cancel'] },
    { state: ToolExecutionState.Completed, compacted: false, functions: [] },
    { state: ToolExecutionState.Completed, compacted: true, functions: ['read'] }
  ])('loads only needed execution controls for $state output (compacted=$compacted)', async ({ state, compacted, functions }) => {
    coreMocks.getFlattenedTools.mockReturnValue([{
      toolkitId: 'system_utilities', toolkitName: 'System Utilities',
      toolkitDescription: 'Manage executions', toolId: 'tool_executions',
      toolName: 'Tool Executions', toolDescription: 'Read retained results'
    }])
    coreMocks.getToolFunctions.mockReturnValue(Object.fromEntries(
      ['wait', 'read', 'cancel'].map((name) => [name, {
        description: `${name} retained execution`,
        parameters: {
          type: 'object', properties: { executionId: { type: 'string' } },
          required: ['executionId']
        }
      }])
    ))
    const executeFunction = vi.fn().mockResolvedValue({
      executionHandle: { id: 'retained', state },
      execution: {
        function: callable.qualifiedName, status: 'success',
        observation: JSON.stringify({
          status: 'success', observation_compacted: compacted,
          execution: { id: 'retained', state },
          ...(compacted ? { data_preview: 'Saved result preview' } : { data: 'Complete result' })
        })
      }
    })
    const callModel = vi.fn()
      .mockResolvedValueOnce({ toolCalls: [toolCall('scan', CALLABLE_TOOL_NAME, { query: 'files' })] })
      .mockImplementationOnce(async (messages, tools) => {
        const controls = functions.map((name) => `system_utilities__tool_executions__${name}`)
        expect(messages.at(-1).addedToolNames ?? []).toEqual(controls)
        expect(tools.map((tool: { function: { name: string } }) => tool.function.name))
          .toEqual([
            CALLABLE_TOOL_NAME,
            ...controls
          ])

        return { textContent: 'Done.' }
      })

    await runAgentLoop({
      transcript: [], catalog: createCatalog(), callModel, executeFunction,
      loadAgentSkill: async () => null
    })
    expect(executeFunction).toHaveBeenCalledTimes(1)
  })

  it('runs ordinary calls concurrently by default and preserves emitted history and result order', async () => {
    const catalog = createCatalog()
    catalog.functionsByToolName.set(CALLABLE_TOOL_NAME, {
      ...callable,
      functionConfig: callable.functionConfig
    })
    const started: string[] = []
    let releaseFirst: () => void = () => {}
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const result = await runAgentLoop({
      transcript: [],
      catalog,
      callModel: vi.fn()
        .mockResolvedValueOnce({ toolCalls: [
          toolCall('first', CALLABLE_TOOL_NAME, { query: 'first' }),
          toolCall('second', CALLABLE_TOOL_NAME, { query: 'second' })
        ] })
        .mockResolvedValueOnce({ textContent: 'Done.' }),
      executeFunction: async (_callable, input) => {
        const { query } = JSON.parse(input)
        started.push(query)
        if (query === 'first') {
          await firstGate
        } else {
          releaseFirst()
          throw new Error('second lookup failed')
        }

        return { execution: {
          function: callable.qualifiedName,
          status: 'success',
          observation: query,
          requestedToolInput: input
        } }
      },
      loadAgentSkill: async () => null,
      maxIterations: 2
    })

    expect(started).toEqual(['first', 'second'])
    expect(result.executionHistory.map((record) => record.status)).toEqual(['success', 'error'])
    expect(result.transcript.filter((message) => message.role === 'tool')
      .map((message) => message.toolCallId)).toEqual(['first', 'second'])
  }, 5_000)

  it.each([
    ['computer_use__cua__observe', 'read', true],
    ['browser_use__browser-use__inspect', 'read first', true],
    ['computer_use__cua__act', 'read', false],
    ['browser_use__browser-use__navigate', 'read first', false],
    ['computer_use__cua__observe', 'write', false],
    ['browser_use__browser-use__inspect', 'background', false],
    ['computer_use__cua__observe', 'serial', false],
    ['computer_use__cua__observe', 'second interface', false]
  ] as const)('schedules %s alongside %s only when independent', async (name, mode, overlap) => {
    const catalog = createCatalog()
    const second = mode === 'second interface' ? 'browser_use__browser-use__inspect' : CALLABLE_TOOL_NAME
    const names = mode === 'read first' ? [second, name] : [name, second]
    for (const entry of names) {
      const [toolkitId, toolId, functionName] = entry.split('__')
      if (!toolkitId || !toolId || !functionName) {
        throw new Error('Missing function identity')
      }
      const lookup = entry === CALLABLE_TOOL_NAME
      catalog.functionsByToolName.set(entry, {
        ...callable, toolkitId, toolId, functionName, qualifiedName: entry.replaceAll('__', '.'),
        concurrency: lookup && mode !== 'serial' ? ToolConcurrency.Parallel : ToolConcurrency.Serial,
        functionConfig: {
          ...callable.functionConfig, read_only: lookup && mode !== 'write', background: mode === 'background' && lookup
        }
      })
    }

    const events: string[] = []
    const result = await runAgentLoop({
      transcript: [{ role: 'user', content: 'Check the window and the reference.' }],
      catalog, loadAgentSkill: async () => null,
      callModel: vi.fn()
        .mockResolvedValueOnce({ toolCalls: names.map((tool, index) =>
          toolCall(String(index), tool, { query: String(index) })) })
        .mockResolvedValueOnce({ textContent: 'Checked.' }),
      executeFunction: async (fn, input) => {
        const { query } = JSON.parse(input)
        events.push('start ' + query)
        // Give the other worker a chance to start without timing assertions.
        if (query === '0') {
          await new Promise<void>((resolve) => setImmediate(resolve))
        }
        events.push('finish ' + query)
        return { execution: { function: fn.qualifiedName, status: 'success', observation: query } }
      }
    })

    expect(events).toEqual(overlap
      ? ['start 0', 'start 1', 'finish 1', 'finish 0']
      : ['start 0', 'finish 0', 'start 1', 'finish 1'])
    expect(result.executionHistory.map((record) => record.function)).toEqual(names.map((tool) => tool.replaceAll('__', '.')))
    expect(result.transcript.flatMap((message) => message.role === 'tool' ? [message.toolCallId] : [])).toEqual(['0', '1'])
  })

  it('keeps shared-session calls ordered and deduplicates identical parallel calls within a batch', async () => {
    for (const parallel of [false, true]) {
      const catalog = createCatalog()
      catalog.functionsByToolName.set(CALLABLE_TOOL_NAME, {
        ...callable,
        functionConfig: callable.functionConfig,
        concurrency: parallel ? ToolConcurrency.Parallel : ToolConcurrency.Serial
      })
      let active = 0
      let maximumActive = 0
      const executeFunction = vi.fn(async (_callable, input: string) => {
        active += 1
        maximumActive = Math.max(maximumActive, active)
        await Promise.resolve()
        await Promise.resolve()
        active -= 1

        return { execution: {
          function: callable.qualifiedName,
          status: 'success',
          observation: input,
          requestedToolInput: input
        } }
      })
      const result = await runAgentLoop({
        transcript: [], catalog,
        callModel: vi.fn()
          .mockResolvedValueOnce({ toolCalls: [
            toolCall('one', CALLABLE_TOOL_NAME, { query: 'same' }),
            toolCall('two', CALLABLE_TOOL_NAME, { query: parallel ? 'same' : 'other' })
          ] })
          .mockResolvedValueOnce({ textContent: 'Done.' }),
        executeFunction,
        loadAgentSkill: async () => null,
        maxIterations: 2
      })

      expect(maximumActive).toBe(1)
      expect(executeFunction).toHaveBeenCalledTimes(parallel ? 1 : 2)
      if (parallel) {
        expect(JSON.stringify(result.transcript)).toContain('Duplicate call blocked')
      }
    }
  })

  it('drains both safe calls when the owner cancels the agent run', async () => {
    const catalog = createCatalog()
    catalog.functionsByToolName.set(CALLABLE_TOOL_NAME, {
      ...callable,
      functionConfig: callable.functionConfig
    })
    const controller = new AbortController()
    let started = 0
    let finished = 0
    const run = runAgentLoop({
      transcript: [], catalog, signal: controller.signal,
      callModel: vi.fn().mockResolvedValueOnce({ toolCalls: [
        toolCall('one', CALLABLE_TOOL_NAME, { query: 'one' }),
        toolCall('two', CALLABLE_TOOL_NAME, { query: 'two' })
      ] }),
      executeFunction: async (_callable, input) => {
        const canceled = new Promise<void>((resolve) => {
          controller.signal.addEventListener('abort', () => resolve(), { once: true })
        })
        started += 1
        if (started === 2) {
          controller.abort(new Error('Owner canceled.'))
        }
        await canceled
        finished += 1

        return { execution: {
          function: callable.qualifiedName, status: 'success', observation: input
        } }
      },
      loadAgentSkill: async () => null,
      maxIterations: 1
    })

    await expect(run).rejects.toThrow('Owner canceled.')
    expect(finished).toBe(2)
  }, 5_000)

  it('treats serial calls as barriers between concurrent groups', async () => {
    const catalog = createCatalog()
    const serialName = 'test__lookup__serial'
    catalog.functionsByToolName.set(CALLABLE_TOOL_NAME, {
      ...callable,
      functionConfig: callable.functionConfig
    })
    catalog.functionsByToolName.set(serialName, { ...callable, qualifiedName: 'test.lookup.serial', concurrency: ToolConcurrency.Serial })
    const finished: string[] = []
    await runAgentLoop({
      transcript: [], catalog,
      callModel: vi.fn()
        .mockResolvedValueOnce({ toolCalls: [
          toolCall('one', CALLABLE_TOOL_NAME, { query: 'one' }),
          toolCall('two', CALLABLE_TOOL_NAME, { query: 'two' }),
          toolCall('barrier', serialName, { query: 'barrier' }),
          toolCall('three', CALLABLE_TOOL_NAME, { query: 'three' })
        ] })
        .mockResolvedValueOnce({ textContent: 'Done.' }),
      executeFunction: async (fn, input) => {
        const { query } = JSON.parse(input)
        if (query === 'barrier') {
          expect(finished.sort()).toEqual(['one', 'two'])
        }
        if (query === 'three') {
          expect(finished).toContain('barrier')
        }
        await Promise.resolve()
        finished.push(query)

        return { execution: {
          function: fn.qualifiedName, status: 'success', observation: input,
          requestedToolInput: input
        } }
      },
      loadAgentSkill: async () => null,
      maxIterations: 2
    })
    expect(finished).toHaveLength(4)
  })

  it('keeps reasoning from successive model calls separate in live events and saved traces', async () => {
    const displayNames = { toolkitName: 'Test Toolkit', toolName: 'Official Lookup' }
    coreMocks.resolveToolById.mockReturnValue(displayNames)

    const modelState = CONFIG_STATE.getModelState()
    vi.spyOn(modelState, 'getAgentProvider').mockReturnValue(LLMProviders.OpenAI)
    vi.spyOn(modelState, 'getAgentTarget').mockReturnValue({
      provider: LLMProviders.OpenAI,
      model: 'gpt-6-sol'
    })
    vi.spyOn(CONFIG_STATE.getModelSettingsState(), 'getSettings').mockReturnValue({
      reasoning: 'on',
      speed: 'auto'
    })
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    const onProgressEvent = vi.fn()
    const duty = new ReActLLMDuty({ input: 'Check the weather.', onProgressEvent })
    Object.assign(duty, {
      // A turn ID must not group reasoning across separate model calls.
      reasoningGenerationId: 'turn',
      writeAgentPromptLog: vi.fn()
    })
    const transcript: AgentToolTranscriptMessage[] = [
      { role: 'user', content: 'Check the weather.' }
    ]
    const catalog = createCatalog()
    const call = toolCall('lookup', CALLABLE_TOOL_NAME, { query: 'weather' })
    const unusedCall = toolCall('unused', CALLABLE_TOOL_NAME, { query: 'forecast' })
    coreMocks.prompt
      .mockImplementationOnce(async (_messages, params) => {
        params.onAttempt({
          attemptId: 'weather-attempt', startedAt: 1_000, provider: LLMProviders.OpenAI,
          duty: 'react', transport: 'http', outcome: 'completed', elapsedMs: 500,
          inferenceTimeoutMs: 120_000, streamIdleTimeoutMs: 30_000,
          streamOpenMs: 50, firstToolInputMs: 300, lastEvent: 'finish'
        })
        params.onReasoningToken('Checking ')
        params.onReasoningToken('the weather.')
        params.onToolCall({ ...call, function: { ...call.function, arguments: '' } })
        params.onToolCall(call)
        params.onToolCall(unusedCall)

        return { output: '', toolCalls: [call, unusedCall] }
      })
      .mockImplementationOnce(async (_messages, params) => {
        params.onReasoningToken('Reading ')
        params.onReasoningToken('the result.')

        return { output: 'It is sunny.' }
      })

    await duty['callAgentModel'](
      transcript,
      'Check the weather.',
      catalog.tools,
      { isRecoveryAttempt: false },
      undefined,
      catalog.functionsByToolName
    )
    expect(duty['responseTraceCollector'].snapshot({}).toolCalls[0]).toMatchObject({
      ...displayNames,
      status: 'preparing',
      preparationStartedAt: 1_000
    })
    expect(onProgressEvent).toHaveBeenCalledWith({
      type: 'tool_call',
      toolCall: expect.objectContaining({
        ...displayNames, status: 'preparing', preparationStartedAt: 1_000
      })
    })
    expect(onProgressEvent.mock.calls.filter(([event]) =>
      event.type === 'tool_call' && event.toolCall.status === 'preparing'
    )).toHaveLength(2)
    expect(duty['responseTraceCollector'].snapshot({}).inferences).toEqual([
      expect.objectContaining({
        attemptId: 'weather-attempt', phase: 'agent', elapsedMs: 500,
        streamOpenMs: 50, firstToolInputMs: 300
      })
    ])
    const rejection = 'Duplicate call blocked: reuse the existing weather observation.'
    duty['closeStreamedToolCall'](call.id, rejection)
    duty['closeStreamedToolCalls']()
    expect(duty['responseTraceCollector'].snapshot({}).toolCalls[0]).toMatchObject({
      ...displayNames,
      status: 'error', errorMessage: rejection, input: call.function.arguments
    })
    expect(duty['responseTraceCollector'].snapshot({}).toolCalls[1]).toMatchObject({
      status: 'error', errorMessage: 'This proposed tool call was not executed.'
    })
    expect(onProgressEvent).toHaveBeenCalledWith({
      type: 'tool_call',
      toolCall: expect.objectContaining({ status: 'error', errorMessage: rejection })
    })

    now.mockReturnValue(2_000)
    duty['responseTraceCollector'].record({
      type: 'tool_call',
      toolCall: { id: call.id, name: callable.qualifiedName, status: 'success' }
    })
    transcript.push(
      { role: 'assistant', content: '', toolCalls: [call] },
      {
        role: 'tool',
        toolCallId: call.id,
        toolName: CALLABLE_TOOL_NAME,
        content: 'Sunny.'
      }
    )
    now.mockReturnValue(3_000)
    await duty['callAgentModel'](
      transcript,
      'Check the weather.',
      catalog.tools,
      { isRecoveryAttempt: false }
    )

    const events = coreMocks.emitToChatClients.mock.calls
      .filter(([event]) => event === 'llm-reasoning-token')
      .map(([, payload]) => payload)
    expect(events).toHaveLength(4)
    expect(events[0].generationId).toBe(events[1].generationId)
    expect(events[2].generationId).toBe(events[3].generationId)
    expect(events[2].generationId).not.toBe(events[0].generationId)
    const trace = duty['responseTraceCollector'].snapshot({})
    expect(trace.reasoning).toEqual([
      {
        id: events[0].generationId,
        text: 'Checking the weather.',
        planStepId: null,
        phase: 'agent',
        startedAt: 1_000
      },
      {
        id: events[2].generationId,
        text: 'Reading the result.',
        planStepId: null,
        phase: 'agent',
        startedAt: 3_000
      }
    ])
  })

  it.each(['model', 'tool'])('does not recover or verify after cancellation during %s execution', async (phase) => {
    const controller = new AbortController()
    const reason = new Error('Owner canceled')
    const callModel = vi.fn(async () => {
      if (phase === 'model') {
        controller.abort(reason)
        throw new AgentModelProviderError('Interrupted inference', true)
      }
      return { toolCalls: [toolCall('lookup', CALLABLE_TOOL_NAME, { query: 'weather' })] }
    })
    const executeFunction = vi.fn(async () => {
      controller.abort(reason)
      throw reason
    })
    await expect(runAgentLoopWithCompletionReview({
      signal: controller.signal, transcript: [{ role: 'user', content: 'Check the weather.' }],
      catalog: createCatalog(), callModel, executeFunction,
      loadAgentSkill: async () => null
    })).rejects.toBe(reason)
    expect(callModel).toHaveBeenCalledTimes(1)
    expect(executeFunction).toHaveBeenCalledTimes(phase === 'tool' ? 1 : 0)
  })

  beforeEach(() => {
    vi.clearAllMocks()
    coreMocks.getFlattenedTools.mockReturnValue([])
    coreMocks.resolveToolById.mockReturnValue(null)
    coreMocks.getToolFunctions.mockReturnValue(null)
  })

  it('retains provider reasoning through tool exchanges and continuation', async () => {
    const reasoning = 'The lookup is needed to answer the question.'
    const reasoningItems: ProviderReasoningItem[] = [{
      provider: LLMProviders.OpenAI, id: 'rs_lookup', text: '',
      encryptedContent: 'encrypted-lookup'
    }]
    const callModel = vi.fn()
      .mockResolvedValueOnce({ reasoning, reasoningItems,
        toolCalls: [toolCall('lookup', CALLABLE_TOOL_NAME, { query: 'weather' })] })
      .mockImplementationOnce(async (messages) => {
        expect(messages).toContainEqual(expect.objectContaining({ role: 'assistant', reasoning, reasoningItems }))
        return { textContent: 'It is sunny.', reasoning: 'The lookup confirms sunny weather.' }
      })
    const prepareContinuation = vi.fn(async (state) => structuredClone(state.transcript))
    const result = await runAgentLoop({
      transcript: [{ role: 'user', content: 'Check the weather.' }],
      catalog: createCatalog(), callModel, prepareContinuation,
      maxIterations: 2, finishingIterations: 1,
      executeFunction: async () => ({ execution: {
        function: callable.qualifiedName, status: 'success', observation: 'Sunny.'
      } }),
      loadAgentSkill: async () => null
    })
    expect(prepareContinuation).toHaveBeenCalledOnce()
    expect(result.transcript.at(-1)).toMatchObject({
      role: 'assistant', content: 'It is sunny.', reasoning: 'The lookup confirms sunny weather.'
    })
  })

  it('emits tool-accompanying progress and retains collection details through continuation', async () => {
    const steps = [{ label: 'Retrieve requested documents', status: 'in_progress',
      details: 'Verified item A; next list page 2. Enumeration is not complete.' }]
    const onProgressMessage = vi.fn()
    const prepareContinuation = vi.fn(async (state) => {
      expect(state.trackedSteps).toEqual(steps)
      return state.transcript
    })
    const result = await runLongAgentTurn({
      transcript: [{ role: 'user', content: 'Retrieve all documents.' }], catalog: createCatalog(),
      maxIterations: 2, finishingIterations: 1, prepareContinuation, onProgressMessage,
      callModel: vi.fn()
        .mockResolvedValueOnce({ textContent: 'Item A is verified. I am checking the next page.',
          toolCalls: [toolCall('plan', AGENT_PLAN_TOOL_NAME, { steps })] })
        .mockResolvedValueOnce({ textContent: 'The next page is unavailable.' })
        .mockResolvedValueOnce({ textContent: JSON.stringify({ status: 'blocked', reason: 'The service is offline.' }) }),
      executeFunction: vi.fn(), loadAgentSkill: async () => null
    })
    expect(onProgressMessage).toHaveBeenCalledExactlyOnceWith('Item A is verified. I am checking the next page.')
    expect(prepareContinuation).toHaveBeenCalledOnce()
    expect(result.trackedSteps).toEqual(steps)
    expect(result.transcript).toContainEqual(expect.objectContaining({
      role: 'assistant', content: 'Item A is verified. I am checking the next page.'
    }))
  })

  it('continues an incomplete invoice answer without replaying the downloaded item', async () => {
    const catalog = createCatalog()
    const transcript: AgentToolTranscriptMessage[] = [
      { role: 'user', content: 'Download all August invoices.' },
      {
        role: 'user',
        content: 'Include September too. Keep the original filenames.'
      }
    ]

    catalog.tools.push({
      type: 'function',
      function: {
        name: AGENT_TOOLKIT_LOADER_NAME,
        description: 'The full discovery catalog is unrelated to completion review.',
        parameters: { type: 'object', properties: {} }
      }
    })
    const initialExecutionHistory = [{
      function: callable.qualifiedName, status: 'success',
      observation: 'Verified invoice-0003.pdf. Other requested invoices remain.',
      requestedToolInput: JSON.stringify({ query: 'invoice-0003' })
    }]
    const draft =
      'I downloaded one invoice. The remaining invoices are not downloaded yet.'
    const progressMessage = 'I verified the first invoice and will download the remaining ones.'
    const onProgressMessage = vi.fn()
    const callModel = vi.fn()
      .mockResolvedValueOnce({ textContent: draft })
      .mockResolvedValueOnce({ textContent: JSON.stringify({ status: 'continue', reason: 'Invoice 0003 is verified. Download the remaining August and September invoices.' }) })
      .mockImplementationOnce(async () => {
        expect(onProgressMessage).not.toHaveBeenCalled()

        return {
          textContent: progressMessage,
          toolCalls: [
            toolCall('remaining', CALLABLE_TOOL_NAME, {
              query: 'remaining-invoices'
            })
          ]
        }
      })
      .mockResolvedValueOnce({ textContent: 'All requested invoices are downloaded and verified.' })
      .mockResolvedValueOnce({ textContent: JSON.stringify({ status: 'complete', reason: 'All requested invoices have verified files.' }) })
    const executeFunction = vi.fn(async () => ({ execution: {
      function: callable.qualifiedName, status: 'success',
      observation: 'Remaining August and September invoice files verified.',
      requestedToolInput: JSON.stringify({ query: 'remaining-invoices' })
    } }))
    const result = await runLongAgentTurn({
      transcript: structuredClone(transcript),
      catalog, initialExecutionHistory, callModel, executeFunction,
      onProgressMessage,
      loadAgentSkill: async () => null
    })

    expect(result.intent).toBe('answer')
    expect(result.answer).toBe('All requested invoices are downloaded and verified.')
    expect(onProgressMessage).toHaveBeenCalledExactlyOnceWith(progressMessage)
    expect(executeFunction).toHaveBeenCalledExactlyOnceWith(
      callable,
      JSON.stringify({ query: 'remaining-invoices' }),
      undefined,
      'remaining'
    )
    expect(callModel.mock.calls[1]?.[1]).toEqual([])
    expect(callModel.mock.calls[1]?.[2]).toMatchObject({ isCompletionReview: true })
    expect(
      callModel.mock.calls[1]?.[0].slice(0, transcript.length)
    ).toEqual(transcript)
    const review = JSON.parse(callModel.mock.calls[1]?.[0].at(-2).content)

    expect(review.loaded_functions).toEqual([callable.qualifiedName])
    expect(review.tool_evidence).toContainEqual(expect.objectContaining({
      requested_input: JSON.stringify({ query: 'invoice-0003' }),
      observation: expect.stringContaining('Verified invoice-0003.pdf.')
    }))
    expect(JSON.stringify(callModel.mock.calls[2]?.[0])).toContain('Invoice 0003 is verified')
  })

  it('reviews a draft against active memory without reviving cleared facts or replaying unrelated context', async () => {
    const active = { content: 'The delivery goes to the studio.', expiresAt: new Date(Date.now() + 60_000).toISOString() }
    const expired = { content: 'The studio is closed.', expiresAt: new Date(0).toISOString() }
    const callModel = vi.fn()
      .mockResolvedValueOnce({ textContent: 'I used the studio address.' })
      .mockResolvedValueOnce({ textContent: JSON.stringify({ status: 'complete', reason: 'Verified.' }) })

    await runLongAgentTurn({
      transcript: [
        { role: 'user', content: 'Which address did you use?' },
        {
          role: 'user', content: '', runtimeContext: {
            relevant_facts: [{ content: 'Use the old office.' }],
            temporary_context: [expired, active],
            temporary_context_has_more: true,
            persona: 'Unrelated instructions'
          }
        },
        { role: 'user', content: '', runtimeContext: { relevant_facts: [] } }
      ],
      initialExecutionHistory: [{
        function: callable.qualifiedName, status: 'success', observation: 'Delivery destination confirmed.'
      }],
      catalog: createCatalog(), callModel, executeFunction: vi.fn(), loadAgentSkill: async () => null
    })

    const review = JSON.parse(callModel.mock.calls[1]?.[0].at(-2).content)
    expect(review.temporary_context).toEqual([active])
    expect(review.temporary_context_has_more).toBe(true)
    expect(review.relevant_facts).toBeUndefined()
    expect(review.persona).toBeUndefined()
  })

  it('uses spare review space for complete command evidence without losing the operation', async () => {
    const command = toolCall('scan', 'operating_system_control__shell__executeCommand', {
      command: 'cat manifest.csv'
    })
    const stdout = Array.from({ length: 800 }, (_, index) => `item-${index},verified`).join('\n')
    const observation = JSON.stringify({
      status: 'success', data: { output: { result: {
        success: true, returncode: 0, commandSucceeded: true, stdout, stderr: ''
      } } }
    })
    const callModel = vi.fn()
      .mockResolvedValueOnce({ textContent: 'The manifest is verified.' })
      .mockResolvedValueOnce({ textContent: JSON.stringify({ status: 'complete', reason: 'Verified.' }) })

    await runLongAgentTurn({
      transcript: [
        { role: 'user', content: 'Check the manifest.' },
        { role: 'assistant', content: '', toolCalls: [command] },
        { role: 'tool', toolName: command.function.name, toolCallId: command.id, content: observation }
      ],
      catalog: createCatalog(), executeFunction: vi.fn(), loadAgentSkill: async () => null,
      callModel
    })

    const evidence = JSON.parse(callModel.mock.calls[1]?.[0].at(-2).content).tool_evidence
    expect(evidence[0]).toMatchObject({
      requested_input: { command: 'cat manifest.csv' },
      observation: stdout
    })
    expect(JSON.stringify(evidence).length).toBeLessThanOrEqual(TOOL_RESULT_INLINE_MAX_CHARS)
  })

  it('reviews the submitted document alongside its source and receipt within budget', async () => {
    const content = 'Verified item and source.\n'.repeat(400)
    const source = 'Reviewed source row.\n'.repeat(100)
    const read = toolCall('source', 'file_system__file__read', { path: 'source.txt' })
    const observation = JSON.stringify({
      status: 'success',
      data: {
        toolkit_id: 'file_system', tool_id: 'file', function_name: 'read',
        output: { result: { success: true, data: {
          path: '/project/source.txt', content: source, modelContextId: 'source',
          offsetChars: 0, returnedChars: source.length, totalChars: source.length, truncated: false
        } } }
      }
    })
    const write = toolCall('write', 'file_system__file__write', {
      path: 'report.md', content,
      [AGENT_TOOL_CALL_TITLE_ARGUMENT_NAME]: 'Save report'
    })
    const receipt = JSON.stringify({
      status: 'success', output_log_path: '/logs/write.json',
      data: {
        toolkit_id: 'file_system', tool_id: 'file', function_name: 'write',
        output: { result: { success: true, data: { path: '/project/report.md', bytesWritten: content.length } } }
      }
    })
    const callModel = vi.fn()
      .mockResolvedValueOnce({ textContent: 'I saved the report.' })
      .mockResolvedValueOnce({ textContent: JSON.stringify({ status: 'complete', reason: 'Verified.' }) })

    await runLongAgentTurn({
      transcript: [
        { role: 'user', content: 'Save the verified report.' },
        { role: 'assistant', content: '', toolCalls: [read] },
        { role: 'tool', toolName: read.function.name, toolCallId: read.id, content: observation },
        { role: 'assistant', content: '', toolCalls: [write] },
        { role: 'tool', toolName: write.function.name, toolCallId: write.id, content: receipt }
      ],
      catalog: createCatalog(), executeFunction: vi.fn(), loadAgentSkill: async () => null,
      callModel
    })

    const evidence = JSON.parse(callModel.mock.calls[1]?.[0].at(-2).content).tool_evidence
    expect(JSON.stringify(evidence).length).toBeLessThanOrEqual(TOOL_RESULT_INLINE_MAX_CHARS)
    expect(evidence[0]).toMatchObject({ path: '/project/source.txt', observation: source })
    expect(evidence[1]).toMatchObject({
      tool: write.function.name, status: 'success', artifact: '/logs/write.json'
    })
    expect(evidence[1].observation).toEqual({ data: { output: JSON.parse(receipt).data.output } })
    expect(evidence[1].requested_input).toEqual({ path: 'report.md', content })
  })

  it.each([false, true])('reviews search coverage and keeps diagnostics for incomplete listings (truncated %s)', async (truncated) => {
    const search = toolCall('inventory', 'file_system__ripgrep__listFiles', { paths: ['/docs'] })
    const result = {
      files: [{ text: '/docs/report.txt' }],
      summary: { complete: true, returnedRecords: 1 },
      preview: { truncated },
      truncated: false
    }
    const content = JSON.stringify({
      status: 'success', execution: { id: 'saved', state: 'completed', progress: { message: 'Last batch' } },
      data: { output: { result } }
    })
    const callModel = vi.fn()
      .mockResolvedValueOnce({ textContent: 'I found report.txt.' })
      .mockResolvedValueOnce({ textContent: JSON.stringify({ status: 'complete', reason: 'Verified.' }) })

    await runLongAgentTurn({
      transcript: [
        { role: 'user', content: 'Find reports in docs.' },
        { role: 'assistant', content: '', toolCalls: [search] },
        { role: 'tool', toolName: search.function.name, toolCallId: search.id, content }
      ],
      catalog: createCatalog(), executeFunction: vi.fn(), loadAgentSkill: async () => null, callModel
    })

    const [entry] = JSON.parse(callModel.mock.calls[1]?.[0].at(-2).content).tool_evidence
    expect(entry.execution_id).toBe('saved')
    expect(entry.requested_input).toBe(search.function.arguments)
    expect(entry.observation).toBe(truncated ? content : JSON.stringify(result))
  })

  it('keeps earlier source evidence when the verified batches fit together in review', async () => {
    const source = 'Source record with verified authorization.\n'.repeat(120)
    const batchSize = 250
    const calls = Array.from({ length: 4 }, (_, page) =>
      toolCall(`batch-${page}`, CALLABLE_TOOL_NAME, { page })
    )
    const callModel = vi.fn()
      .mockResolvedValueOnce({ textContent: 'I verified all batches.' })
      .mockResolvedValueOnce({ textContent: JSON.stringify({ status: 'complete', reason: 'Verified.' }) })

    await runLongAgentTurn({
      initialExecutionHistory: [
        { function: callable.qualifiedName, status: 'success', observation: source }
      ],
      transcript: [
        { role: 'user', content: 'Verify each batch against the authorized source.' },
        { role: 'assistant', content: '', toolCalls: calls },
        ...calls.map((call, page) => ({
          role: 'tool' as const, toolName: call.function.name, toolCallId: call.id,
          content: JSON.stringify({
            status: 'success', output_log_path: `/logs/${call.id}`,
            data: {
              toolkit_id: 'test', tool_id: 'lookup', function_name: 'run',
              rows: Array.from({ length: batchSize }, (_, row) => ({
                id: page * batchSize + row, ok: true
              }))
            }
          })
        }))
      ],
      catalog: createCatalog(), executeFunction: vi.fn(), loadAgentSkill: async () => null,
      callModel
    })

    const evidence = JSON.parse(callModel.mock.calls[1]?.[0].at(-2).content).tool_evidence
    expect(JSON.stringify(evidence).length).toBeLessThanOrEqual(TOOL_RESULT_INLINE_MAX_CHARS)
    expect(evidence[0].observation).toBe(source)
    for (const [page, call] of calls.entries()) {
      const batch = evidence[page + 1]
      expect(batch.artifact).toBe(`/logs/${call.id}`)
      expect(batch.observation.data.rows).toHaveLength(batchSize)
    }
  })

  it('reviews the browser source and its full output path before repeated script metadata', async () => {
    const source = 'Verified extraction from the article.'
    const read = toolCall('read', 'browser_use__browser-use__run', { code: 'read()' })
    const observation = JSON.stringify({ status: 'success', data: {
      input: 'x'.repeat(10_000),
      output: { result: { success: true, stdout: source, output_truncated: true, full_output_path: '/full.json' } }
    } })
    const result = await runLongAgentTurn({
      transcript: [
        { role: 'user', content: 'Summarize the article.' },
        { role: 'assistant', content: '', toolCalls: [read] },
        { role: 'tool', toolName: read.function.name, toolCallId: read.id, content: observation }
      ],
      catalog: createCatalog(), executeFunction: vi.fn(), loadAgentSkill: async () => null,
      callModel: async (messages, _tools, options) => {
        if (!options.isCompletionReview) return { textContent: source }
        const evidence = JSON.parse(messages.at(-2)!.content).tool_evidence
        expect(JSON.stringify(evidence)).toContain(source)
        expect(JSON.stringify(evidence)).toContain('/full.json')
        expect(JSON.stringify(evidence).length).toBeLessThanOrEqual(TOOL_RESULT_INLINE_MAX_CHARS)
        return { textContent: JSON.stringify({ status: 'complete', reason: 'Verified.' }) }
      }
    })
    expect(result.answer).toBe(source)
  })

  it('keeps recovered proof visible during completion review after a long tool history', async () => {
    const receipt = 'The archive checksum matches the signed receipt.'
    const observation = JSON.stringify({
      status: 'success',
      output_log_path: '/artifacts/receipt',
      data: { before: 'x'.repeat(1_800), receipt, after: 'x'.repeat(1_800) }
    })
    const initialExecutionHistory = Array.from({ length: 48 }, (_, index) => ({
      function: callable.qualifiedName,
      status: 'success' as const,
      observation: JSON.stringify({
        status: 'success',
        output_log_path: `/artifacts/search-${index}`,
        data: '\\"'.repeat(1_000)
      })
    }))
    const executeFunction = vi.fn(async () => ({
      execution: { function: callable.qualifiedName, status: 'success' as const, observation }
    }))
    const callModel = vi.fn()
      .mockResolvedValueOnce({ textContent: 'I checked the archive.' })
      .mockResolvedValueOnce({ textContent: JSON.stringify({
        status: 'continue', reason: 'Recover the signed receipt.'
      }) })
      .mockResolvedValueOnce({
        toolCalls: [toolCall('receipt', CALLABLE_TOOL_NAME, { query: 'signed receipt' })]
      })
      .mockResolvedValueOnce({ textContent: 'I verified the archive.' })
      .mockImplementationOnce(async (messages) => {
        const { tool_evidence: evidence } = JSON.parse(messages.at(-2).content)

        expect(Array.isArray(evidence)).toBe(true)
        expect(JSON.stringify(evidence).length).toBeLessThanOrEqual(TOOL_RESULT_INLINE_MAX_CHARS)
        expect(evidence).toContainEqual(expect.objectContaining({ artifact: '/artifacts/search-0' }))
        expect(evidence).toContainEqual(expect.objectContaining({
          artifact: '/artifacts/receipt',
          observation
        }))

        return { textContent: JSON.stringify({
          status: 'continue', reason: 'Include the verified checksum outcome in the answer.'
        }) }
      })
      .mockResolvedValueOnce({ textContent: receipt })
      .mockResolvedValueOnce({ textContent: JSON.stringify({
        status: 'complete', reason: 'The answer reports the verified outcome.'
      }) })
    const result = await runLongAgentTurn({
      transcript: [{ role: 'user', content: 'Verify the archive against its receipt.' }],
      catalog: createCatalog(),
      initialExecutionHistory,
      executeFunction,
      callModel,
      loadAgentSkill: async () => null
    })

    expect(result.intent).toBe('answer')
    expect(result.answer).toBe(receipt)
    expect(executeFunction).toHaveBeenCalledOnce()
  })

  it.each([
    { scenario: 'current window', state: {}, focused: true },
    { scenario: 'usable tree without a window ID', state: { window_id: undefined }, focused: false },
    { scenario: 'usable tree on a degraded window', state: { degraded: true }, focused: false },
    { scenario: 'usable tree without a valid screenshot', state: { screenshot_frame_valid: false }, focused: false },
    { scenario: 'receipt without a tree or screenshot', state: { element_count: 0 }, focused: false }
  ])('leaves verification to the acting model for a $scenario', async ({ state, focused }) => {
    const catalog = createCatalog()
    const name = 'computer_use__cua__observe'
    const observe = {
      ...callable, toolkitId: 'computer_use', toolId: 'cua', functionName: 'observe',
      qualifiedName: 'computer_use.cua.observe'
    }
    catalog.functionsByToolName.set(name, observe)
    catalog.loadedToolkitIds.add(observe.toolkitId)
    const observation = JSON.stringify({
      status: 'success',
      data: { output: { result: { success: true, result: {
        pid: 23, window_id: 43, snapshot_id: 'current', tree_markdown: 'AXStaticText Ready',
        element_count: 1, ...state
      } } } }
    })
    const onCompletionReview = vi.fn()
    const result = await runLongAgentTurn({
      transcript: [{ role: 'user', content: 'Read the status in the active window.' }],
      catalog, onCompletionReview,
      callModel: async (messages, tools, options) => {
        if (options.isCompletionReview) {
          return { textContent: JSON.stringify({ status: 'complete', reason: 'Status is visible.' }) }
        }
        return new DesktopInteractionLoop().next(messages, tools, options, async (_, request) => {
          if (!messages.some((message) => message.role === 'tool')) {
            return { toolCalls: [toolCall('read', name, { query: 'status',
              [AGENT_TOOL_CALL_TITLE_ARGUMENT_NAME]: 'Read status' })] }
          }
          expect(Boolean(request.interactionFocus)).toBe(focused)
          expect(Boolean(request.deferAnswerStream)).toBe(false)
          return { textContent: focused ? 'Ready' : 'I could not verify the status.' }
        }, vi.fn())
      },
      executeFunction: async () => ({
        execution: { function: observe.qualifiedName, status: 'success', observation }
      }),
      loadAgentSkill: async () => null
    })
    expect(result.answer).toBe(focused ? 'Ready' : 'I could not verify the status.')
    expect(onCompletionReview).not.toHaveBeenCalled()
  })

  it.each([
    { action: 'fill', receipt: { effect: 'observed' }, result: { value_verified: true }, uncertain: false },
    { action: 'fill', receipt: { effect: 'observed' }, result: {}, uncertain: true },
    { action: 'click', receipt: { effect: 'unverifiable' }, result: { page_changed: true }, uncertain: true },
    { action: 'click', receipt: { effect: 'observed' }, result: { control_focused: true }, uncertain: true }
  ])('lets the acting model report the outcome of a long $action turn ($result)', async ({ action, receipt, result, uncertain }) => {
    const tab = 'active'
    const target = { selector: '#name' }
    const act = toolCall('edit', 'browser_use__browser-use__act', { tab_id: tab, action, target,
      ...(action === 'fill' ? { value: 'Maya' } : {}) })
    const observation = { tab_id: tab, state_id: 'latest', url: 'https://example.org/', items: [target] }
    const runtime = { success: true, observation, result, browser_actions: [{
      tab_id: tab, state_id: 'latest', action, target, success: true, ...receipt
    }] }
    const calls: string[] = []
    const outcome = await runLongAgentTurn({
      transcript: [
        { role: 'user', content: 'Enter Maya in the name field.' },
        { role: 'assistant', content: '', toolCalls: [act] },
        { role: 'tool', toolName: act.function.name, toolCallId: act.id,
          content: JSON.stringify({ status: 'success', data: { output: { result: runtime } } }) }
      ],
      catalog: createCatalog(), executeFunction: vi.fn(), loadAgentSkill: async () => null,
      callModel: async (messages, tools, options) => {
        if (options.isCompletionReview) {
          calls.push('review')
          return { textContent: JSON.stringify({ status: 'complete', reason: 'Checked.' }) }
        }
        return new DesktopInteractionLoop().next(messages, tools, options, async (_, request) => {
          calls.push(request.interactionFocus ?? 'full')
          return { textContent: uncertain ? 'I could not confirm the name.' : 'Entered Maya.' }
        }, vi.fn())
      }
    })
    expect(outcome.answer).toBe(uncertain ? 'I could not confirm the name.' : 'Entered Maya.')
    expect(calls).toEqual(['browser'])
  })

  it.each(['browser_use__browser-use__run', 'computer_use__cua__act', CALLABLE_TOOL_NAME])(
    'scopes approval guidance to UI tools before focus and during recovery (%s)', async (name) => {
      const history: AgentToolTranscriptMessage[] = [{ role: 'user', content: 'Prepare a draft.' }]
      const tools: OpenAITool[] = [{ type: 'function', function: { name, parameters: { type: 'object' } } }]
      const loop = new DesktopInteractionLoop()
      for (const isRecoveryAttempt of [false, true]) {
        await loop.next(history, tools, { isRecoveryAttempt }, async (messages, options) => {
          expect(options.interactionFocus).toBeUndefined()
          const last = messages.at(-1)
          expect(last?.role === 'user' && last.runtimeContext?.['interaction_approval'])
            .toBe(name === CALLABLE_TOOL_NAME ? undefined : INTERACTION_APPROVAL)
          return { textContent: 'Draft ready.' }
        }, vi.fn())
        expect(history).toHaveLength(1)
      }
    }
  )

  it.each([false, true])('retains a standalone owner question and rejects mixed browser input (mixed=%s)', async (mixed) => {
    const name = 'browser_use__browser-use__inspect'
    const history: AgentToolTranscriptMessage[] = [
      { role: 'user', content: 'Prepare a public announcement.' },
      { role: 'assistant', content: '', toolCalls: [toolCall('inspect', name, {})] },
      { role: 'tool', toolName: name, toolCallId: 'inspect', content: JSON.stringify({
        status: 'success', data: { output: { result: { success: true, observation: {
          tab_id: 'tab', state_id: 'draft', url: 'https://example.org', items: [{ selector: '#publish' }]
        } } } }
      }) }
    ]
    const ask = toolCall('ask', AGENT_CLARIFICATION_TOOL_NAME, { question: 'Publish this announcement?', confirmation: true })
    const send = toolCall('submit', 'browser_use__browser-use__act', { action: 'click', tab_id: 'tab', ref: 'publish' })
    const tools: OpenAITool[] = [name, ask.function.name, send.function.name].map((tool) => ({
      type: 'function', function: { name: tool, parameters: { type: 'object' } }
    }))
    const decisions: string[] = []
    const skipped = vi.fn()
    const result = await new DesktopInteractionLoop().next(history, tools, { isRecoveryAttempt: false },
      async (_, options) => {
        decisions.push(options.interactionFocus ?? 'full')
        return { toolCalls: mixed && options.interactionFocus ? [ask, send] : [ask] }
      }, skipped)
    expect(result?.toolCalls).toEqual([ask])
    expect(decisions).toEqual(mixed ? ['browser', 'full'] : ['browser'])
    expect(skipped).toHaveBeenCalledTimes(mixed ? 2 : 0)
  })

  it.each(['desktop', 'browser'])('switches from %s with one inspection and no cross-interface input', async (mode) => {
    const native = 'computer_use__cua__observe'
    const web = 'browser_use__browser-use__inspect'
    const [source, destination] = mode === 'desktop' ? [native, web] as const : [web, native] as const
    const input = destination.slice(0, destination.lastIndexOf('__')) + '__act'
    const functions = new Map<string, AgentCallableFunction>()
    const tools: OpenAITool[] = ['load_toolkit', source, destination, input].map((name) => {
      const [toolkitId, toolId, functionName] = name.split('__')
      if (toolkitId && toolId && functionName) {
        functions.set(name, { ...callable, toolkitId, toolId, functionName, qualifiedName: name.replaceAll('__', '.') })
      }
      return { type: 'function', function: { name, description: name, parameters: { type: 'object' } } }
    })
    const state = mode === 'desktop'
      ? { result: { pid: 23, window_id: 43, snapshot_id: 'current', tree_markdown: 'Ready', element_count: 1 } }
      : { observation: { tab_id: 'tab', state_id: 'page', url: 'https://example.org', items: [{ selector: '#next' }] } }
    const history: AgentToolTranscriptMessage[] = [
      { role: 'user', content: 'Compare the page with the document.' },
      { role: 'assistant', content: '', toolCalls: [toolCall('read', source, {})] },
      { role: 'tool', toolName: source, toolCallId: 'read', content: JSON.stringify({
        status: 'success', data: { output: { result: { success: true, ...state } } }
      }) }
    ]
    const inspect = toolCall('switch', destination, {})
    const calls: string[] = []
    const result = await new DesktopInteractionLoop().next(history, tools, { isRecoveryAttempt: false },
      async (_, options, available) => {
        calls.push(options.interactionFocus ?? 'full')
        expect(available.map((tool) => tool.function.name)).toEqual(['load_toolkit', source, destination])
        return { toolCalls: [inspect] }
      }, () => { throw new Error('Unexpected reconsideration') }, functions)
    expect(result?.toolCalls).toEqual([inspect])
    expect(calls).toEqual([mode])
  })

  it.each(['same', 'redirect', 'mixed'])('keeps the originating tab inspectable after native history shrinks (%s)', async (scenario) => {
    const redirect = scenario === 'redirect'
    const web = 'browser_use__browser-use__inspect'
    const native = 'computer_use__cua__observe'
    const functions = new Map<string, AgentCallableFunction>()
    const tools: OpenAITool[] = ['load_toolkit', web, native, 'browser_use__browser-use__act'].map((name) => {
      const [toolkitId, toolId, functionName] = name.split('__')
      if (toolkitId && toolId && functionName) {
        functions.set(name, { ...callable, toolkitId, toolId, functionName, qualifiedName: name.replaceAll('__', '.') })
      }
      return { type: 'function', function: { name, description: name, parameters: { type: 'object' } } }
    })
    const loop = new DesktopInteractionLoop()
    const history: AgentToolTranscriptMessage[] = [{ role: 'user', content: 'Check the attachment.' }]
    const tab = (url: string): object => ({ observation: {
      tab_id: 'source', state_id: 'state', url, items: [{ selector: '#file' }]
    } })
    const add = (call: OpenAIToolCall, result: object): void => {
      history.push({ role: 'assistant', content: '', toolCalls: [call] }, {
        role: 'tool', toolName: call.function.name, toolCallId: call.id, content: JSON.stringify({
          status: 'success', output_log_path: call.id, data: { output: { result: { success: true, ...result } } }
        })
      })
    }
    const url = 'https://example.org/'
    add(toolCall('start', web, {}), tab(url))
    for (const id of ['first', 'second']) {
      const read = toolCall(id, native, {})
      await loop.next(history, tools, { isRecoveryAttempt: false }, async () => ({ toolCalls: [read] }), () => {}, functions)
      add(read, { result: { pid: 3, window_id: 4, snapshot_id: id, elements_complete: true,
        tree_markdown: 'Ready', element_count: 1 } })
    }
    const closed: string[] = []
    const inspected = await loop.next(history, tools, { isRecoveryAttempt: false }, async (view, options, available) => {
      expect(options.interactionFocus).toBe('desktop')
      expect(view[4]).not.toBe(history[4])
      expect(available.map((tool) => tool.function.name)).toEqual(['load_toolkit', web, native])
      const read = toolCall('return', web, {})
      const input = toolCall('premature', 'browser_use__browser-use__act', { tab_id: 'source' })
      return { toolCalls: scenario === 'mixed' ? [read, input] : [read] }
    }, (id) => closed.push(id), functions)
    expect(closed).toEqual(scenario === 'mixed' ? ['premature'] : [])
    expect(inspected?.toolCalls).toHaveLength(1)
    const call = inspected!.toolCalls![0]!
    expect(JSON.parse(call.function.arguments)).toEqual({ tab_id: 'source' })
    add(call, tab(redirect ? 'https://other.example/' : url))
    await loop.next(history, tools, { isRecoveryAttempt: false }, async (_, options) => {
      expect(options.interactionFocus).toBe(redirect ? undefined : 'browser')
      return { textContent: 'Checked.' }
    }, () => {}, functions)
  })

  it.each(['closed', 'still open', 'changed device', 'changed process', 'unavailable', 'redirect', 'interrupted'])(
    'refreshes only the originating browser tab after a verified picker return (%s)', async (scenario) => {
      const web = 'browser_use__browser-use__inspect'
      const observe = 'computer_use__cua__observe'
      const confirm = 'computer_use__cua__press_buttons'
      const functions = new Map<string, AgentCallableFunction>()
      const tools: OpenAITool[] = [web, observe, confirm].map((name) => {
        const [toolkitId, toolId, functionName] = name.split('__')
        functions.set(name, { ...callable, toolkitId: toolkitId!, toolId: toolId!, functionName: functionName!,
          qualifiedName: name.replaceAll('__', '.') })
        return { type: 'function', function: { name, description: name, parameters: { type: 'object' } } }
      })
      let device = 'original'
      const loop = new DesktopInteractionLoop(() => device)
      const history: AgentToolTranscriptMessage[] = [{ role: 'user', content: 'Attach the selected document.' }]
      const add = (call: OpenAIToolCall, result: object): void => {
        history.push({ role: 'assistant', content: '', toolCalls: [call] }, {
          role: 'tool', toolName: call.function.name, toolCallId: call.id,
          content: JSON.stringify({ status: 'success', data: { output: { result: { success: true, ...result } } } })
        })
      }
      const page = { tab_id: 'source', url: 'https://example.org/', state_id: 'initial', items: [{ selector: '#upload' }] }
      add(toolCall('start', web, {}), { observation: page })
      const options = { isRecoveryAttempt: false }
      const frame = { pid: 3, window_id: 4, snapshot_id: 'sheet', tree_markdown: 'Open', element_count: 1 }
      const read = toolCall('read', observe, {})
      await loop.next(history, tools, options, async () => ({ toolCalls: [read] }), () => {}, functions)
      add(read, { result: frame })
      const click = toolCall('confirm', confirm, { pid: 3, window_id: 4, buttons: ['Open'] })
      await loop.next(history, tools, options, async () => ({ toolCalls: [click] }), () => {}, functions)
      add(click, { post_action_state: { ...frame, pid: scenario === 'changed process' ? 7 : 3,
        window_id: 5, snapshot_id: 'parent',
        open_panel_closed: scenario !== 'still open' } })
      if (scenario === 'changed device') {
        device = 'other'
      }
      if (scenario === 'interrupted') {
        history.push({ role: 'user', content: 'Stop.' })
      }
      const decide = vi.fn(async () => ({ textContent: 'Check the current state.' }))
      const next = await loop.next(history, scenario === 'unavailable' ? [] : tools, options, decide, () => {}, functions)
      if (scenario !== 'closed' && scenario !== 'redirect') {
        expect(next?.toolCalls).toBeUndefined()
        expect(decide).toHaveBeenCalledOnce()
        return
      }
      expect(decide).not.toHaveBeenCalled()
      expect(next?.toolCalls).toHaveLength(1)
      const inspection = next!.toolCalls![0]!
      expect(inspection.function.name).toBe(web)
      expect(JSON.parse(inspection.function.arguments)).toEqual({ tab_id: page.tab_id })
      add(inspection, { observation: { ...page, state_id: 'fresh', url: scenario === 'redirect' ? 'https://other.example/' : page.url } })
      await loop.next(history, tools, options, async (_, request) => {
        expect(request.interactionFocus).toBe(scenario === 'redirect' ? undefined : 'browser')
        return { textContent: 'Checked.' }
      }, () => {}, functions)
    }
  )

  it.each(['native', 'browser', 'file then native'])('uses the final interaction mode for %s after earlier failure or mixed work', async (mode) => {
    const mixed = mode === 'file then native'
    const failed = toolCall('attempt', mixed ? 'file_system__file__read' : 'computer_use__cua__act', { target: { pid: 23, window_id: 42 } })
    const read = toolCall('read', mode === 'browser' ? 'browser_use__browser-use__inspect' : 'computer_use__cua__observe', {})
    const state = mode === 'browser'
      ? { observation: { tab_id: 'tab', state_id: 'page', url: 'https://example.org', text: 'Saved' } }
      : { result: { pid: 23, window_id: 43, snapshot_id: 'current', tree_markdown: 'Saved', element_count: 1 } }
    const observation = JSON.stringify({ status: 'success', data: { output: { result: { success: true, ...state } } } })
    const calls: string[] = []
    const result = await runLongAgentTurn({
      transcript: [
        { role: 'user', content: 'Check whether the document was saved.' },
        { role: 'assistant', content: '', toolCalls: [failed] },
        { role: 'tool', toolName: failed.function.name, toolCallId: failed.id, content: mixed ? '{"status":"success"}' : '{"status":"error"}' },
        { role: 'assistant', content: '', toolCalls: [read] },
        { role: 'tool', toolName: read.function.name, toolCallId: read.id, content: observation }
      ],
      initialExecutionHistory: [
        { function: failed.function.name.split('__').join('.'), status: mixed ? 'success' : 'error',
          observation: mixed ? '{"status":"success"}' : '{"status":"error"}' },
        { function: read.function.name.split('__').join('.'), status: 'success', observation }
      ],
      catalog: createCatalog(), executeFunction: vi.fn(), loadAgentSkill: async () => null,
      callModel: async (messages, tools, options) => {
        if (options.isCompletionReview) {
          calls.push('review')
          return { textContent: JSON.stringify({ status: 'complete', reason: 'Confirmed.' }) }
        }
        return new DesktopInteractionLoop().next(messages, tools, options, async (_, request) => {
          calls.push(request.interactionFocus ? 'focused' : 'full')
          return { textContent: 'Saved.' }
        }, vi.fn())
      }
    })

    expect(result.answer).toBe('Saved.')
    expect(calls).toEqual(mode === 'browser' ? ['full'] : ['focused'])
  })

  it.each(['in_progress', 'completed'] as const)('keeps desktop focus with plan status %s in the finishing reserve', async (status) => {
    const plan = toolCall('plan', AGENT_PLAN_TOOL_NAME, { steps: [{ label: 'Read status', status }] })
    const read = toolCall('read', 'computer_use__cua__observe', {})
    const onCompletionReview = vi.fn()
    const result = await runLongAgentTurn({
      catalog: createCatalog(), onCompletionReview, maxIterations: 5, finishingIterations: 4,
      transcript: [
        { role: 'user', content: 'Report the status.' },
        { role: 'assistant', content: '', toolCalls: [read] },
        { role: 'tool', toolName: read.function.name, toolCallId: read.id, content: JSON.stringify({
          status: 'success', data: { output: { result: { tree_markdown: 'Ready', element_count: 1 } } }
        }) }
      ],
      callModel: async (messages, tools, options, state) => {
        if (options.isCompletionReview) {
          return { textContent: JSON.stringify({ status: 'complete', reason: 'Status is visible.' }) }
        }
        if (options.isReviewRevision) {
          return { toolCalls: [toolCall('finish', AGENT_PLAN_TOOL_NAME, {
            steps: [{ label: 'Read status', status: 'completed' }]
          })] }
        }
        if (!messages.some((message) => message.role === 'tool' && message.toolCallId === plan.id)) {
          return { toolCalls: [plan] }
        }
        return new DesktopInteractionLoop().next(messages, tools, options, async (view, request) => {
          expect(request.interactionFocus).toBe('desktop')
          expect(Boolean(request.deferAnswerStream)).toBe(state.trackedSteps[0]?.status === 'in_progress')
          expect(view.some((message) => message.role === 'user' && message.content.includes('<execution_finishing_pass>'))).toBe(true)
          return { textContent: 'Ready.' }
        }, vi.fn())
      },
      executeFunction: vi.fn(), loadAgentSkill: async () => null
    })
    expect(result.trackedSteps[0]?.status).toBe('completed')
    expect(result.answer).toBe('Ready.')
    expect(onCompletionReview).toHaveBeenCalledTimes(status === 'in_progress' ? 1 : 0)
  })

  it.each(['receipt', 'failed action', 'finishing pass', 'iteration limit', 'switch to lookup'] as const)(
    'decides whether to review after a desktop %s', async (mode) => {
      const catalog = createCatalog()
      const name = 'computer_use__cua__observe'
      catalog.functionsByToolName.set(name, {
        ...callable, toolkitId: 'computer_use', toolId: 'cua', functionName: 'observe',
        qualifiedName: 'computer_use.cua.observe'
      })
      const onCompletionReview = vi.fn()
      const switched = mode === 'switch to lookup'
      const failed = mode === 'failed action'
      const result = await runLongAgentTurn({
        transcript: [{ role: 'user', content: 'Check export progress.' }], catalog, onCompletionReview,
        maxIterations: mode === 'iteration limit' ? 1 : 4,
        finishingIterations: mode === 'finishing pass' ? 3 : 0,
        executeFunction: async (fn) => ({
          execution: {
            function: fn.qualifiedName, status: failed ? 'error' : 'success',
            observation: failed ? 'Window unavailable.' : 'Export pending.'
          }
        }),
        loadAgentSkill: async () => null,
        callModel: async (_, __, options, state) => {
          if (options.isCompletionReview) {
            return { textContent: JSON.stringify({ status: 'complete', reason: 'Supported.' }) }
          }
          const count = state.executionHistory.length
          if (!count || (switched && count === 1)) {
            return { toolCalls: [toolCall(String(count), count ? CALLABLE_TOOL_NAME : name, {
              query: 'status', [AGENT_TOOL_CALL_TITLE_ARGUMENT_NAME]: 'Check status'
            })] }
          }
          expect(Boolean(options.deferAnswerStream)).toBe(switched)
          return { textContent: failed ? 'I could not verify the export.' : 'Export pending.' }
        }
      })
      expect(result.answer).toBe(failed ? 'I could not verify the export.' : 'Export pending.')
      expect(result.executionHistory).toHaveLength(switched ? 2 : 1)
      expect(onCompletionReview).toHaveBeenCalledTimes(switched ? 1 : 0)
    }
  )

  it('keeps shared safety rules and omits the general loop in the focused prompt', () => {
    expect(AGENT_SYSTEM_PROMPT).not.toContain(INTERACTION_APPROVAL)
    expect(AGENT_INTERACTION_SYSTEM_PROMPT).toContain(INTERACTION_APPROVAL)
    expect(AGENT_INTERACTION_SYSTEM_PROMPT).toContain('<safety>')
    expect(AGENT_INTERACTION_SYSTEM_PROMPT).toContain('<response_policy>')
    const safety = (prompt: string): string => prompt.slice(prompt.indexOf('<safety>'), prompt.indexOf('</safety>'))
    expect(safety(AGENT_INTERACTION_SYSTEM_PROMPT)).toBe(safety(AGENT_SYSTEM_PROMPT))
    expect(AGENT_INTERACTION_SYSTEM_PROMPT).not.toContain('<agent_loop>')
    for (const section of ['<coding>', '<creative_direction>', '<collection_work>']) {
      expect(AGENT_SYSTEM_PROMPT).toContain(section)
      expect(AGENT_INTERACTION_SYSTEM_PROMPT).not.toContain(section)
    }
  })

  it('reviews the latest desktop frame from the current owner turn', async () => {
    const frame = { dataBase64: 'Z2l2ZW4=', mediaType: 'image/png' }
    const olderFrame = { dataBase64: 'b2xk', mediaType: 'image/png' }
    const transcript: AgentToolTranscriptMessage[] = [
      { role: 'user', content: 'Inspect the previous window.' },
      { role: 'tool', toolName: 'computer_use__cua__observe', toolCallId: 'previous-window',
        content: '{"status":"success"}', files: [olderFrame] },
      { role: 'user', content: 'Read the version from the About window.' },
      { role: 'tool', toolName: 'computer_use__cua__observe', toolCallId: 'settings-window',
        content: '{"status":"success"}', files: [olderFrame] },
      { role: 'tool', toolName: 'computer_use__cua__act', toolCallId: 'about-window',
        content: '{"status":"success"}', files: [frame] }
    ]
    const callModel = vi.fn()
      .mockResolvedValueOnce({ textContent: 'The About window shows version 2.3.' })
      .mockImplementationOnce(async (messages) => {
        const review = messages.at(-2)
        expect(messages.flatMap((message: AgentToolTranscriptMessage) =>
          message.role === 'assistant' ? [] : message.files ?? []
        )).toEqual([frame])
        expect(JSON.parse(review.content).screenshot_evidence.tool_call_id).toBe('about-window')
        return { textContent: JSON.stringify({ status: 'complete', reason: 'The frame shows version 2.3.' }) }
      })
    const result = await runLongAgentTurn({
      transcript,
      catalog: createCatalog(),
      initialExecutionHistory: [{
        function: 'computer_use.cua.act', toolCallId: 'about-window',
        status: 'success', observation: '{"status":"success"}'
      }],
      callModel,
      executeFunction: vi.fn(),
      loadAgentSkill: async () => null
    })

    expect(result.answer).toBe('The About window shows version 2.3.')
    expect(callModel).toHaveBeenCalledTimes(2)
  })

  it.each(['inline', 'retained', 'unavailable'])('reviews the current creative preview when images are %s', async (mode) => {
    const catalog = createCatalog()
    const preview = {
      ...callable,
      functionConfig: { ...callable.functionConfig, completion_review: ToolCompletionReview.Visual }
    }
    catalog.functionsByToolName.set(CALLABLE_TOOL_NAME, preview)
    const frames = Array.from({ length: 5 }, (_, index) => ({
      dataBase64: Buffer.from(String(index)).toString('base64'),
      mediaType: 'image/png'
    }))
    const currentFiles = mode === 'unavailable' ? [] : frames
    const observation = JSON.stringify(mode === 'retained' ? {
      status: 'success',
      data: { output: { result: { execution: { tool: preview.qualifiedName, state: 'completed' } } } }
    } : { status: 'success' })
    const transcript: AgentToolTranscriptMessage[] = [
      { role: 'user', content: 'Inspect the earlier draft.' },
      { role: 'tool', toolName: CALLABLE_TOOL_NAME, toolCallId: 'older',
        content: '{"status":"success"}', files: [frames[1]!] },
      { role: 'user', content: 'Deliver the revised graphic using the studio palette.' },
      { role: 'tool', toolName: CALLABLE_TOOL_NAME, toolCallId: 'superseded',
        content: '{"status":"success"}', files: [frames[3]!] },
      { role: 'tool', toolName: mode === 'retained' ? 'system_utilities__tool_executions__wait' : CALLABLE_TOOL_NAME,
        toolCallId: 'current', content: observation, files: currentFiles }
    ]
    const callModel = vi.fn()
      .mockResolvedValueOnce({ textContent: 'The revised graphic is ready.' })
      .mockImplementationOnce(async (messages: AgentToolTranscriptMessage[], _tools, options) => {
        const review = messages.at(-2)!
        const evidence = JSON.parse(review.content)
        expect(evidence.creative_preview).toMatchObject({ tool_call_id: 'current',
          function: preview.qualifiedName, image_count: mode === 'unavailable' ? 0 : 3 })
        expect(evidence.creative_appearance).toEqual({ colorScheme: 'dark', accentColor: '#1c75db' })
        expect(options.reviewInstructions).toContain('<creative_direction>')
        expect(review.role === 'user' ? review.files ?? [] : []).toEqual(
          mode === 'unavailable' ? [] : [frames[0], frames[2], frames[4]]
        )
        return { textContent: JSON.stringify({ status: 'complete', reason: 'The draft is ready.' }) }
      })

    await runWithTurnClient('web', 'linux', () => runLongAgentTurn({
      transcript, catalog, callModel, executeFunction: vi.fn(), loadAgentSkill: async () => null,
      initialExecutionHistory: [{
        function: preview.qualifiedName, toolCallId: 'current', status: 'success', observation
      }]
    }), { colorScheme: 'dark', accentColor: '#1c75db' })

    expect(callModel).toHaveBeenCalledTimes(2)
  })

  it('delivers partial findings when the same missing work remains after review', async () => {
    const status = 'continue'
    const observation = 'The checksum of the first archive matches.'
    const firstReason = 'Verify the second archive.'
    const reason = 'Evidence for the second archive is still missing.'
    const finalAnswer = 'The first archive’s checksum matches. The second archive is still unverified.'
    const firstDraft = 'I verified the first archive.'
    const revisedDraft = 'The first archive has been checked.'
    const onProgressMessage = vi.fn()
    const onCompletionReview = vi.fn()
    const executeFunction = vi.fn(async () => ({
      execution: {
        function: callable.qualifiedName,
        status: 'success' as const,
        observation
      }
    }))
    const callModel = vi.fn()
      .mockResolvedValueOnce({
        toolCalls: [toolCall('check', CALLABLE_TOOL_NAME, { query: 'archives' })]
      })
      .mockResolvedValueOnce({ textContent: firstDraft })
      .mockResolvedValueOnce({ textContent: JSON.stringify({
        status, reason: firstReason
      }) })
      .mockResolvedValueOnce({ textContent: revisedDraft })
      .mockResolvedValueOnce({ textContent: JSON.stringify({ status, reason }) })
      .mockResolvedValueOnce({ textContent: finalAnswer })
    const result = await runLongAgentTurn({
      transcript: [{ role: 'user', content: 'Verify both archives.' }],
      catalog: createCatalog(),
      executeFunction,
      onProgressMessage,
      onCompletionReview,
      callModel,
      loadAgentSkill: async () => null
    })

    expect(onCompletionReview.mock.calls).toEqual([
      [{ intent: 'answer', verdict: status, revisionRequested: true, feedback: firstReason }],
      [{ intent: 'answer', verdict: status, revisionRequested: true, feedback: reason }]
    ])
    expect(result.intent).toBe('blocked')
    expect(result.answer).toBe(finalAnswer)
    expect(result.transcript.at(-1)).toEqual({ role: 'assistant', content: finalAnswer })
    expect(result.transcript).toContainEqual(expect.objectContaining({
      runtimeContext: { completion_review_feedback: reason }
    }))
    expect(result.executionHistory).toHaveLength(1)
    expect(executeFunction).toHaveBeenCalledOnce()
    expect(onProgressMessage).not.toHaveBeenCalled()
    expect(callModel).toHaveBeenCalledTimes(6)
    const firstReview = callModel.mock.calls[2]?.[0]
    const secondReview = callModel.mock.calls[4]?.[0]
    expect(secondReview.slice(0, -1)).toEqual(firstReview.slice(0, -1))
    expect(JSON.parse(firstReview.at(-1).content).proposed_ending).toBe(firstDraft)
    expect(JSON.parse(secondReview.at(-1).content)).toMatchObject({
      proposed_ending: revisedDraft,
      previous_feedback: firstReason
    })
    expect(callModel.mock.calls[5]?.[0].at(-2)).toMatchObject({
      role: 'assistant', content: revisedDraft
    })
    expect(callModel.mock.calls[5]?.[0].at(-1)?.runtimeContext).toMatchObject({
      final_answer_review: { feedback: reason }
    })
    expect(callModel.mock.calls[5]?.[1]).toEqual([])
    expect(callModel.mock.calls[5]?.[2]).toMatchObject({ isFinalizationAttempt: true })
  })

  it.each(['error', 'success'])('renews operational review only after a useful result (%s)', async (status) => {
    const review = { textContent: JSON.stringify({ status: 'continue', reason: 'Check the remaining records.' }) }
    const callModel = vi.fn()
      .mockResolvedValueOnce({ textContent: 'The records are incomplete.' })
      .mockResolvedValueOnce(review)
      .mockResolvedValueOnce({ toolCalls: [toolCall('retry', CALLABLE_TOOL_NAME, { query: 'archive' })] })
      .mockResolvedValueOnce({ textContent: 'The remaining records are still incomplete.' })
      .mockResolvedValueOnce(review)
      .mockResolvedValueOnce({ textContent: 'I could verify only part of the archive.' })
      .mockResolvedValueOnce({ textContent: JSON.stringify({ status: 'complete', reason: 'Verified.' }) })

    const result = await runLongAgentTurn({
      transcript: [{ role: 'user', content: 'Verify the archive.' }],
      catalog: createCatalog(),
      executeFunction: async () => ({
        execution: {
          function: callable.qualifiedName, status,
          observation: status === 'success' ? 'First batch verified.' : 'Service unavailable.'
        }
      }),
      callModel,
      loadAgentSkill: async () => null
    })

    expect(result.intent).toBe(status === 'success' ? 'answer' : 'blocked')
    expect(callModel.mock.calls[5]?.[1].length > 0).toBe(status === 'success')
  })

  it('returns a genuine blocker without replaying input', async () => {
    const executeFunction = vi.fn()
    const result = await runLongAgentTurn({
      transcript: [{ role: 'user', content: 'Retrieve the documents.' }],
      catalog: createCatalog(),
      initialExecutionHistory: [{ function: callable.qualifiedName, status: 'error', observation: 'The document service is unavailable.' }],
      callModel: vi.fn()
        .mockResolvedValueOnce({ textContent: 'The document service is unavailable.' })
        .mockResolvedValueOnce({ textContent: JSON.stringify({ status: 'blocked', reason: 'The service is offline and no accessible copy exists.' }) }),
      executeFunction, loadAgentSkill: async () => null
    })
    expect(result.intent).toBe('blocked')
    expect(executeFunction).not.toHaveBeenCalled()
  })

  it.each([0, 2])('completes the current request while preserving unrelated pending work with %i operational turns', async (maxIterations) => {
    const steps = [
      { label: 'Activate the installed runtime', status: 'pending' as const },
      {
        label: 'Save the requested revision',
        status: 'completed' as const,
        details: 'Revision saved; exact files and requested timestamps verified.'
      }
    ]
    const answer = 'The requested revision is saved and verified.'
    const callModel = vi.fn()
      .mockResolvedValueOnce({ textContent: answer })
      .mockResolvedValueOnce({ textContent: JSON.stringify({
        status: 'complete',
        reason: 'The current request is complete. Runtime activation is separate.',
        out_of_scope_steps: ['Activate the installed runtime']
      }) })
    const executeFunction = vi.fn()
    const result = await runLongAgentTurn({
      transcript: [{ role: 'user', content: 'Save the verified revision.' }],
      catalog: createCatalog(), initialTrackedSteps: steps, maxIterations,
      callModel, executeFunction, loadAgentSkill: async () => null
    })

    expect(result.intent).toBe('answer')
    expect(result.answer).toBe(answer)
    expect(result.trackedSteps).toEqual(steps)
    expect(callModel).toHaveBeenCalledTimes(2)
    expect(executeFunction).not.toHaveBeenCalled()
  })

  it.each([
    {
      format: 'prose',
      request: 'What is the temperature?',
      draft: '{"temperature":20}',
      answer: 'The temperature is 20 degrees.'
    },
    {
      format: 'JSON',
      request: 'What is the temperature? Return JSON with a temperature field.',
      draft: 'The temperature is 30 degrees.',
      answer: '{"temperature":20}'
    }
  ])('corrects the answer to $format from existing evidence without repeating work', async ({
    request, draft, answer
  }) => {
    useAgentModel()
    const ownerMessage = { role: 'user' as const, content: request }
    const duty = new ReActLLMDuty({ input: request })

    Object.assign(duty, { writeAgentPromptLog: vi.fn() })
    coreMocks.prompt.mockResolvedValueOnce({ output: answer })

    const callModel = vi.fn()
      .mockResolvedValueOnce({ textContent: draft })
      .mockResolvedValueOnce({ textContent: JSON.stringify({
        status: 'continue', reason: 'Report the observed temperature of 20 degrees in the requested format.'
      }) })
      .mockImplementationOnce(async (messages, tools, options) => duty['callAgentModel'](
        messages, AGENT_SYSTEM_PROMPT, tools, options
      ))
      .mockResolvedValueOnce({ textContent: JSON.stringify({
        status: 'complete', reason: 'The answer matches the observation.'
      }) })
    const executeFunction = vi.fn()
    const result = await runLongAgentTurn({
      transcript: [ownerMessage],
      catalog: createCatalog(),
      initialExecutionHistory: [{
        function: callable.qualifiedName, status: 'success',
        observation: 'The temperature is 20 degrees.'
      }],
      callModel, executeFunction, loadAgentSkill: async () => null
    })

    expect(result.intent).toBe('answer')
    expect(result.answer).toBe(answer)
    expect(coreMocks.prompt.mock.lastCall?.[1].toolChoice).toBe('auto')
    expect(callModel).toHaveBeenCalledTimes(4)
    expect(executeFunction).not.toHaveBeenCalled()

    const reviewMessages = callModel.mock.calls[3]![0] as AgentToolTranscriptMessage[]

    expect(reviewMessages.slice(0, -2).filter((message) => message.role === 'user'))
      .toEqual([ownerMessage])
  })

  it('retains concrete completed outcomes when the provider cannot continue', async () => {
    const savedRevision = 'Saved revision abc123 with the requested timestamp; its exact two-file scope is verified.'
    const steps = [
      { label: 'Save the revision', status: 'completed' as const, details: savedRevision },
      { label: 'Activate the installed runtime', status: 'pending' as const }
    ]
    const callModel = vi.fn().mockRejectedValue(new AgentModelProviderError(
      'Provider unavailable', false, CompletionFailureKind.Unavailable
    ))
    const executeFunction = vi.fn()
    const result = await runLongAgentTurn({
      transcript: [{ role: 'user', content: 'Finish the runtime update.' }],
      catalog: createCatalog(), initialTrackedSteps: steps,
      initialExecutionHistory: [{
        function: callable.qualifiedName, status: 'success', observation: savedRevision
      }],
      callModel, executeFunction, loadAgentSkill: async () => null
    })

    expect(result.intent).toBe('error')
    expect(result.answer).toContain('temporarily unavailable')
    expect(result.answer).toContain(savedRevision)
    expect(result.answer).toContain('Remaining: Activate the installed runtime.')
    expect(result.trackedSteps).toEqual(steps)
    expect(executeFunction).not.toHaveBeenCalled()
  })

  it.each([1, 2])('delivers partial findings when the final revision is unavailable after %i operational turns', async (maxIterations) => {
    const partialAnswer = 'Only one requested file is downloaded.'
    const remainingWork = 'The remaining requested files have not been downloaded.'
    const providerErrorReason = 'The account has reached its spending limit.'
    const callModel = vi.fn()
      .mockResolvedValueOnce({ toolCalls: [toolCall('first', CALLABLE_TOOL_NAME, { query: 'first-item' })] })
      .mockResolvedValueOnce({ textContent: partialAnswer })
      .mockResolvedValueOnce({ textContent: JSON.stringify({ status: 'continue', reason: remainingWork }) })
    if (maxIterations === 1) {
      callModel.mockRejectedValueOnce(new AgentModelProviderError(
        'Request rejected', false, CompletionFailureKind.Provider,
        { providerErrorReason, elapsedMs: 10, providerEventCount: 0, providerCompleted: false }
      ))
    } else {
      callModel.mockResolvedValueOnce({ isTruncated: true, textContent: 'Only one' })
    }

    const result = await runLongAgentTurn({
      transcript: [{ role: 'user', content: 'Download all requested files.' }], catalog: createCatalog(),
      maxIterations, callModel,
      executeFunction: vi.fn(async () => ({ execution: {
        function: callable.qualifiedName, status: 'success', observation: 'First file exists; others remain.'
      } })), loadAgentSkill: async () => null
    })
    expect(result.intent).toBe('blocked')
    expect(result.answer).toContain(partialAnswer)
    expect(result.answer).toContain(remainingWork)
    if (maxIterations === 1) {
      expect(result.answer).toContain(providerErrorReason)
    }
    expect(result.executionHistory).toHaveLength(1)
    expect(callModel).toHaveBeenCalledTimes(4)
    expect(JSON.parse(callModel.mock.calls[2]?.[0].at(-1).content)).toMatchObject({ remaining_operational_iterations: 0 })
  })

  it.each([
    null,
    { textContent: 'not valid JSON' },
    { textContent: JSON.stringify({ status: 'complete', reason: 'Done.', out_of_scope_steps: ['Unknown step'] }) },
    { textContent: JSON.stringify({ status: 'complete', reason: 'Done.', out_of_scope_steps: 'All steps' }) },
    { textContent: '{"status":"complete","reason":"ok"}', isTruncated: true },
    { toolCalls: [toolCall('unexpected', CALLABLE_TOOL_NAME, { query: 'unexpected' })] }
  ])('delivers the answer intact and logs an unusable review verdict: %j', async (review) => {
    const warning = vi.spyOn(LogHelper, 'warning').mockImplementation(() => {})
    const executeFunction = vi.fn()
    const answer = JSON.stringify({ resultPath: '/tmp/result.txt' })
    const trackedSteps = [{
      label: 'Save the result', status: 'completed' as const, details: 'Verified result at /tmp/result.txt.'
    }]
    const result = await runLongAgentTurn({
      transcript: [{ role: 'user', content: 'Save the result and return the path in JSON.' }],
      catalog: createCatalog(),
      initialExecutionHistory: [{ function: callable.qualifiedName, status: 'success', observation: 'Evidence.' }],
      initialTrackedSteps: trackedSteps,
      callModel: vi.fn()
        .mockResolvedValueOnce({ textContent: answer })
        .mockResolvedValueOnce(review)
        .mockResolvedValueOnce(review),
      executeFunction, loadAgentSkill: async () => null
    })
    expect(result.intent).toBe('error')
    expect(result.answer).toBe(answer)
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('Agent completion review returned an unusable response'))
    expect(result.trackedSteps).toEqual(trackedSteps)
    expect(executeFunction).not.toHaveBeenCalled()
  })

  it.each([
    null,
    { textContent: '  ' },
    { textContent: 'The shipment is', isTruncated: true },
    { toolCalls: [toolCall('unexpected', CALLABLE_TOOL_NAME, { query: 'shipment' })] }
  ])('preserves progress without publishing a rejected answer when correction fails (%j)', async (revision) => {
    const draft = 'The shipment arrived.'
    const feedback = 'Correct the status using the carrier receipt.'
    const execution = {
      function: callable.qualifiedName, status: 'success' as const, observation: 'In transit.'
    }
    const executeFunction = vi.fn()
    const callModel = vi.fn()
      .mockResolvedValueOnce({ textContent: draft })
      .mockResolvedValueOnce({ textContent: JSON.stringify({ status: 'revise', reason: feedback }) })
      .mockResolvedValueOnce(revision)

    const result = await runLongAgentTurn({
      transcript: [{ role: 'user', content: 'Where is my shipment?' }],
      catalog: createCatalog(),
      initialExecutionHistory: [execution],
      callModel,
      executeFunction,
      loadAgentSkill: async () => null
    })

    expect(result.intent).toBe('error')
    expect(result.answer).toContain('progress is saved')
    expect(result.executionHistory).toEqual([execution])
    expect(JSON.stringify([result.answer, result.transcript])).not.toContain(draft)
    expect(JSON.stringify([result.answer, result.transcript])).not.toContain(feedback)
    expect(executeFunction).not.toHaveBeenCalled()
    expect(callModel).toHaveBeenCalledTimes(3)
  })

  it('retries an unusable completion review before rejecting the proposed answer', async () => {
    const callModel = vi.fn()
      .mockResolvedValueOnce({ textContent: 'The OCR text is LEON AI 42.' })
      .mockRejectedValueOnce(new Error('Provider temporarily unavailable'))
      .mockResolvedValueOnce({ textContent: JSON.stringify({ status: 'complete', reason: 'The OCR result is included.' }) })
    const result = await runLongAgentTurn({
      transcript: [{ role: 'user', content: 'Read the image text.' }], catalog: createCatalog(),
      initialExecutionHistory: [{
        function: callable.qualifiedName, status: 'success', observation: 'OCR returned LEON AI 42.'
      }],
      callModel, executeFunction: vi.fn(), loadAgentSkill: async () => null
    })
    expect(result.intent).toBe('answer')
    expect(result.answer).toBe('The OCR text is LEON AI 42.')
    expect(callModel).toHaveBeenCalledTimes(3)
    expect(callModel.mock.calls[1]?.[2]).toMatchObject({ isCompletionReview: true, isCompletionReviewRetry: false })
    expect(callModel.mock.calls[2]?.[2]).toMatchObject({ isCompletionReview: true, isCompletionReviewRetry: true })
    expect(callModel.mock.calls[2]?.[0].at(-1)?.content).toContain('previous completion review response was unusable')
  })

  it.each(['complete', 'revise'])('reconciles unfinished plans when a %s verdict treats the work as done', async (status) => {
    const prepareContinuation = vi.fn(async (state) => state.transcript)
    const onPlanUpdated = vi.fn()
    const completedStep = {
      label: 'Find the files',
      status: 'completed' as const,
      details: 'The full inventory is saved.'
    }
    const callModel = vi.fn()
      .mockResolvedValueOnce({ textContent: 'Done.' })
      .mockResolvedValueOnce({ textContent: JSON.stringify({ status, reason: 'The work is complete.' }) })
      .mockResolvedValueOnce({ toolCalls: [toolCall('finish-plan', AGENT_PLAN_TOOL_NAME, {
        steps: [{ label: 'Verify the files', status: 'completed' }]
      })] })
      .mockResolvedValueOnce({ textContent: 'Files verified.' })
      .mockResolvedValueOnce({ textContent: JSON.stringify({ status: 'complete', reason: 'Files and plan verified.' }) })
    const result = await runLongAgentTurn({
      transcript: [{ role: 'user', content: 'Verify the files.' }], catalog: createCatalog(),
      initialTrackedSteps: [completedStep, { label: 'Verify the files', status: 'pending' }],
      maxIterations: 3, finishingIterations: 2, callModel, prepareContinuation,
      executeFunction: vi.fn(), loadAgentSkill: async () => null, onPlanUpdated
    })
    expect(prepareContinuation).toHaveBeenCalledOnce()
    expect(JSON.parse(callModel.mock.calls[1]?.[0].at(-1).content)).toMatchObject({
      remaining_operational_iterations: 2
    })
    expect(JSON.parse(callModel.mock.calls[4]?.[0].at(-1).content)).toMatchObject({
      remaining_operational_iterations: 0
    })
    expect(result.intent).toBe('answer')
    expect(result.trackedSteps).toEqual([
      completedStep,
      { label: 'Verify the files', status: 'completed' }
    ])
    expect(onPlanUpdated).toHaveBeenCalledExactlyOnceWith(result.trackedSteps)
  })

  it('keeps direct answers without tools on the fast path', async () => {
    coreMocks.getFlattenedTools.mockReturnValue([])
    const callModel = vi.fn().mockImplementation(async (_messages, tools) => {
      const clarification = tools.find((tool: OpenAITool) => tool.function.name === AGENT_CLARIFICATION_TOOL_NAME)!
      expect(clarification.function.parameters.properties).not.toHaveProperty('input')
      expect(clarification.function.parameters.properties).not.toHaveProperty('ui')
      expect(tools.some((tool: OpenAITool) => tool.function.name === 'load_ui')).toBe(true)
      expect(JSON.stringify(tools)).not.toContain('"Generated"')
      return { textContent: 'Pong.' }
    })
    const result = await runAgentLoopWithCompletionReview({
      transcript: [{ role: 'user', content: 'Ping.' }], catalog: buildAgentToolCatalog(),
      callModel, executeFunction: vi.fn(), loadAgentSkill: async () => null
    })
    expect(result.answer).toBe('Pong.')
    expect(callModel).toHaveBeenCalledOnce()
  })

  it.each([1, 3])('keeps the finishing pass inside a %i-turn owner limit', async (limit) => {
    let operationalTurns = 0
    const prepareContinuation = vi.fn(async (state) => state.transcript)
    const executeFunction = vi.fn(async () => ({ execution: {
      function: callable.qualifiedName, status: 'success', observation: 'Observed result.'
    } }))
    await runAgentLoop({
      transcript: [{ role: 'user', content: 'Inspect the sources.' }],
      catalog: createCatalog(), maxIterations: limit, finishingIterations: 16,
      prepareContinuation, executeFunction, loadAgentSkill: async () => null,
      callModel: async (_messages, _tools, options) => {
        if (options.isFinalizationAttempt) return { textContent: 'Results collected.' }
        operationalTurns += 1
        return { toolCalls: [toolCall(`lookup-${operationalTurns}`, CALLABLE_TOOL_NAME, {
          query: `source-${operationalTurns}`
        })] }
      }
    })
    expect(operationalTurns).toBe(limit)
    expect(executeFunction).toHaveBeenCalledTimes(limit)
    expect(prepareContinuation).toHaveBeenCalledTimes(limit > 1 ? 1 : 0)
  })

  it('keeps collection tracking available through one stable planning contract', async () => {
    const catalog = createCatalog()
    const steps = [{ label: 'Inspect requested collection', status: 'in_progress' }]
    let turn = 0

    catalog.tools.push(createAgentPlanTool(AGENT_PLAN_TOOL_NAME))
    const initialSchema = JSON.stringify(catalog.tools)

    await runAgentLoop({
      transcript: [{ role: 'user', content: 'Retrieve the requested documents.' }],
      catalog,
      callModel: async (_messages, tools) => {
        const planTool = tools.find(
          (tool) => tool.function.name === AGENT_PLAN_TOOL_NAME
        )
        const schema = JSON.stringify(planTool?.function.parameters)

        turn += 1

        if (turn === 1) {
          expect(schema).toContain('"collection"')
          expect(schema).toContain('"final_answer"')
          expect(JSON.stringify(tools)).toBe(initialSchema)

          return {
            toolCalls: [
              toolCall('initialize-plan', AGENT_PLAN_TOOL_NAME, { steps })
            ]
          }
        }

        expect(schema).toContain('"collection"')
        expect(schema).toContain('"enumeration"')
        expect(JSON.stringify(tools)).toBe(initialSchema)

        return {
          toolCalls: [
            toolCall('clarify', AGENT_CLARIFICATION_TOOL_NAME, {
              question: 'Which account contains these documents?'
            })
          ]
        }
      },
      executeFunction: vi.fn(),
      loadAgentSkill: async () => null
    })

    expect(turn).toBe(2)
    expect(AGENT_PLAN_GUIDANCE).toContain(
      'when work remains, set the next in_progress and include its operational call in the same response'
    )
    expect(AGENT_PLAN_GUIDANCE).toContain('At the final milestone, reconcile the plan without inventing another action')
    expect(AGENT_PLAN_GUIDANCE).toContain(
      'Do not start/report later work with a stale plan or batch historical completions at final reconciliation'
    )
    expect(AGENT_SYSTEM_PROMPT).not.toContain('Enumerate stable source identities')
  })

  it.each(['active', 'completed', 'absent'] as const)(
    'reminds only stale active plans without changing evidence or blocking tools (%s)',
    async (state) => {
      const steps = state === 'absent' ? [] : [{
        label: 'Resolve source items',
        status: state === 'active' ? 'in_progress' as const : 'completed' as const
      }]
      const onPlanUpdated = vi.fn()
      const reminders: number[] = []
      let turn = 0
      const catalog = createCatalog()

      catalog.tools.push(createAgentPlanTool(AGENT_PLAN_TOOL_NAME))

      const result = await runAgentLoop({
        transcript: [{ role: 'user', content: 'Resolve these items.' }],
        catalog,
        initialTrackedSteps: steps,
        callModel: async (_messages, tools, options) => {
          const planTool = tools.find(
            (tool) => tool.function.name === AGENT_PLAN_TOOL_NAME
          )
          const schema = JSON.stringify(planTool?.function.parameters)

          expect(schema).toContain('"collection"')

          turn += 1
          if (options.requiresPlanReconciliation) {
            reminders.push(turn)
          }
          if (turn === 10) {
            return {
              toolCalls: [
                toolCall('clarify', AGENT_CLARIFICATION_TOOL_NAME, {
                  question: 'Which of the two matching editions do you want?'
                })
              ]
            }
          }

          return {
            toolCalls: [
              toolCall(`lookup-${turn}`, CALLABLE_TOOL_NAME, {
                query: `item-${turn}`
              })
            ]
          }
        },
        executeFunction: async (_callable, toolInput) => ({ execution: {
          function: callable.qualifiedName, status: 'success',
          requestedToolInput: toolInput, observation: 'Input delivered; outcome not yet verified.'
        } }),
        loadAgentSkill: async () => null, onPlanUpdated
      })
      expect(reminders).toEqual(state === 'active' ? [5, 9] : [])
      expect(result.trackedSteps).toEqual(steps)
      expect(onPlanUpdated).not.toHaveBeenCalled()
      expect(result.executionHistory).toHaveLength(9)
    }
  )

  it.each(['complete', 'revise', 'blocked'])(
    'reviews a final plan draft against the saved outcomes before delivery (%s)', async (verdict) => {
      const catalog = createCatalog()
      const label = 'Check the shipment'
      const draft = verdict === 'blocked' ? 'The carrier withheld the location.' : 'The shipment arrived.'
      const correction = 'The shipment is in transit.'
      const reason = verdict === 'blocked' ? 'Tracking requires a recipient code.' : 'Check the receipt.'
      const finish = toolCall('finish', AGENT_PLAN_TOOL_NAME, {
        steps: [{ label, status: 'completed' }], final_answer: draft
      })
      const checkpoint = vi.fn()
      const callModel = vi.fn<AgentLoopParams['callModel']>()
        .mockResolvedValueOnce({ toolCalls: [
          toolCall('start', AGENT_PLAN_TOOL_NAME, { steps: [{ label, status: 'in_progress' }] }),
          toolCall('lookup', CALLABLE_TOOL_NAME, { query: 'shipment' })
        ] })
        .mockResolvedValueOnce({
          toolCalls: [finish],
          compactionContext: {
            provider: LLMProviders.OpenAI, model: 'gpt-6.1-sol', binding: 'connection',
            output: [
              { type: 'compaction', id: 'cmp', encrypted_content: 'opaque' },
              { type: 'function_call', call_id: finish.id, arguments: finish.function.arguments }
            ],
            estimatedTokens: 100,
            sourceTranscript: [{ role: 'assistant', content: '', toolCalls: [finish] }]
          }
        })
        .mockResolvedValueOnce({ textContent: JSON.stringify({ status: verdict, reason }) })
        .mockResolvedValueOnce({ textContent: correction })

      catalog.tools.push(createAgentPlanTool(AGENT_PLAN_TOOL_NAME))
      const result = await runLongAgentTurn({
        transcript: [{ role: 'user', content: 'Where is my shipment?' }],
        catalog, callModel, loadAgentSkill: async () => null,
        executeFunction: async () => ({ execution: {
          function: callable.qualifiedName, status: 'success', observation: verdict === 'revise' ? correction : draft
        } }),
        onCheckpoint: async ({ transcript, trackedSteps }) => {
          checkpoint(structuredClone(transcript), trackedSteps)
        }
      })

      const [saved, steps] = checkpoint.mock.calls.at(-1)!
      const [review, tools, options] = callModel.mock.calls[2]!

      expect(steps).toEqual([{ label, status: 'completed' }])
      expect(saved[0]).toMatchObject({ role: 'user', content: 'Where is my shipment?' })
      expect(saved.at(-1)).toMatchObject({ role: 'tool', toolCallId: 'finish' })
      expect(JSON.stringify(saved)).not.toContain('final_answer')
      expect(options.isCompletionReview).toBe(true)
      expect(tools).toEqual([])
      expect(JSON.parse(review.at(-2)!.content).reported_plan).toEqual(steps)
      expect(JSON.parse(review.at(-1)!.content).proposed_ending).toBe(draft)
      expect(callModel).toHaveBeenCalledTimes(verdict === 'revise' ? 4 : 3)
      if (verdict === 'revise') {
        const [messages, availableTools] = callModel.mock.calls[3]!

        expect(availableTools).toEqual([])
        expect(messages.at(-1)).toMatchObject({
          runtimeContext: { final_answer_review: { feedback: reason } }
        })
        expect(result.transcript.at(-1)).toEqual({ role: 'assistant', content: correction })
        expect(JSON.stringify(result.transcript)).not.toContain(reason)
      }

      expect(result.intent).toBe(verdict === 'blocked' ? 'blocked' : 'answer')
      if (verdict === 'blocked') {
        expect(result.answer).toContain(reason)
      } else {
        expect(result.answer).toBe(verdict === 'revise' ? correction : draft)
      }
    }
  )

  it.each([
    'complete', 'incomplete', 'invalid', 'mixed', 'steering', 'cancelled', 'truncated',
    'missing evidence', 'desktop handoff'
  ])(
    'requires a settled standalone plan before using its answer (%s)', async (mode) => {
      const catalog = createCatalog()
      const label = 'Verify the records'
      const steps = [{ label, status: 'completed' }]
      const controller = new AbortController()
      let queued = false

      catalog.tools.push(createAgentPlanTool(AGENT_PLAN_TOOL_NAME))
      const callModel = vi.fn<AgentLoopParams['callModel']>()
        .mockResolvedValueOnce({ toolCalls: [
          toolCall('start', AGENT_PLAN_TOOL_NAME, { steps: [{ label, status: 'in_progress' }] }),
          toolCall('records', CALLABLE_TOOL_NAME, { query: 'records' })
        ] })
        .mockResolvedValueOnce({
          isTruncated: mode === 'truncated',
          toolCalls: [
            toolCall('finish', AGENT_PLAN_TOOL_NAME, {
              steps: mode === 'invalid' ? [] : mode === 'incomplete' ? [{ label, status: 'pending' }] : steps,
              final_answer: 'All records verified.'
            }),
            ...(mode === 'mixed' ? [toolCall('more', CALLABLE_TOOL_NAME, { query: 'more' })] : [])
          ]
        })
        .mockResolvedValueOnce({ textContent: 'I need more evidence.' })

      const pending = runAgentLoop({
        transcript: [{ role: 'user', content: 'Verify all the records.' }],
        catalog, callModel, signal: controller.signal, loadAgentSkill: async () => null,
        executeFunction: async () => ({ execution: {
          function: mode === 'desktop handoff' ? 'computer_use.cua.observe' : callable.qualifiedName,
          status: mode === 'missing evidence' ? 'error' : 'success',
          observation: mode === 'missing evidence' ? 'Unavailable.' : 'Records received.'
        } }),
        onCheckpoint: async ({ transcript }) => {
          if (callModel.mock.calls.length === 2) {
            expect(JSON.stringify(transcript)).not.toContain('All records verified.')
            queued = mode === 'steering'
            if (mode === 'cancelled') {
              controller.abort()
            }
          }
        },
        drainOwnerMessages: async () => {
          if (!queued) {
            return []
          }

          queued = false
          return [{ role: 'user', content: 'Check the archive too.' }]
        }
      })

      if (mode === 'cancelled') {
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
        return
      }

      const result = await pending
      expect(result.answer).toBe(mode === 'complete' ? 'All records verified.' : 'I need more evidence.')
      if (mode === 'steering') {
        expect(callModel.mock.calls[2]?.[0].some((message) => message.content === 'Check the archive too.')).toBe(true)
      }
    }
  )

  it.each(['complete', 'incomplete', 'invalid', 'unchanged', 'truncated', 'mixed', 'collection', 'steering'])(
    'checks desktop plan completion before releasing a bundled answer (%s)', async (mode) => {
      const name = 'computer_use__cua__observe'
      const catalog = createCatalog()
      const plan = createAgentPlanTool(AGENT_PLAN_TOOL_NAME)
      const original = structuredClone(plan)
      catalog.tools.push(plan)
      catalog.functionsByToolName.set(name, {
        ...callable, toolkitId: 'computer_use', toolId: 'cua', functionName: 'observe',
        qualifiedName: 'computer_use.cua.observe'
      })
      const observation = JSON.stringify({ status: 'success', data: { output: { result: { result: {
        pid: 23, window_id: 43, snapshot_id: 'fresh', tree_markdown: 'AXStaticText Ready',
        element_count: 1, truncated: mode === 'truncated'
      } } } } })
      const loop = new DesktopInteractionLoop()
      const onPlanUpdated = vi.fn()
      const label = 'Check the status'
      const second = 'Report the result'
      const read = (id: string): OpenAIToolCall => toolCall(id, name, { query: 'status' })
      let decisions = 0
      let queued = false
      const result = await runAgentLoop({
        transcript: [{ role: 'user', content: 'Check the status and report it.' }],
        catalog, onPlanUpdated, loadAgentSkill: async () => null,
        initialTrackedSteps: [{ label, status: 'in_progress' }, { label: second, status: 'pending' }],
        executeFunction: async (fn) => ({ execution: { function: fn.qualifiedName, status: 'success', observation } }),
        callModel: (messages, tools, options) => loop.next(messages, tools, options, async (_, request, available) => {
          decisions += 1
          if (decisions === 1) return { toolCalls: [read('view')] }
          if (decisions > 2) return { textContent: 'Reassessed.' }
          expect(request.interactionFocus).toBe('desktop')
          const schema = available.find((tool) => tool.function.name === AGENT_PLAN_TOOL_NAME)
          expect(JSON.stringify(schema)).toContain(mode === 'truncated' ? 'steps' : 'final_answer')
          if (mode === 'truncated') {
            expect(JSON.stringify(schema)).not.toContain('final_answer')
          }
          const steps = mode === 'invalid' ? [] : mode === 'unchanged' ? [{ label, status: 'in_progress' }] : [
            { label, status: 'completed', ...(mode === 'collection' ? {
              collection: { scope: 'All', enumeration: 'in_progress', evidence: 'Partial', items: [] }
            } : {}) },
            { label: second, status: mode === 'incomplete' ? 'pending' : 'completed' }
          ]
          return { toolCalls: [
            toolCall('finish', AGENT_PLAN_TOOL_NAME, { steps, final_answer: 'Ready.' }),
            ...(mode === 'mixed' ? [read('again')] : [])
          ] }
        }, vi.fn()),
        onCheckpoint: async () => { if (mode === 'steering' && decisions === 2) queued = true },
        drainOwnerMessages: async () => {
          if (!queued) return []
          queued = false
          return [{ role: 'user', content: 'Also check the date.' }]
        }
      })
      expect(plan).toEqual(original)
      expect(decisions).toBe(mode === 'complete' ? 2 : 3)
      expect(result.answer).toBe(mode === 'complete' ? 'Ready.' : 'Reassessed.')
      expect(result.transcript.at(-1)?.content).toBe(result.answer)
      if (['invalid', 'unchanged', 'collection'].includes(mode)) expect(onPlanUpdated).not.toHaveBeenCalled()
      if (mode === 'incomplete') expect(result.trackedSteps.at(-1)?.status).toBe('pending')
    }
  )

  it('resets plan reminders on accepted updates but not rejected updates', async () => {
    const steps = [{ label: 'Resolve source items', status: 'in_progress' as const }]
    const reminders: number[] = []
    let turn = 0
    const result = await runAgentLoop({
      transcript: [{ role: 'user', content: 'Resolve these items.' }],
      catalog: createCatalog(), initialTrackedSteps: steps,
      callModel: async (_messages, _tools, options) => {
        turn += 1
        if (options.requiresPlanReconciliation) reminders.push(turn)
        if (turn === 4) return { toolCalls: [toolCall('accepted', AGENT_PLAN_TOOL_NAME, {
          steps: [{ ...steps[0], details: 'Still resolving the final source item.' }]
        })] }
        if (turn === 8) return { toolCalls: [toolCall('rejected', AGENT_PLAN_TOOL_NAME, { steps: [] })] }
        if (turn === 10) return { toolCalls: [toolCall('clarify', AGENT_CLARIFICATION_TOOL_NAME, {
          question: 'Which edition do you want?'
        })] }
        return { toolCalls: [toolCall(`lookup-${turn}`, CALLABLE_TOOL_NAME, { query: `item-${turn}` })] }
      },
      executeFunction: async (_callable, toolInput) => ({ execution: {
        function: callable.qualifiedName, status: 'success',
        requestedToolInput: toolInput, observation: 'Inspected source.'
      } }),
      loadAgentSkill: async () => null
    })
    expect(reminders).toEqual([10])
    expect(result.trackedSteps).toEqual([{ ...steps[0], details: 'Still resolving the final source item.' }])
  })

  it('blocks an ineffective computer-use retry before executing the tool', async () => {
    const catalog = createCatalog()
    const input = { pid: 42, window_id: 7, x: 500, y: 300 }
    const computerCallable: AgentCallableFunction = {
      ...callable,
      qualifiedName: 'computer_use.cua.click',
      toolkitId: 'computer_use',
      toolId: 'cua',
      functionName: 'click',
      functionConfig: {
        description: 'Click an observed control.',
        deduplicate_calls: false,
        parameters: {
          type: 'object',
          properties: Object.fromEntries(Object.keys(input).map((key) => [key, { type: 'number' }]))
        }
      }
    }
    catalog.functionsByToolName.set(CALLABLE_TOOL_NAME, computerCallable)
    const executeFunction = vi.fn()
    const result = await runAgentLoop({
      transcript: [{ role: 'user', content: 'Fill the form without submitting.' }],
      catalog,
      initialExecutionHistory: Array.from({ length: 2 }, () => ({
        function: computerCallable.qualifiedName,
        status: 'success',
        requestedToolInput: JSON.stringify(input),
        observation: JSON.stringify({
          result: { effect: 'unverifiable' },
          post_action_state: { visual_state_id: 'unchanged' }
        })
      })),
      callModel: vi.fn()
        .mockResolvedValueOnce({ toolCalls: [toolCall('retry', CALLABLE_TOOL_NAME, input)] })
        .mockResolvedValueOnce({ textContent: 'The form remains incomplete.' }),
      executeFunction,
      loadAgentSkill: async () => null
    })
    expect(executeFunction).not.toHaveBeenCalled()
    expect(result.transcript).toContainEqual(expect.objectContaining({
      role: 'tool', toolCallId: 'retry', content: expect.stringContaining('retry blocked')
    }))
    expect(result.executionHistory).toHaveLength(2)
  })

  it('keeps tool calls and results in one transcript until the final answer', async () => {
    const transcript: AgentToolTranscriptMessage[] = [
      { role: 'user', content: 'Find the answer.' }
    ]
    let modelTurn = 0

    const result = await runAgentLoop({
      transcript,
      catalog: createCatalog(),
      callModel: async (messages) => {
        modelTurn += 1
        if (modelTurn === 1) {
          return {
            toolCalls: [
              toolCall('call-1', CALLABLE_TOOL_NAME, { query: 'Leon' })
            ]
          }
        }

        expect(messages.at(-2)).toMatchObject({
          role: 'assistant',
          toolCalls: [
            {
              id: 'call-1',
              function: { name: CALLABLE_TOOL_NAME }
            }
          ]
        })
        expect(messages.at(-1)).toEqual({
          role: 'tool',
          toolCallId: 'call-1',
          toolName: CALLABLE_TOOL_NAME,
          content: 'Found Leon.'
        })
        return { textContent: 'Leon was found.' }
      },
      executeFunction: async () => ({
        execution: {
          function: callable.qualifiedName,
          status: 'success',
          observation: 'Found Leon.',
          requestedToolInput: JSON.stringify({ query: 'Leon' })
        }
      }),
      loadAgentSkill: async () => null
    })

    expect(result.intent).toBe('answer')
    expect(result.answer).toBe('Leon was found.')
    expect(result.executionHistory).toHaveLength(1)
    expect(result.executionHistory[0]).toMatchObject({
      startedAt: expect.any(Number),
      completedAt: expect.any(Number),
      durationMs: expect.any(Number)
    })
    expect(result.transcript).toBe(transcript)
  })

  it('keeps visual files returned by a tool in the model transcript', async () => {
    let modelTurn = 0

    await runAgentLoop({
      transcript: [{ role: 'user', content: 'Inspect the screen.' }],
      catalog: createCatalog(),
      callModel: async (messages) => {
        modelTurn += 1
        if (modelTurn === 1) {
          return {
            toolCalls: [
              toolCall('capture-1', CALLABLE_TOOL_NAME, { query: 'screen' })
            ]
          }
        }

        expect(messages.at(-1)).toMatchObject({
          role: 'tool',
          toolCallId: 'capture-1',
          files: [
            {
              dataBase64: 'aW1hZ2U=',
              mediaType: 'image/png',
              visualDetail: 'high'
            }
          ]
        })
        return { textContent: 'The screen is visible.' }
      },
      executeFunction: async () => ({
        execution: {
          function: callable.qualifiedName,
          status: 'success',
          observation: 'Screen captured.'
        },
        modelFiles: [
          {
            dataBase64: 'aW1hZ2U=',
            mediaType: 'image/png',
            visualDetail: 'high'
          }
        ]
      }),
      loadAgentSkill: async () => null
    })
  })

  it('returns validation failures as observations so the model can recover', async () => {
    const executeFunction = vi.fn()
    let modelTurn = 0

    const result = await runAgentLoop({
      transcript: [{ role: 'user', content: 'Run it.' }],
      catalog: createCatalog(),
      callModel: async (messages) => {
        modelTurn += 1
        if (modelTurn === 1) {
          return {
            toolCalls: [
              toolCall('invalid', CALLABLE_TOOL_NAME, { query: 42 })
            ]
          }
        }

        expect(messages.at(-1)).toMatchObject({
          role: 'tool',
          content: expect.stringContaining('does not match')
        })
        return { textContent: 'I could not run it with that input.' }
      },
      executeFunction,
      loadAgentSkill: async () => null
    })

    expect(executeFunction).not.toHaveBeenCalled()
    expect(result.intent).toBe('answer')
  })

  it('separates a generated title from executable tool arguments', async () => {
    const executeFunction = vi.fn(
      async (
        _callable: AgentCallableFunction,
        toolInput: string
      ) => ({
        execution: {
          function: callable.qualifiedName,
          status: 'success',
          observation: 'Desktop files listed.',
          requestedToolInput: toolInput
        }
      })
    )
    let modelTurn = 0

    const result = await runAgentLoop({
      transcript: [{ role: 'user', content: 'List my desktop files.' }],
      catalog: createCatalog(),
      callModel: async () => {
        modelTurn += 1
        if (modelTurn === 1) {
          return {
            toolCalls: [
              toolCall('list-desktop', CALLABLE_TOOL_NAME, {
                query: '~/Desktop',
                [AGENT_TOOL_CALL_TITLE_ARGUMENT_NAME]:
                  'List files on ~/Desktop'
              })
            ]
          }
        }

        return { textContent: 'The desktop files were listed.' }
      },
      executeFunction,
      loadAgentSkill: async () => null
    })

    expect(executeFunction).toHaveBeenCalledWith(
      callable,
      JSON.stringify({ query: '~/Desktop' }),
      'List files on ~/Desktop',
      'list-desktop'
    )
    expect(result.executionHistory[0]).toMatchObject({
      toolCallTitle: 'List files on ~/Desktop',
      requestedToolInput: JSON.stringify({ query: '~/Desktop' })
    })
  })

  it('compacts context and disables reasoning for one empty-output recovery', async () => {
    const callModel = vi
      .fn()
      .mockResolvedValueOnce({ textContent: '' })
      .mockResolvedValueOnce({ textContent: 'Recovered answer.' })

    const result = await runAgentLoop({
      transcript: [{ role: 'user', content: 'Finish this request.' }],
      catalog: createCatalog(),
      callModel,
      executeFunction: async () => {
        throw new Error('should not execute')
      },
      loadAgentSkill: async () => null
    })

    expect(callModel).toHaveBeenCalledTimes(2)
    expect(callModel.mock.calls[0]?.[2]).toEqual({
      elapsedMs: expect.any(Number), remainingIterations: expect.any(Number),
      isRecoveryAttempt: false
    })
    expect(callModel.mock.calls[1]?.[2]).toEqual({
      elapsedMs: expect.any(Number), remainingIterations: expect.any(Number),
      isRecoveryAttempt: true
    })
    expect(result.answer).toBe('Recovered answer.')
  })

  it('keeps a warned computer-use failure parseable under context pressure', async () => {
    const name = 'computer_use__cua__click'
    const cuaCallable: AgentCallableFunction = {
      ...callable, qualifiedName: 'computer_use.cua.click',
      toolkitId: 'computer_use', toolId: 'cua', functionName: 'click'
    }
    const catalog = createCatalog()
    catalog.functionsByToolName = new Map([[name, cuaCallable]])
    const observation = JSON.stringify({
      status: 'error', message: 'Background delivery unavailable.',
      data: { output: { error_code: 'background_unavailable' } },
      output_log_path: '/tmp/cua-refusal.log'
    })
    const result = await runAgentLoop({
      transcript: [{ role: 'user', content: 'Operate the app.' }],
      catalog,
      callModel: vi.fn()
        .mockResolvedValueOnce({ toolCalls: [toolCall('failed-click', name, { query: 'target' })] })
        .mockResolvedValueOnce({ textContent: 'The target refused background input.' }),
      executeFunction: async () => ({ execution: {
        function: cuaCallable.qualifiedName, status: 'error', observation,
        requestedToolInput: JSON.stringify({ query: 'target' })
      } }),
      loadAgentSkill: async () => null
    })
    const toolResult = result.transcript.find((message) => message.role === 'tool')!
    expect(JSON.parse(toolResult.content)).toMatchObject({
      status: 'error', data: { output: { error_code: 'background_unavailable' } },
      computer_use_convergence: expect.stringContaining('background delivery is unavailable')
    })
    const context = prepareAgentModelContext({
      transcript: result.transcript, systemPrompt: '', tools: [],
      compactionTriggerTokens: 1, forceCompaction: true
    })
    const history = JSON.stringify(context.transcript)
    expect(history).toContain('error')
    expect(history).toContain('/tmp/cua-refusal.log')
  })

  it('keeps operational model options unchanged near the iteration limit', async () => {
    const callModel = vi
      .fn()
      .mockResolvedValueOnce({
        toolCalls: [
          toolCall('collect-evidence', CALLABLE_TOOL_NAME, { query: 'Leon' })
        ]
      })
      .mockResolvedValueOnce({ textContent: 'Supported answer.' })

    await runAgentLoop({
      transcript: [{ role: 'user', content: 'Finish this request.' }],
      catalog: createCatalog(),
      maxIterations: 9,
      callModel,
      executeFunction: async () => ({
        execution: {
          function: callable.qualifiedName,
          status: 'success',
          observation: 'Evidence collected.',
          requestedToolInput: JSON.stringify({ query: 'Leon' })
        }
      }),
      loadAgentSkill: async () => null
    })

    expect(callModel.mock.calls[0]?.[2]).toEqual({
      elapsedMs: expect.any(Number), remainingIterations: 9,
      isRecoveryAttempt: false
    })
    expect(callModel.mock.calls[1]?.[2]).toEqual({
      elapsedMs: expect.any(Number), remainingIterations: 8,
      isRecoveryAttempt: false
    })
  })

  it('retries one provider failure under context pressure', async () => {
    const onProgressMessage = vi.fn()
    const callModel = vi
      .fn()
      .mockRejectedValueOnce(
        new AgentModelProviderError('Context pressure.', true)
      )
      .mockResolvedValueOnce({
        toolCalls: [
          toolCall('compact-context-tool', CALLABLE_TOOL_NAME, {
            query: 'Leon'
          })
        ]
      })
      .mockResolvedValueOnce({ textContent: 'Recovered from compact context.' })

    const result = await runAgentLoop({
      transcript: [{ role: 'user', content: 'Finish this request.' }],
      catalog: createCatalog(),
      onProgressMessage,
      callModel,
      executeFunction: async () => ({
        execution: {
          function: callable.qualifiedName,
          status: 'success',
          observation: 'Compact evidence.',
          requestedToolInput: JSON.stringify({ query: 'Leon' })
        }
      }),
      loadAgentSkill: async () => null
    })

    expect(callModel.mock.calls[1]?.[2]).toEqual({
      elapsedMs: expect.any(Number), remainingIterations: expect.any(Number),
      isRecoveryAttempt: true,
      isContextRecoveryAttempt: true
    })
    expect(callModel.mock.calls[2]?.[2]).toEqual({
      elapsedMs: expect.any(Number), remainingIterations: expect.any(Number),
      isRecoveryAttempt: false,
      isContextRecoveryAttempt: true
    })
    expect(result.answer).toBe('Recovered from compact context.')
    expect(onProgressMessage).toHaveBeenCalledWith(
      'The saved context needs to be reduced. I am rebuilding it from the retained sources and retrying once.'
    )
  })

  it('recovers before executing a truncated tool-call batch', async () => {
    const executeFunction = vi.fn()
    const callModel = vi
      .fn()
      .mockResolvedValueOnce({
        toolCalls: [
          toolCall('partial-call', CALLABLE_TOOL_NAME, { query: 'partial' })
        ],
        isTruncated: true
      })
      .mockResolvedValueOnce({ textContent: 'Recovered without partial work.' })

    const result = await runAgentLoop({
      transcript: [{ role: 'user', content: 'Finish this request.' }],
      catalog: createCatalog(),
      callModel,
      executeFunction,
      loadAgentSkill: async () => null
    })

    expect(callModel).toHaveBeenCalledTimes(2)
    expect(callModel.mock.calls[1]?.[2]).toEqual({
      elapsedMs: expect.any(Number), remainingIterations: expect.any(Number),
      isRecoveryAttempt: true,
      isOutputRecoveryAttempt: true
    })
    expect(executeFunction).not.toHaveBeenCalled()
    expect(result.answer).toBe('Recovered without partial work.')
  })

  it('retries a truncated completion instead of returning partial text', async () => {
    const callModel = vi
      .fn()
      .mockResolvedValueOnce({
        textContent: 'Partial answer',
        isTruncated: true
      })
      .mockResolvedValueOnce({ textContent: 'Complete answer.' })

    const result = await runAgentLoop({
      transcript: [{ role: 'user', content: 'Explain it.' }],
      catalog: createCatalog(),
      callModel,
      executeFunction: async () => {
        throw new Error('should not execute')
      },
      loadAgentSkill: async () => null
    })

    expect(callModel).toHaveBeenCalledTimes(2)
    expect(result.answer).toBe('Complete answer.')
    expect(result.transcript).not.toContainEqual({
      role: 'assistant',
      content: 'Partial answer'
    })
  })

  it('pauses with the complete transcript when clarification is required', async () => {
    const result = await runAgentLoop({
      transcript: [{ role: 'user', content: 'Send it.' }],
      catalog: createCatalog(),
      callModel: async () => ({
        toolCalls: [
          toolCall('clarify-1', AGENT_CLARIFICATION_TOOL_NAME, {
            question: 'Which recipient should I use?'
          })
        ]
      }),
      executeFunction: async () => {
        throw new Error('should not execute')
      },
      loadAgentSkill: async () => null
    })

    expect(result).toMatchObject({
      intent: 'clarification',
      answer: 'Which recipient should I use?'
    })
    expect(result.transcript.at(-1)).toEqual({
      role: 'tool',
      toolCallId: 'clarify-1',
      toolName: AGENT_CLARIFICATION_TOOL_NAME,
      content: 'Clarification requested. Wait for the owner response.'
    })
  })

  it('continues from tool evidence when review rejects an unnecessary clarification', async () => {
    const ownerMessage = {
      role: 'user' as const,
      content: 'Check why the previous turn missed the cache.'
    }
    const callModel = vi.fn()
      .mockResolvedValueOnce({
        toolCalls: [toolCall('unnecessary-pause', AGENT_CLARIFICATION_TOOL_NAME, {
          question: 'test'
        })]
      })
      .mockResolvedValueOnce({ textContent: JSON.stringify({
        status: 'continue',
        reason: 'No owner input is missing. Inspect the available usage logs.'
      }) })
      .mockImplementationOnce(async (messages, _tools, options) => {
        expect(options.isCompletionReview).toBeUndefined()
        expect(messages.at(-1)?.content).toContain('No owner input is missing')
        expect(JSON.stringify(messages)).not.toContain('<clarification_review>')

        return {
          toolCalls: [toolCall('inspect-usage', CALLABLE_TOOL_NAME, {
            query: 'usage logs'
          })]
        }
      })
      .mockResolvedValueOnce({ textContent: 'The usage logs report a cold cache.' })
      .mockResolvedValueOnce({ textContent: JSON.stringify({
        status: 'complete', reason: 'The inspected logs support the answer.'
      }) })
    const executeFunction = vi.fn(async () => ({ execution: {
      function: callable.qualifiedName,
      status: 'success',
      observation: 'The usage logs report a cold cache.'
    } }))

    const result = await runLongAgentTurn({
      transcript: [ownerMessage],
      catalog: createCatalog(),
      callModel,
      executeFunction,
      loadAgentSkill: async () => null
    })

    expect(result.intent).toBe('answer')
    expect(result.answer).toBe('The usage logs report a cold cache.')
    expect(executeFunction).toHaveBeenCalledOnce()
    expect(callModel.mock.calls[1]?.[2]).toMatchObject({ isCompletionReview: true })
    const review = JSON.parse(callModel.mock.calls[1]?.[0].at(-2).content)

    expect(review.review_intent).toBe('clarification')
    const instructions = callModel.mock.calls[1]![2].reviewInstructions
    expect(instructions).toContain('<clarification_review>')
    expect(instructions).not.toContain(INTERACTION_APPROVAL)
    expect(callModel.mock.calls[4]![2].reviewInstructions).toContain('<completion_review>')

    const answerReviewMessages = callModel.mock.calls[4]![0] as AgentToolTranscriptMessage[]

    expect(answerReviewMessages.slice(0, -2).filter((message) => message.role === 'user'))
      .toEqual([ownerMessage])
  })

  it.each(['browser_use__browser-use__run', 'computer_use__cua__act', CALLABLE_TOOL_NAME])(
    'uses current UI evidence for clarification review after %s', async (name) => {
      const callModel = vi.fn()
        .mockResolvedValueOnce({ toolCalls: [toolCall('ask', AGENT_CLARIFICATION_TOOL_NAME, {
          question: 'Approve the proposed text?', confirmation: true
        })] })
        .mockResolvedValueOnce({ textContent: JSON.stringify({ status: 'complete', reason: 'Await approval.' }) })
      await runLongAgentTurn({
        transcript: [
          { role: 'user', content: 'Open the draft.' },
          { role: 'assistant', content: '', toolCalls: [toolCall('open', 'computer_use__cua__act', {})] },
          { role: 'tool', toolCallId: 'open', toolName: 'computer_use__cua__act', content: 'Opened.' },
          { role: 'user', content: 'Prepare the message.' },
          { role: 'assistant', content: '', toolCalls: [toolCall('draft', name, {})] },
          { role: 'tool', toolCallId: 'draft', toolName: name, content: 'Draft ready.' }
        ],
        catalog: createCatalog(), callModel, executeFunction: vi.fn(), loadAgentSkill: async () => null
      })
      const instructions = callModel.mock.calls[1]![2].reviewInstructions
      expect(instructions.includes(INTERACTION_APPROVAL)).toBe(name !== CALLABLE_TOOL_NAME)
    }
  )

  it.each([false, true])('accepts a reviewed clarification with unfinished work at the iteration limit=%s', async (atLimit) => {
    const callModel = vi.fn()
      .mockResolvedValueOnce({
        toolCalls: [toolCall('missing-recipient', AGENT_CLARIFICATION_TOOL_NAME, {
          question: 'Which recipient should I use?'
        })]
      })
      .mockResolvedValueOnce({ textContent: JSON.stringify({
        status: 'complete', reason: 'The recipient is required and only the owner can select it.'
      }) })
    const result = await runAgentLoopWithCompletionReview({
      transcript: [{ role: 'user', content: 'Send the document.' }],
      catalog: createCatalog(),
      initialTrackedSteps: [{ label: 'Send the document', status: 'pending' }],
      maxIterations: atLimit ? 0 : 1,
      callModel,
      executeFunction: vi.fn(),
      loadAgentSkill: async () => null
    })

    expect(result.intent).toBe('clarification')
    expect(result.answer).toBe('Which recipient should I use?')
    expect(result.trackedSteps[0]?.status).toBe('pending')
    expect(callModel).toHaveBeenCalledTimes(2)
    expect(callModel.mock.calls[1]?.[2]).toMatchObject({ isCompletionReview: true })
  })

  it.each([null, 'continue'])('preserves work instead of pausing on an unapproved clarification at the iteration limit: %s', async (verdict) => {
    const callModel = vi.fn()
      .mockResolvedValueOnce({
        toolCalls: [toolCall('unapproved-pause', AGENT_CLARIFICATION_TOOL_NAME, {
          question: 'May I continue?'
        })]
      })
      .mockResolvedValue(verdict === null ? null : { textContent: JSON.stringify({
        status: verdict, reason: 'The owner has already authorized this work.'
      }) })
    const result = await runAgentLoopWithCompletionReview({
      transcript: [{ role: 'user', content: 'Inspect the logs.' }],
      catalog: createCatalog(),
      maxIterations: 0,
      callModel,
      executeFunction: vi.fn(),
      loadAgentSkill: async () => null
    })

    expect(result.intent).toBe('error')
    expect(result.answer).toContain('progress')
    expect(result.answer).not.toContain('May I continue?')
    expect(callModel.mock.calls[1]?.[2]).toMatchObject({ isCompletionReview: true })
  })

  it.each(['browser_use.browser-use.run', 'computer_use.cua.act'])(
    'does not dispatch %s alongside a request for approval', async (qualifiedName) => {
      const catalog = createCatalog()
      const name = qualifiedName.replaceAll('.', '__')
      const [toolkitId, toolId, functionName] = qualifiedName.split('.') as [string, string, string]
      catalog.functionsByToolName.set(name, { ...callable, qualifiedName, toolkitId, toolId, functionName })
      const ask = toolCall('ask', AGENT_CLARIFICATION_TOOL_NAME, { question: 'Post this draft?', confirmation: true })
      const executeFunction = vi.fn()
      const result = await runAgentLoop({
        transcript: [{ role: 'user', content: 'Prepare a public announcement.' }],
        catalog, executeFunction, loadAgentSkill: async () => null,
        callModel: vi.fn()
          .mockResolvedValueOnce({ toolCalls: [toolCall('input', name, { query: 'apply' }), ask] })
          .mockResolvedValueOnce({ toolCalls: [{ ...ask, id: 'alone' }] })
      })
      expect(executeFunction).not.toHaveBeenCalled()
      expect(result.intent).toBe('clarification')
      expect(result.transcript.filter((message) => message.role === 'tool')).toHaveLength(3)
    }
  )

  it.each(['before', 'after'])(
    'consumes tool evidence before accepting clarification emitted %s another call',
    async (position) => {
      const clarification = toolCall('clarify-recipient', AGENT_CLARIFICATION_TOOL_NAME, {
        question: 'Which recipient should I use?'
      })
      const lookup = toolCall('lookup-recipient', CALLABLE_TOOL_NAME, {
        query: 'recipient'
      })
      const observation = 'The requested recipient is Alice.'
      const executeFunction = vi.fn(async () => ({
        execution: {
          function: callable.qualifiedName,
          status: 'success',
          observation
        }
      }))
      const callModel = vi.fn()
        .mockResolvedValueOnce({
          toolCalls: position === 'before'
            ? [clarification, lookup]
            : [lookup, clarification]
        })
        .mockImplementationOnce(async (messages: AgentToolTranscriptMessage[]) => {
          expect(messages).toContainEqual({
            role: 'tool',
            toolCallId: lookup.id,
            toolName: CALLABLE_TOOL_NAME,
            content: observation
          })
          expect(messages).toContainEqual({
            role: 'tool',
            toolCallId: clarification.id,
            toolName: AGENT_CLARIFICATION_TOOL_NAME,
            content: expect.stringContaining('Clarification request rejected:')
          })

          return { textContent: 'The recipient is Alice.' }
        })

      const result = await runAgentLoop({
        transcript: [{ role: 'user', content: 'Find the requested recipient.' }],
        catalog: createCatalog(),
        callModel,
        executeFunction,
        loadAgentSkill: async () => null
      })

      expect(executeFunction).toHaveBeenCalledTimes(1)
      expect(callModel).toHaveBeenCalledTimes(2)
      expect(result).toMatchObject({
        intent: 'answer',
        answer: 'The recipient is Alice.'
      })
      expect(result.transcript.filter((message) => message.role === 'tool'))
        .toHaveLength(2)
    }
  )

  it.each(['answer', 'cancelled'])(
    'allows the %s outcome at the iteration limit without further operational work',
    async (intent) => {
      useAgentModel()
      const callModel = vi.fn(async (messages, tools, options) => {
        if (!options.isFinalizationAttempt) {
          return {
            toolCalls: [
              toolCall('lookup-before-limit', CALLABLE_TOOL_NAME, {
                query: 'Leon'
              })
            ]
          }
        }

        expect(messages.at(-1)).toMatchObject({
          role: 'tool',
          content: 'Found enough evidence.'
        })
        expect(tools.map((tool) => tool.function.name)).toEqual([
          AGENT_CLARIFICATION_TOOL_NAME,
          AGENT_CANCELLATION_TOOL_NAME
        ])
        const completion = intent === 'cancelled'
          ? { toolCalls: [toolCall('cancel-limit', AGENT_CANCELLATION_TOOL_NAME, {
              acknowledgment: 'Stopped.'
            })] }
          : { output: 'Here is the complete supported answer.' }
        coreMocks.prompt.mockResolvedValueOnce(completion)
        const duty = new ReActLLMDuty({ input: 'Find the answer.' })
        Object.assign(duty, { writeAgentPromptLog: vi.fn() })
        const result = await duty['callAgentModel'](
          messages, AGENT_SYSTEM_PROMPT, tools, options
        )
        const request = coreMocks.prompt.mock.lastCall?.[1]
        expect(request.toolChoice).toBe('auto')
        expect(request.tools).toEqual(tools)

        return result
      })

      const result = await runAgentLoop({
        transcript: [{ role: 'user', content: 'Find the answer.' }],
        catalog: createCatalog(),
        maxIterations: 1,
        callModel,
        executeFunction: async () => ({
          execution: {
            function: callable.qualifiedName,
            status: 'success',
            observation: 'Found enough evidence.',
            requestedToolInput: JSON.stringify({ query: 'Leon' })
          }
        }),
        loadAgentSkill: async () => null
      })

      expect(callModel).toHaveBeenCalledTimes(2)
      expect(callModel.mock.calls[1]?.[2]).toEqual({
        isRecoveryAttempt: false,
        isFinalizationAttempt: true
      })
      expect(result.intent).toBe(intent)
      expect(result.answer).toBe(intent === 'cancelled'
        ? 'Stopped.'
        : 'Here is the complete supported answer.')
    }
  )

  it('preserves clarification for missing owner information at the iteration limit', async () => {
    const callModel = vi.fn(async (_messages, _tools, options) => {
      if (!options.isFinalizationAttempt) {
        return {
          toolCalls: [
            toolCall('lookup-before-pause', CALLABLE_TOOL_NAME, {
              query: 'Leon'
            })
          ]
        }
      }

      return {
        toolCalls: [
          toolCall('missing-source', AGENT_CLARIFICATION_TOOL_NAME, {
            explanation: 'The remaining document has no supplied path.',
            alternatives: [
              'Provide its path.',
              'Attach the document.'
            ],
            question: 'Where is the remaining document?'
          })
        ]
      }
    })

    const result = await runAgentLoop({
      transcript: [{ role: 'user', content: 'Verify every source.' }],
      catalog: createCatalog(),
      maxIterations: 1,
      callModel,
      executeFunction: async () => ({
        execution: {
          function: callable.qualifiedName,
          status: 'success',
          observation: 'The first source is verified.',
          requestedToolInput: JSON.stringify({ query: 'Leon' })
        }
      }),
      loadAgentSkill: async () => null
    })

    expect(result.intent).toBe('clarification')
    expect(result.answer).toContain(
      'The remaining document has no supplied path.'
    )
    expect(result.answer).toContain(
      '- Provide its path.'
    )
    expect(result.answer).toContain('Where is the remaining document?')
    expect(result.answer).not.toContain('May I continue')
    expect(result.transcript.at(-1)).toMatchObject({
      role: 'tool',
      toolName: AGENT_CLARIFICATION_TOOL_NAME
    })
  })

  it('falls back to a resumable continuation when finalization fails', async () => {
    const callModel = vi
      .fn()
      .mockResolvedValueOnce({
        toolCalls: [
          toolCall('lookup-before-fallback', CALLABLE_TOOL_NAME, {
            query: 'Leon'
          })
        ]
      })
      .mockResolvedValueOnce(null)

    const result = await runAgentLoop({
      transcript: [{ role: 'user', content: '<user_request>Finish this request.</user_request><context_manifest>CONTEXT_CANARY_7812</context_manifest>' }],
      catalog: createCatalog(),
      maxIterations: 1,
      callModel,
      executeFunction: async () => ({
        execution: {
          function: callable.qualifiedName,
          status: 'success',
          observation: 'Partial progress saved.',
          requestedToolInput: JSON.stringify({ query: 'Leon' })
        }
      }),
      loadAgentSkill: async () => null
    })

    expect(result.intent).toBe('error')
    expect(callModel).toHaveBeenCalledTimes(3)
    expect(result.answer).not.toContain('CONTEXT_CANARY_7812')
    expect(result.answer).not.toContain('context_manifest')
    expect(result.answer).not.toContain('Partial progress saved.')
    expect(result.executionHistory[0]?.observation).toBe('Partial progress saved.')
    expect(result.transcript[0]?.content).toContain('CONTEXT_CANARY_7812')
    expect(result.answer).toContain(
      'Check the saved progress and continue the unfinished task'
    )
    expect(result.answer).not.toContain('May I continue')
  })

  it('retries failed finalization from a bounded evidence-only transcript', async () => {
    const callModel = vi
      .fn()
      .mockResolvedValueOnce({
        toolCalls: [
          toolCall('lookup-before-recovery', CALLABLE_TOOL_NAME, {
            query: 'Leon'
          })
        ]
      })
      .mockResolvedValueOnce(null)
      .mockImplementationOnce(async (messages, tools, options) => {
        expect(messages).toHaveLength(1)
        expect(messages[0]?.content).toContain('<original_owner_request>')
        expect(messages[0]?.content).toContain('Verified evidence.')
        expect(tools.map((tool) => tool.function.name)).toEqual([
          AGENT_CLARIFICATION_TOOL_NAME,
          AGENT_CANCELLATION_TOOL_NAME
        ])
        expect(options).toEqual({
          isRecoveryAttempt: true,
          isFinalizationAttempt: true,
          isContextRecoveryAttempt: true
        })
        return { textContent: 'Recovered evidence-based answer.' }
      })

    const result = await runAgentLoop({
      transcript: [{ role: 'user', content: 'Finish this request.' }],
      catalog: createCatalog(),
      maxIterations: 1,
      callModel,
      executeFunction: async () => ({
        execution: {
          function: callable.qualifiedName,
          status: 'success',
          observation: 'Verified evidence.',
          requestedToolInput: JSON.stringify({ query: 'Leon' })
        }
      }),
      loadAgentSkill: async () => null
    })

    expect(result.intent).toBe('answer')
    expect(result.answer).toBe('Recovered evidence-based answer.')
  })

  it('rejects hallucinated operational tools during finalization', async () => {
    const executeFunction = vi.fn().mockResolvedValue({
      execution: {
        function: callable.qualifiedName,
        status: 'success',
        observation: 'Unexpected execution.',
        requestedToolInput: JSON.stringify({ query: 'Leon' })
      }
    })
    const callModel = vi
      .fn()
      .mockResolvedValueOnce({
        toolCalls: [
          toolCall('allowed-before-checkpoint', CALLABLE_TOOL_NAME, {
            query: 'Leon'
          })
        ]
      })
      .mockResolvedValueOnce({
        toolCalls: [
          toolCall('hallucinated-final-tool', CALLABLE_TOOL_NAME, {
            query: 'Leon'
          })
        ]
      })

    const result = await runAgentLoop({
      transcript: [{ role: 'user', content: 'Finish this request.' }],
      catalog: createCatalog(),
      maxIterations: 1,
      callModel,
      executeFunction,
      loadAgentSkill: async () => null
    })

    expect(executeFunction).toHaveBeenCalledTimes(1)
    expect(callModel).toHaveBeenCalledTimes(3)
    expect(result.intent).toBe('error')
    expect(result.answer).not.toContain('Unexpected execution.')
    expect(result.executionHistory[0]?.observation).toBe('Unexpected execution.')
    expect(result.answer).not.toContain('May I continue')
  })

  it('preserves progress and reports the current provider failure after context recovery', async () => {
    const callModel = vi
      .fn()
      .mockRejectedValueOnce(
        new AgentModelProviderError('Context pressure.', true)
      )
      .mockRejectedValueOnce(new Error('Provider still unavailable.'))

    const result = await runAgentLoop({
      transcript: [{ role: 'user', content: 'Prepare the security report.' }],
      catalog: createCatalog(),
      initialExecutionHistory: [
        {
          function: callable.qualifiedName,
          status: 'success',
          observation: 'TLS configuration verified.',
          stepLabel: 'Verify TLS'
        }
      ],
      initialTrackedSteps: [
        { label: 'Verify TLS', status: 'completed' },
        { label: 'Review unresolved findings', status: 'in_progress' }
      ],
      callModel,
      executeFunction: async () => {
        throw new Error('should not execute')
      },
      loadAgentSkill: async () => null
    })

    expect(result.intent).toBe('error')
    expect(result.answer).toContain('model provider failed')
    expect(result.answer).not.toContain('task context')
    expect(result.executionHistory[0]?.observation).toBe('TLS configuration verified.')
    expect(result.answer).toContain(
      'Reported progress: 1/2 steps completed.'
    )
    expect(result.answer).toContain(
      'Remaining: Review unresolved findings.'
    )
  })

  it('honors direct tool handoffs for explicitly forced tools', async () => {
    const callModel = vi.fn().mockResolvedValue({
      toolCalls: [
        toolCall('terminal-1', CALLABLE_TOOL_NAME, { query: 'Leon' })
      ]
    })

    const result = await runAgentLoop({
      transcript: [{ role: 'user', content: 'Run it.' }],
      catalog: createCatalog(),
      callModel,
      executeFunction: async () => ({
        execution: {
          function: callable.qualifiedName,
          status: 'success',
          observation: 'Done.',
          requestedToolInput: JSON.stringify({ query: 'Leon' })
        },
        handoffSignal: {
          intent: 'answer',
          draft: 'The tool completed the request.'
        }
      }),
      loadAgentSkill: async () => null,
      allowDirectAnswerHandoff: true
    })

    expect(callModel).toHaveBeenCalledOnce()
    expect(result.answer).toBe('The tool completed the request.')
    expect(result.intent).toBe('answer')
  })

  it('stops immediately when a tool requires owner action', async () => {
    const callModel = vi.fn().mockResolvedValue({
      toolCalls: [
        toolCall('owner-action-1', CALLABLE_TOOL_NAME, { query: 'Leon' })
      ]
    })

    const result = await runAgentLoop({
      transcript: [{ role: 'user', content: 'Open the browser.' }],
      catalog: createCatalog(),
      callModel,
      executeFunction: async () => ({
        execution: {
          function: callable.qualifiedName,
          status: 'error',
          observation: 'Browser authorization is required.'
        },
        handoffSignal: {
          intent: 'clarification',
          draft: 'Enable browser authorization, then tell me to retry.'
        }
      }),
      loadAgentSkill: async () => null
    })

    expect(callModel).toHaveBeenCalledOnce()
    expect(result.intent).toBe('clarification')
    expect(result.answer).toBe(
      'Enable browser authorization, then tell me to retry.'
    )
  })

  it('keeps ordinary tool answers as observations until the model finishes', async () => {
    let modelTurn = 0

    const result = await runAgentLoop({
      transcript: [{ role: 'user', content: 'Complete both steps.' }],
      catalog: createCatalog(),
      callModel: async (messages) => {
        modelTurn += 1
        if (modelTurn === 1) {
          return {
            toolCalls: [
              toolCall('answer-1', CALLABLE_TOOL_NAME, { query: 'Leon' })
            ]
          }
        }

        expect(messages.at(-1)).toMatchObject({
          role: 'tool',
          content: 'First step complete.'
        })
        return { textContent: 'Both steps are complete.' }
      },
      executeFunction: async () => ({
        execution: {
          function: callable.qualifiedName,
          status: 'success',
          observation: 'First step complete.',
          requestedToolInput: JSON.stringify({ query: 'Leon' })
        },
        handoffSignal: {
          intent: 'answer',
          draft: 'First step complete.'
        }
      }),
      loadAgentSkill: async () => null
    })

    expect(modelTurn).toBe(2)
    expect(result.answer).toBe('Both steps are complete.')
  })

  it.each([
    { selection: 'all independent reads', overflow: {}, stopsAfterFirstBatch: false },
    { selection: 'a call that may write', overflow: { readOnly: false }, stopsAfterFirstBatch: true },
    { selection: 'a serial read', overflow: { concurrency: ToolConcurrency.Serial }, stopsAfterFirstBatch: true }
  ])('handles a wide tool response with $selection', async ({ overflow, stopsAfterFirstBatch }) => {
    const catalog = createCatalog()
    const read = {
      ...callable,
      functionConfig: { ...callable.functionConfig, read_only: true }
    }
    const overflowName = 'test__lookup__overflow'
    catalog.functionsByToolName.set(CALLABLE_TOOL_NAME, read)
    catalog.functionsByToolName.set(overflowName, {
      ...read,
      qualifiedName: 'test.lookup.overflow',
      concurrency: overflow.concurrency,
      functionConfig: { ...read.functionConfig, read_only: overflow.readOnly ?? true }
    })
    const calls = Array.from(
      { length: AGENT_MAX_PARALLEL_TOOL_CALLS + 4 },
      (_, index) => toolCall(
        `lookup-${index}`, index === AGENT_MAX_PARALLEL_TOOL_CALLS ? overflowName : CALLABLE_TOOL_NAME,
        { query: `query-${index}` }
      )
    )
    const expectedCalls = stopsAfterFirstBatch ? calls.slice(0, AGENT_MAX_PARALLEL_TOOL_CALLS) : calls
    let active = 0
    let peak = 0
    const executeFunction = vi.fn(async (fn: AgentCallableFunction, toolInput: string) => {
      active += 1
      peak = Math.max(peak, active)
      await Promise.resolve()
      active -= 1

      return {
        execution: {
          function: fn.qualifiedName,
          status: 'success' as const,
          observation: `Completed ${toolInput}.`,
          requestedToolInput: toolInput
        }
      }
    })
    const callModel = vi.fn()
      .mockResolvedValueOnce({ toolCalls: calls })
      .mockImplementationOnce(async (messages: AgentToolTranscriptMessage[]) => {
        const results = messages.flatMap((message) => message.role === 'tool' ? [message.toolCallId] : [])
        expect(results).toEqual(expectedCalls.map((call) => call.id))

        return { textContent: 'The lookups are complete.' }
      })

    const result = await runAgentLoop({
      transcript: [{ role: 'user', content: 'Run the requested tool calls.' }],
      catalog,
      callModel,
      executeFunction,
      loadAgentSkill: async () => null
    })

    expect(result.intent).toBe('answer')
    expect(executeFunction).toHaveBeenCalledTimes(expectedCalls.length)
    expect(peak).toBe(AGENT_MAX_PARALLEL_TOOL_CALLS)
    expect(callModel).toHaveBeenCalledTimes(2)
  })

  it.each(['none', 'valid', 'invalid'])(
    'keeps text reads in order across dispatch groups with a leading plan (%s)',
    async (plan) => {
      const catalog = createCatalog()
      const parts = [fileTool.toolkit_id, fileTool.tool_id, 'read']
      const name = parts.join('__')
      const reads = Array.from({ length: AGENT_MAX_PARALLEL_TOOL_CALLS + 2 }, (_, index) =>
        toolCall(`read-${index}`, name, { path: `source-${index}.txt` })
      )
      const steps = plan === 'valid' ? [{ label: 'Inspect sources', status: 'in_progress' }] : []
      const calls = plan === 'none'
        ? reads
        : [toolCall('plan', AGENT_PLAN_TOOL_NAME, { steps }), ...reads]
      const retained = plan === 'invalid' ? calls.slice(0, AGENT_MAX_PARALLEL_TOOL_CALLS) : calls
      const completed: string[] = []

      catalog.functionsByToolName.set(name, {
        toolkitId: fileTool.toolkit_id,
        toolId: fileTool.tool_id,
        functionName: 'read',
        qualifiedName: parts.join('.'),
        concurrency: fileTool.concurrency as ToolConcurrency,
        functionConfig: fileTool.functions.read
      })

      const result = await runAgentLoop({
        transcript: [{ role: 'user', content: 'Inspect these sources in order.' }],
        catalog,
        callModel: vi.fn()
          .mockResolvedValueOnce({ toolCalls: calls })
          .mockResolvedValueOnce({ textContent: 'Sources inspected.' }),
        executeFunction: async (fn, input) => {
          const index = completed.length

          await Promise.resolve()
          expect(input).toBe(reads[index]?.function.arguments)
          completed.push(input)

          return {
            execution: { function: fn.qualifiedName, status: 'success', observation: input, requestedToolInput: input }
          }
        },
        loadAgentSkill: async () => null
      })

      expect(completed).toHaveLength(retained.filter((call) => call.function.name === name).length)
      expect(result.transcript.flatMap((message) =>
        message.role === 'tool' ? [message.toolCallId] : []
      )).toEqual(retained.map((call) => call.id))
    }
  )

  it('settles wide read batches before applying a change of direction', async () => {
    const catalog = createCatalog()
    catalog.functionsByToolName.set(CALLABLE_TOOL_NAME, {
      ...callable,
      functionConfig: { ...callable.functionConfig, read_only: true }
    })
    const update: AgentToolTranscriptMessage = { role: 'user', content: 'Stop the remaining lookups.' }
    const pending: AgentToolTranscriptMessage[] = []
    const calls = Array.from({ length: AGENT_MAX_PARALLEL_TOOL_CALLS + 1 }, (_, index) =>
      toolCall(`lookup-${index}`, CALLABLE_TOOL_NAME, { query: `query-${index}` })
    )
    const callModel = vi.fn()
      .mockResolvedValueOnce({ toolCalls: calls })
      .mockImplementationOnce(async (messages: AgentToolTranscriptMessage[]) => {
        expect(messages.slice(-2)).toEqual([
          expect.objectContaining({
            role: 'tool',
            toolCallId: calls.at(-1)?.id,
            content: expect.stringContaining('new owner instructions')
          }),
          update
        ])

        return { textContent: 'Stopped.' }
      })
    const executeFunction = vi.fn(async (_fn: AgentCallableFunction, toolInput: string) => {
      if (toolInput === calls[0]?.function.arguments) {
        pending.push(update)
      }

      return { execution: {
        function: callable.qualifiedName, status: 'success', observation: toolInput, requestedToolInput: toolInput
      } }
    })

    const result = await runAgentLoop({
      transcript: [{ role: 'user', content: 'Run every lookup.' }],
      catalog,
      callModel,
      executeFunction,
      drainOwnerMessages: async () => pending.splice(0),
      loadAgentSkill: async () => null
    })

    expect(result.answer).toBe('Stopped.')
    expect(executeFunction).toHaveBeenCalledTimes(AGENT_MAX_PARALLEL_TOOL_CALLS)
  })

  it('keeps optional plans and Agent Skills inside the same loop', async () => {
    const skill = {
      id: 'video-inspection',
      name: 'Video Inspection',
      description: 'Inspect a source video.',
      rootPath: '/tmp/video-inspection',
      skillPath: '/tmp/video-inspection/SKILL.md',
      instructions: 'Inspect the direct source first.'
    }
    const onPlanUpdated = vi.fn()
    const onAgentSkillLoaded = vi.fn()
    let modelTurn = 0

    const result = await runAgentLoop({
      transcript: [{ role: 'user', content: 'Complete the workflow.' }],
      catalog: createCatalog(),
      callModel: async () => {
        modelTurn += 1
        if (modelTurn === 1) {
          return {
            toolCalls: [
              toolCall('plan-1', AGENT_PLAN_TOOL_NAME, {
                steps: [
                  { label: 'Inspect source', status: 'in_progress' }
                ]
              })
            ]
          }
        }
        if (modelTurn === 2) {
          return {
            toolCalls: [
              toolCall('skill-1', AGENT_SKILL_TOOL_NAME, {
                skill_id: 'video-inspection'
              })
            ]
          }
        }
        if (modelTurn === 3) return { toolCalls: [toolCall('plan-2', AGENT_PLAN_TOOL_NAME, {
          steps: [{ label: 'Inspect source', status: 'completed' }]
        })] }
        return { textContent: 'Workflow complete.' }
      },
      executeFunction: async () => {
        throw new Error('should not execute')
      },
      loadAgentSkill: async () => skill,
      onPlanUpdated,
      onAgentSkillLoaded
    })

    expect(onPlanUpdated).toHaveBeenCalledWith([
      { label: 'Inspect source', status: 'in_progress' }
    ])
    expect(onAgentSkillLoaded).toHaveBeenCalledOnce()
    expect(result.answer).toBe('Workflow complete.')

    const receipt = result.transcript.find((message) =>
      message.role === 'tool' && message.toolCallId === 'skill-1'
    )!
    const { name, skillPath, instructions } = skill
    const otherResult = result.transcript.find((message) =>
      message.role === 'tool' && message.toolCallId === 'plan-2'
    )!
    const messages: AgentToolTranscriptMessage[] = [receipt, otherResult]

    appendAgentRuntimeContext(messages, {
      active_skill: { name, path: skillPath, instructions }
    })

    const [loaded, plan, context] = reuseToolContext(messages)
    expect(plan).toEqual(otherResult)
    expect(loaded).toMatchObject({ role: 'tool', toolCallId: 'skill-1' })
    expect(loaded?.content).not.toContain(instructions)
    expect(context?.content).toContain(instructions)
    expect(reuseToolContext([receipt])[0]?.content).toContain(instructions)

    const changed: AgentToolTranscriptMessage[] = [receipt]
    appendAgentRuntimeContext(changed, {
      active_skill: { name, path: skillPath, instructions: 'Verify the format first.' }
    })
    expect(reuseToolContext(changed)[0]?.content).toContain(instructions)
  })

  it.each([
    {
      reason: 'the active experience limit',
      result: ExperienceLoadLimit.Count,
      observation: 'This task is at its active experience limit. Continue with loaded guidance or use tools.'
    },
    {
      reason: 'the remaining byte budget',
      result: ExperienceLoadLimit.Bytes,
      observation: 'This experience is too large for the task’s remaining guidance budget. Continue with loaded guidance or use tools.'
    },
    {
      reason: 'an unavailable experience',
      result: null,
      observation: `Agent Skill "${EXPERIENCE_PREFIX}service-recovery" is not available.`
    }
  ])('reports $reason in the experience load result', async ({ result, observation }) => {
    const skillId = `${EXPERIENCE_PREFIX}service-recovery`

    const loop = await runAgentLoop({
      transcript: [{ role: 'user', content: 'Recover the service.' }],
      catalog: createCatalog(),
      callModel: async (messages) => {
        if (messages.at(-1)?.role === 'user') {
          return {
            toolCalls: [toolCall('experience-load', AGENT_SKILL_TOOL_NAME, { skill_id: skillId })]
          }
        }

        expect(messages.at(-1)).toMatchObject({
          role: 'tool',
          toolCallId: 'experience-load',
          content: observation
        })
        return { textContent: 'I’ll continue with the available guidance.' }
      },
      executeFunction: vi.fn(),
      loadAgentSkill: async () => result
    })

    expect(loop.answer).toBe('I’ll continue with the available guidance.')
  })

  it('blocks an identical tool call and reuses its prior observation', async () => {
    const onToolCallSkipped = vi.fn()
    const executeFunction = vi.fn().mockResolvedValue({
      execution: {
        function: callable.qualifiedName,
        status: 'success',
        observation: 'Found once.',
        requestedToolInput: JSON.stringify({ query: 'Leon' })
      }
    })
    let modelTurn = 0

    const result = await runAgentLoop({
      transcript: [{ role: 'user', content: 'Find Leon.' }],
      catalog: createCatalog(),
      callModel: async (messages) => {
        modelTurn += 1
        if (modelTurn <= 2) {
          return {
            toolCalls: [
              toolCall(`lookup-${modelTurn}`, CALLABLE_TOOL_NAME, {
                query: 'Leon'
              })
            ]
          }
        }

        expect(messages.at(-1)).toMatchObject({
          role: 'tool',
          content: expect.stringContaining('Duplicate call blocked')
        })
        return { textContent: 'I reused the first result.' }
      },
      executeFunction,
      onToolCallSkipped,
      loadAgentSkill: async () => null
    })

    expect(executeFunction).toHaveBeenCalledOnce()
    expect(onToolCallSkipped).toHaveBeenCalledWith(
      'lookup-2', expect.stringContaining('Duplicate call blocked')
    )
    expect(result.answer).toBe('I reused the first result.')
  })

  it.each([
    { readOnly: true, executions: 5, skipped: 1 },
    { readOnly: false, executions: 4, skipped: 2 }
  ])('reloads evicted visual evidence only for read-only calls (read-only: $readOnly)', async ({ readOnly, executions, skipped }) => {
    const catalog = createCatalog()
    catalog.functionsByToolName.set(CALLABLE_TOOL_NAME, {
      ...callable, functionConfig: { ...callable.functionConfig, read_only: readOnly }
    })
    const sources = ['first', 'second', 'third', 'fourth', 'first', 'first']
    const onToolCallSkipped = vi.fn()
    const executeFunction = vi.fn(async (_callable, input: string) => ({
      execution: {
        function: callable.qualifiedName, status: 'success',
        observation: 'Visual source loaded.', requestedToolInput: input
      },
      modelFiles: [{ dataBase64: 'aW1hZ2U=', mediaType: 'image/png' }]
    }))
    let turn = 0
    const result = await runAgentLoop({
      transcript: [{ role: 'user', content: 'Compare the visual sources.' }],
      catalog,
      callModel: async (messages) => {
        if (turn === 4) {
          const original = retainRecentToolImages(messages).find((message) =>
            message.role === 'tool' && message.toolCallId === 'source-1'
          )
          expect(original).not.toHaveProperty('files')
        }

        const source = sources[turn]
        turn += 1
        return source
          ? { toolCalls: [toolCall(`source-${turn}`, CALLABLE_TOOL_NAME, { query: source })] }
          : { textContent: 'The visual comparison is complete.' }
      },
      executeFunction, onToolCallSkipped, loadAgentSkill: async () => null
    })

    expect(executeFunction).toHaveBeenCalledTimes(executions)
    expect(onToolCallSkipped).toHaveBeenCalledTimes(skipped)
    expect(onToolCallSkipped).toHaveBeenLastCalledWith(
      'source-6', expect.stringContaining('Duplicate call blocked')
    )
    expect(result.transcript.find((message) =>
      message.role === 'tool' && message.toolCallId === 'source-5'
    )).toMatchObject(readOnly
      ? { files: [{ mediaType: 'image/png' }] }
      : { content: expect.stringContaining('Duplicate call blocked') })
    expect(result.intent).toBe('answer')
  })

  it.each(['compacted result', 'missing attachments', 'legacy checkpoint'])(
    'reloads read-only evidence after a %s', async (state) => {
      const catalog = createCatalog()
      catalog.functionsByToolName.set(CALLABLE_TOOL_NAME, {
        ...callable, functionConfig: { ...callable.functionConfig, read_only: true }
      })
      const input = { query: 'original' }
      const transcript: AgentToolTranscriptMessage[] = [{ role: 'user', content: 'Inspect the source again.' }]
      if (state !== 'compacted result') {
        transcript.push(
          { role: 'assistant', content: '', toolCalls: [toolCall('original', CALLABLE_TOOL_NAME, input)] },
          { role: 'tool', toolCallId: 'original', toolName: CALLABLE_TOOL_NAME, content: 'Source metadata.' }
        )
      }
      const executeFunction = vi.fn(async () => ({
        execution: {
          function: callable.qualifiedName, status: 'success',
          observation: 'Source inspected.', requestedToolInput: JSON.stringify(input)
        }
      }))

      await runAgentLoop({
        transcript, catalog,
        initialExecutionHistory: [{
          function: callable.qualifiedName, status: 'success',
          observation: 'Source metadata.', requestedToolInput: JSON.stringify(input),
          ...(state === 'legacy checkpoint' ? {} : { toolCallId: 'original', modelFileCount: 1 })
        }],
        callModel: vi.fn()
          .mockResolvedValueOnce({ toolCalls: [toolCall('reload', CALLABLE_TOOL_NAME, input)] })
          .mockResolvedValueOnce({ textContent: 'Source verified.' }),
        executeFunction, loadAgentSkill: async () => null
      })

      expect(executeFunction).toHaveBeenCalledOnce()
    }
  )

  it('bounds successful UI polling even if the model ignores the retry warning', async () => {
    const catalog = createCatalog()
    const observe = {
      ...callable,
      qualifiedName: 'computer_use.cua.observe',
      functionConfig: { ...callable.functionConfig, deduplicate_calls: false }
    }
    catalog.functionsByToolName.set(CALLABLE_TOOL_NAME, observe)
    const input = { query: 'status' }
    let turns = 0
    const result = await runAgentLoop({
      transcript: [{ role: 'user', content: 'Check whether the page is ready.' }],
      catalog, maxIterations: 12, loadAgentSkill: async () => null,
      executeFunction: async () => ({
        execution: {
          function: observe.qualifiedName, status: 'success', requestedToolInput: JSON.stringify(input),
          observation: JSON.stringify({ data: { output: { result: {
            pid: 7, window_id: 2, tree_markdown: 'Waiting', snapshot_id: turns
          } } } })
        }
      }),
      callModel: async (messages, _tools, options) => {
        if (options.isFinalizationAttempt) {
          expect(messages.some((message) => message.content.includes('unchanged evidence'))).toBe(true)
          return { textContent: 'The page is still waiting.' }
        }
        return { toolCalls: [toolCall(String(++turns), CALLABLE_TOOL_NAME, input)] }
      }
    })

    expect(result.executionHistory).toHaveLength(3)
    expect(result.answer).toBe('The page is still waiting.')
  })

  it('allows repeated successful calls when deduplication is disabled', async () => {
    const repeatableCallable: AgentCallableFunction = {
      ...callable,
      functionConfig: {
        ...callable.functionConfig,
        deduplicate_calls: false
      }
    }
    const repeatableCatalog: AgentToolCatalog = {
      ...createCatalog(),
      functionsByToolName: new Map([
        [CALLABLE_TOOL_NAME, repeatableCallable]
      ])
    }
    const executeFunction = vi.fn().mockResolvedValue({
      execution: {
        function: repeatableCallable.qualifiedName,
        status: 'success',
        observation: 'Current state.',
        requestedToolInput: JSON.stringify({ query: 'Leon' })
      }
    })
    let modelTurn = 0

    const result = await runAgentLoop({
      transcript: [{ role: 'user', content: 'Refresh the state twice.' }],
      catalog: repeatableCatalog,
      callModel: async () => {
        modelTurn += 1
        if (modelTurn <= 2) {
          return {
            toolCalls: [
              toolCall(`lookup-${modelTurn}`, CALLABLE_TOOL_NAME, {
                query: 'Leon'
              })
            ]
          }
        }
        return { textContent: 'Both state reads completed.' }
      },
      executeFunction,
      loadAgentSkill: async () => null
    })

    expect(executeFunction).toHaveBeenCalledTimes(2)
    expect(result.answer).toBe('Both state reads completed.')
  })

  it('refreshes observations after mutations while blocking repeated side effects', async () => {
    const catalog = createCatalog()
    const mutationName = 'test__lookup__change'
    catalog.functionsByToolName.set(CALLABLE_TOOL_NAME, {
      ...callable,
      functionConfig: { ...callable.functionConfig, read_only: true }
    })
    catalog.functionsByToolName.set(mutationName, {
      ...callable, qualifiedName: 'test.lookup.change', functionName: 'change'
    })
    catalog.tools.push({
      type: 'function',
      function: { ...catalog.tools[0]!.function, name: mutationName }
    })
    const executeFunction = vi.fn(async (entry: AgentCallableFunction, input: string) => ({
      execution: {
        function: entry.qualifiedName, status: 'success',
        observation: 'Current state.', requestedToolInput: input
      }
    }))
    let turn = 0

    await runAgentLoop({
      transcript: [{ role: 'user', content: 'Observe, change and verify the state.' }],
      catalog,
      callModel: async () => {
        turn += 1
        if (turn <= 4) {
          return { toolCalls: [toolCall(`state-${turn}`,
            turn % 2 === 0 ? mutationName : CALLABLE_TOOL_NAME, { query: 'Leon' })] }
        }

        return { textContent: 'The changed state is verified.' }
      },
      executeFunction,
      loadAgentSkill: async () => null
    })

    expect(executeFunction.mock.calls.map(([entry]) => entry.qualifiedName))
      .toEqual(['test.lookup.run', 'test.lookup.change', 'test.lookup.run'])
  })

  it('keeps a successful shell action from running again with a follow-up check', () => {
    const command = 'orders submit "A & B"'
    const input = (text: string, cwd = '/shop'): string => {
      return JSON.stringify({ command: text, options: { cwd, captureOutput: true } })
    }
    const receipt = (stdout: string): string => {
      return JSON.stringify({
        status: 'success',
        data: { output: { result: { success: true, commandSucceeded: true, returncode: 0, stdout, stderr: '' } } }
      })
    }
    const submitted = {
      function: SHELL_COMMAND,
      status: 'success',
      observation: receipt('Order submitted.'),
      requestedToolInput: JSON.stringify({ command, options: { cwd: '/shop' } })
    }
    const check = 'orders status'
    const chain = input(`${command} && ${check}`)
    const match = (candidate: string, previous = submitted): ReturnType<typeof findDuplicateToolInputMatch> => {
      return findDuplicateToolInputMatch([previous], SHELL_COMMAND, SHELL_COMMAND, candidate)
    }

    expect(match(chain)).toMatchObject({ stepNumber: 1 })
    expect(match(input(command))).toMatchObject({ stepNumber: 1 })
    expect(match(input(check))).toBeNull()
    expect(match(input(`${command} --preview && ${check}`))).toBeNull()
    expect(match(input(command, '/warehouse'))).toBeNull()
    expect(match(chain, { ...submitted, status: 'error' })).toBeNull()
    expect(match(input('cd items && ls'), {
      ...submitted, observation: receipt(''), requestedToolInput: input('cd items')
    })).toBeNull()
  })

  it('blocks overlapping reads of the same tool artifact', () => {
    const previousInput = JSON.stringify({
      outputLogPath: '/tmp/tool-output.log',
      options: { maxChars: 3_000 }
    })
    const candidateInput = JSON.stringify({
      outputLogPath: '/tmp/tool-output.log',
      options: { maxChars: 5_000 }
    })

    expect(
      findDuplicateToolInputMatch(
        [
          {
            function: 'file_system.file.readToolArtifact',
            status: 'success',
            observation: 'Artifact prefix read.',
            requestedToolInput: previousInput
          }
        ],
        'file_system.file.readToolArtifact',
        'Read artifact',
        candidateInput
      )
    ).toMatchObject({ stepNumber: 1 })
  })

  it('allows an identical retry after a failed tool execution', () => {
    const toolInput = JSON.stringify({ level: 35 })

    expect(
      findDuplicateToolInputMatch(
        [
          {
            function: 'device_control.display.set_volume',
            status: 'error',
            observation: 'Transient failure.',
            requestedToolInput: toolInput
          }
        ],
        'device_control.display.set_volume',
        'Set volume',
        toolInput
      )
    ).toBeNull()
  })

  it('reuses observations across reads but refreshes them after state may change', () => {
    const input = JSON.stringify({ path: 'source.ts' })
    const read = {
      function: 'files.read',
      status: 'success',
      observation: 'Current contents.',
      requestedToolInput: input
    }
    const otherRead = { ...read, requestedToolInput: JSON.stringify({ path: 'other.ts' }) }
    const isReadOnly = (name: string): boolean => name === read.function

    expect(findDuplicateToolInputMatch(
      [read, otherRead], read.function, '', input, isReadOnly
    )).toMatchObject({ stepNumber: 1 })

    for (const status of ['success', 'error']) {
      expect(findDuplicateToolInputMatch(
        [read, { function: 'files.patch', status, observation: 'May have changed state.' }],
        read.function, '', input, isReadOnly
      )).toBeNull()
    }

    expect(findDuplicateToolInputMatch(
      [read, { function: 'files.patch', status: 'success', observation: 'Changed.' }, read],
      read.function, '', input, isReadOnly
    )).toMatchObject({ stepNumber: 3 })
  })

  it('refreshes reads that overlapped a mutation regardless of emitted order', () => {
    const input = JSON.stringify({ path: 'source.ts' })

    expect(findDuplicateToolInputMatch([
      { function: 'files.patch', status: 'success', observation: 'Changed.', startedAt: 10, completedAt: 30 },
      { function: 'files.read', status: 'success', observation: 'Old contents.', requestedToolInput: input, startedAt: 15, completedAt: 20 }
    ], 'files.read', '', input, (name) => name === 'files.read')).toBeNull()
  })

  it('restores execution and plan state after clarification', async () => {
    const executeFunction = vi.fn()
    const priorExecution = {
      function: callable.qualifiedName,
      status: 'success' as const,
      observation: 'Found before clarification.',
      requestedToolInput: JSON.stringify({ query: 'Leon' })
    }
    const initialTrackedSteps = [
      { label: 'Confirm recipient', status: 'in_progress' as const }
    ]
    let modelTurn = 0

    const result = await runAgentLoop({
      transcript: [{ role: 'user', content: 'The recipient is Louis.' }],
      catalog: createCatalog(),
      initialExecutionHistory: [priorExecution],
      initialTrackedSteps,
      callModel: async (messages) => {
        modelTurn += 1
        if (modelTurn === 1) {
          return {
            toolCalls: [
              toolCall('resumed-lookup', CALLABLE_TOOL_NAME, {
                query: 'Leon'
              })
            ]
          }
        }

        expect(messages.at(-1)).toMatchObject({
          role: 'tool',
          content: expect.stringContaining('Duplicate call blocked')
        })
        return { textContent: 'I continued from the saved state.' }
      },
      executeFunction,
      loadAgentSkill: async () => null
    })

    expect(executeFunction).not.toHaveBeenCalled()
    expect(result.executionHistory).toEqual([priorExecution])
    expect(result.trackedSteps).toEqual(initialTrackedSteps)
  })

  it('loads toolkit schemas and context progressively', async () => {
    coreMocks.getFlattenedTools.mockReturnValue([
      {
        toolkitId: 'video_streaming',
        toolkitName: 'Video Streaming',
        toolkitDescription: 'Inspect online video sources.',
        toolkitProgressiveGuidance: 'Use toolkit-level evidence guidance.',
        toolId: 'ytdlp',
        toolName: 'yt-dlp',
        toolDescription: 'Download video metadata and subtitles.',
        toolProgressiveGuidance: 'Prefer exact subtitle timestamps.'
      }
    ])
    coreMocks.getToolFunctions.mockReturnValue({
      downloadSubtitles: {
        description: 'Download subtitles from a video source.',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string' }
          },
          required: ['url'],
          additionalProperties: false
        }
      }
    })

    const catalog = buildAgentToolCatalog()
    expect(catalog.tools.map((tool) => tool.function.name)).toContain(
      AGENT_TOOLKIT_LOADER_NAME
    )
    const loader = catalog.tools.find(
      (tool) => tool.function.name === AGENT_TOOLKIT_LOADER_NAME
    )
    expect(loader?.function.description).not.toContain(
      'toolkit-level evidence guidance'
    )
    expect(loader?.function.description).not.toContain(
      'exact subtitle timestamps'
    )
    expect(loader?.function.description).toContain('downloadSubtitles')
    expect(buildAgentProgressiveGuidanceSystemPrompt(catalog)).toBe('')
    let modelTurn = 0

    const result = await runAgentLoop({
      transcript: [{ role: 'user', content: 'Understand this video.' }],
      catalog,
      callModel: async (messages, tools) => {
        modelTurn += 1
        if (modelTurn === 1) {
          return {
            toolCalls: [
              toolCall('load-video', AGENT_TOOLKIT_LOADER_NAME, {
                toolkit_id: 'video_streaming'
              })
            ]
          }
        }

        expect(tools.map((tool) => tool.function.name)).toContain(
          'video_streaming__ytdlp__downloadSubtitles'
        )
        expect(messages.at(-1)).toMatchObject({
          role: 'tool',
          content: expect.stringContaining('Direct-source guidance')
        })
        expect(messages.at(-1)?.content).not.toContain('Download video metadata and subtitles.')
        return { textContent: 'The video toolkit is ready.' }
      },
      executeFunction: async () => {
        throw new Error('should not execute')
      },
      loadToolkitContext: () => 'Direct-source guidance: inspect subtitles first.',
      loadAgentSkill: async () => null
    })

    expect(result.intent).toBe('answer')
    expect(catalog.loadedToolkitIds).toEqual(new Set(['video_streaming']))
    expect(buildAgentProgressiveGuidanceSystemPrompt(catalog)).toContain(
      'Use toolkit-level evidence guidance.'
    )
    expect(buildAgentProgressiveGuidanceSystemPrompt(catalog)).toContain(
      'Prefer exact subtitle timestamps.'
    )
  })

  it.each(['read', 'write', 'background', 'hidden', 'trimmed', 'oversized'])(
    'only accepts a visible standalone read from desktop focus with full history (%s)', async (mode) => {
      const catalog = createCatalog()
      catalog.functionsByToolName.set(CALLABLE_TOOL_NAME, {
        ...callable, functionConfig: {
          ...callable.functionConfig, read_only: mode !== 'write', background: mode === 'background'
        }
      })
      if (mode === 'hidden') catalog.tools = []
      catalog.tools.push({ type: 'function', function: {
        name: AGENT_TOOLKIT_LOADER_NAME, description: 'Available tools '.repeat(mode === 'oversized' ? 1 : 100),
        parameters: { type: 'object' }
      } })
      const view = toolCall('view', 'computer_use__cua__observe', {})
      const lookup = toolCall('lookup', CALLABLE_TOOL_NAME, { query: '42' })
      const history: AgentToolTranscriptMessage[] = [
        { role: 'user', content: 'Look up the item on screen.' },
        { role: 'assistant', content: '', toolCalls: [view] },
        { role: 'tool', toolName: view.function.name, toolCallId: view.id,
          content: JSON.stringify({ status: 'success', data: { output: { result: {
            tree_markdown: 'Item 42', element_count: 1
          } } } }) }
      ]
      if (mode === 'trimmed') history.unshift({ role: 'assistant', content: 'Earlier evidence', toolCalls: [lookup] })
      const closed = vi.fn()
      const calls: string[] = []
      const direct = mode === 'read'
      const response = await new DesktopInteractionLoop().next(history, catalog.tools, { isRecoveryAttempt: false },
        async (context, request, available) => {
          if (request.interactionFocus) {
            calls.push('focus')
            expect(available.some((tool) => tool.function.name === CALLABLE_TOOL_NAME)).toBe(direct)
            return { toolCalls: [lookup] }
          }
          expect(context).toBe(history)
          expect(available).toBe(catalog.tools)
          calls.push('reconsider')
          return { textContent: 'Reconsidered.' }
        }, closed, catalog.functionsByToolName)
      expect(calls).toEqual(direct ? ['focus'] : ['focus', 'reconsider'])
      expect(closed).toHaveBeenCalledTimes(direct ? 0 : 1)
      expect(response?.toolCalls).toEqual(direct ? [lookup] : undefined)
      expect(response?.isInteractionAnswer).toBeFalsy()
    }
  )

  it('checkpoints each desktop result and inspects a missing frame before returning to a file lookup', async () => {
    const loop = new DesktopInteractionLoop()
    const catalog = createCatalog()
    catalog.functionsByToolName.set(CALLABLE_TOOL_NAME, {
      ...callable, functionConfig: { ...callable.functionConfig, read_only: true }
    })
    const observe = 'computer_use__cua__observe'
    const act = 'computer_use__cua__act'
    for (const name of [observe, act]) {
      const functionName = name.split('__')[2]!
      catalog.functionsByToolName.set(name, {
        ...callable, toolkitId: 'computer_use', toolId: 'cua', functionName,
        qualifiedName: 'computer_use.cua.' + functionName
      })
      catalog.tools.push({ type: 'function', function: { name, ...callable.functionConfig } })
    }

    const checkpoints: string[][] = []
    const phases: string[] = []
    const inspections: string[] = []
    const actions = [observe, act, observe, CALLABLE_TOOL_NAME]
    const result = await runAgentLoop({
      transcript: [{ role: 'user', content: 'Advance once, then look up the displayed reference.' }],
      catalog, loadAgentSkill: async () => null,
      onCheckpoint: ({ transcript, executionHistory }) => {
        const receipts = transcript.flatMap((message) => message.role === 'tool' ? [message.toolCallId] : [])
        expect(receipts).toHaveLength(executionHistory.length)
        checkpoints.push(receipts)
      },
      executeFunction: async (fn) => {
        const output = fn.functionName === 'observe'
          ? { result: { pid: 42, window_id: 7, snapshot_id: String(checkpoints.length),
            tree_markdown: checkpoints.length ? 'Record 37' : 'Next', element_count: 1 } }
          : { effect: 'delivered' }
        return { execution: {
          function: fn.qualifiedName, status: 'success',
          observation: JSON.stringify({ status: 'success', data: { output: { result: { success: true, ...output } } } })
        } }
      },
      callModel: (messages, tools, options) => loop.next(messages, tools, options,
        async (view, request, available) => {
          const index = phases.length
          phases.push(request.interactionFocus ?? 'general')
          if (index === 2) {
            inspections.push(...available.map((tool) => tool.function.name))
          }
          const name = actions[index]
          if (!name) {
            expect(view).toBe(messages)
            expect(view.filter((message) => message.role === 'tool')).toHaveLength(actions.length)
            return { textContent: 'Record 37 is ready.' }
          }
          return { toolCalls: [toolCall(String(index), name, {
            query: String(index), [AGENT_TOOL_CALL_TITLE_ARGUMENT_NAME]: 'Inspect record'
          })] }
        }, vi.fn(), catalog.functionsByToolName)
    })
    expect(phases).toEqual(['general', 'desktop', 'desktop', 'desktop', 'general'])
    expect(inspections).toEqual([CALLABLE_TOOL_NAME, observe])
    expect(checkpoints).toEqual([['0'], ['0', '1'], ['0', '1', '2'], ['0', '1', '2', '3']])
    expect(result.transcript.some((message) => message.content.includes('<desktop_context>'))).toBe(false)
  })

  it.each(['steered', 'failed', 'stalled', 'mismatched', 'recovery'])(
    'does not carry an inspection into a %s exchange', async (reason) => {
      const loop = new DesktopInteractionLoop()
      const catalog = createCatalog()
      const observe = 'computer_use__cua__observe'
      const act = 'computer_use__cua__act'
      catalog.functionsByToolName.set(observe, {
        ...callable, toolkitId: 'computer_use', toolId: 'cua', functionName: 'observe',
        qualifiedName: 'computer_use.cua.observe'
      })
      catalog.tools.push({ type: 'function', function: { name: observe, ...callable.functionConfig } })
      const view = toolCall('view', observe, {})
      const input = toolCall('step', act, {})
      const history: AgentToolTranscriptMessage[] = [
        { role: 'user', content: 'Advance one page.' },
        { role: 'assistant', content: '', toolCalls: [view] },
        { role: 'tool', toolName: observe, toolCallId: view.id,
          content: JSON.stringify({ status: 'success', data: { output: { result: {
            tree_markdown: 'Next', element_count: 1
          } } } }) }
      ]
      const options = { isRecoveryAttempt: false }
      await loop.next(history, catalog.tools, options, async (_, request) => {
        expect(request.interactionFocus).toBe('desktop')
        return { toolCalls: [input] }
      }, vi.fn(), catalog.functionsByToolName)
      history.push(
        { role: 'assistant', content: '', toolCalls: [input] },
        { role: 'tool', toolName: act, toolCallId: reason === 'mismatched' ? 'different' : input.id,
          content: JSON.stringify({
            status: reason === 'failed' ? 'error' : 'success',
            computer_use_convergence: reason === 'stalled',
            data: { output: { result: { success: true, effect: 'delivered' } } }
          }) }
      )
      if (reason === 'steered') {
        history.push({ role: 'user', content: 'Stop.' })
      }
      await loop.next(history, catalog.tools, { isRecoveryAttempt: reason === 'recovery' },
        async (_, request, tools) => {
          expect(request.interactionFocus).toBeUndefined()
          expect(tools).toBe(catalog.tools)
          return { textContent: 'Stopped.' }
        }, vi.fn(), catalog.functionsByToolName)
    }
  )

  it('loads a faster alternative once and restores the full conversation before running it', async () => {
    coreMocks.getFlattenedTools.mockReturnValue([{
      toolkitId: 'test', toolkitName: 'Test', toolkitDescription: 'Source inspection.',
      toolId: 'lookup', toolName: 'Lookup', toolDescription: 'Look up an item.'
    }])
    coreMocks.getToolFunctions.mockReturnValue({ run: callable.functionConfig })
    const read = toolCall('view', 'computer_use__cua__observe', {})
    const observation = JSON.stringify({ status: 'success', data: { output: { result: {
      tree_markdown: 'Item 42', element_count: 1
    } } } })
    const calls: string[] = []
    const closeProposal = vi.fn()
    const executeFunction = vi.fn(async () => ({ execution: {
      function: callable.qualifiedName, status: 'success', observation: 'Ready'
    } }))
    const result = await runAgentLoop({
      transcript: [
        { role: 'user', content: 'Check the status of the item on screen.' },
        { role: 'assistant', content: '', toolCalls: [read] },
        { role: 'tool', toolName: read.function.name, toolCallId: read.id, content: observation }
      ],
      catalog: buildAgentToolCatalog(), executeFunction, loadAgentSkill: async () => null,
      callModel: (messages, tools, options) => new DesktopInteractionLoop().next(messages, tools, options,
        async (context, request) => {
          if (!calls.length) {
            expect(request.interactionFocus).toBe('desktop')
            calls.push('discover')
            return { toolCalls: [toolCall('load', AGENT_TOOLKIT_LOADER_NAME, {
              toolkit_id: 'test', functions: ['lookup.run']
            })] }
          }
          expect(request.interactionFocus).toBeFalsy()
          expect(context).toBe(messages)
          expect(tools.some((tool) => tool.function.name === CALLABLE_TOOL_NAME)).toBe(true)
          if (calls.length === 1) {
            calls.push('lookup')
            return { toolCalls: [toolCall('lookup', CALLABLE_TOOL_NAME, {
              query: '42', [AGENT_TOOL_CALL_TITLE_ARGUMENT_NAME]: 'Check item 42'
            })] }
          }
          calls.push('answer')
          return { textContent: 'Ready' }
        }, closeProposal)
    })
    expect(result.answer).toBe('Ready')
    expect(calls).toEqual(['discover', 'lookup', 'answer'])
    expect(closeProposal).not.toHaveBeenCalled()
    expect(executeFunction).toHaveBeenCalledOnce()
  })

  it('loads small tool contracts with their guidance in one discovery round trip', async () => {
    coreMocks.getFlattenedTools.mockReturnValue([{
      toolkitId: 'test', toolkitName: 'Test', toolkitDescription: 'Source inspection.',
      toolId: 'source', toolName: 'Source', toolDescription: 'Inspect a source.',
      toolProgressiveGuidance: 'Use the supplied source identity.'
    }])
    coreMocks.getToolFunctions.mockReturnValue({
      inspect: {
        description: 'Inspect a source.', progressive_guidance: 'Return verified evidence.',
        parameters: { type: 'object', properties: {}, additionalProperties: false }
      }
    })
    const catalog = buildAgentToolCatalog()
    let turn = 0

    await runAgentLoop({
      transcript: [{ role: 'user', content: 'Inspect the source.' }], catalog,
      callModel: async (_messages, tools) => {
        turn += 1

        if (turn === 1) {
          return { toolCalls: [toolCall('load', AGENT_TOOLKIT_LOADER_NAME, {
            toolkit_id: 'test'
          })] }
        }

        expect(tools).toContainEqual(expect.objectContaining({
          function: expect.objectContaining({
            name: 'test__source__inspect',
            description: expect.stringContaining('Return verified evidence.')
          })
        }))
        expect(buildAgentProgressiveGuidanceSystemPrompt(catalog)).toContain(
          'Use the supplied source identity.'
        )

        return { textContent: 'Capability loaded.' }
      },
      executeFunction: vi.fn(),
      loadAgentSkill: async () => null
    })

    expect(turn).toBe(2)
  })

  it('shares the discovery budget across tools without function guidance and restores selected functions', async () => {
    coreMocks.getFlattenedTools.mockReturnValue([
      {
        toolkitId: 'files', toolkitName: 'Files', toolId: 'local', toolName: 'Local',
        toolDescription: 'Inspect local files.'
      },
      {
        toolkitId: 'files', toolkitName: 'Files', toolId: 'sharing', toolName: 'Sharing',
        toolDescription: 'Share selected files.',
        toolProgressiveGuidance: 'Keep the host online.'
      }
    ])
    const folders = Array.from({ length: 120 }, (_, index) => `folder-${index}`)
    const config = {
      description: 'Inspect files.',
      parameters: {
        type: 'object',
        properties: { folder: { type: 'string', enum: folders } }
      }
    }
    coreMocks.getToolFunctions.mockImplementation((_id: string, tool: string) =>
      tool === 'local' ? { read: config } : { list: config, stop: config }
    )
    const catalog = buildAgentToolCatalog()
    let turn = 0

    await runAgentLoop({
      transcript: [{ role: 'user', content: 'Check my active shares.' }],
      catalog,
      callModel: async (messages, tools) => {
        turn += 1
        if (turn === 1) {
          return { toolCalls: [toolCall('discover', AGENT_TOOLKIT_LOADER_NAME, { toolkit_id: 'files' })] }
        }

        const names = tools.map((tool) => tool.function.name)
        expect(names).toContain('files__local__read')
        expect(names).not.toContain('files__sharing__stop')
        if (turn === 2) {
          expect(names).not.toContain('files__sharing__list')
          expect(messages.at(-1)?.content).not.toContain('Inspect local files.')
          expect(messages.at(-1)?.content).toContain('Share selected files.')
          expect(messages.at(-1)?.content).toContain('sharing.list')
          expect(buildAgentProgressiveGuidanceSystemPrompt(catalog)).not.toContain('Keep the host online.')

          return { toolCalls: [toolCall('select', AGENT_TOOLKIT_LOADER_NAME, {
            toolkit_id: 'files', functions: ['sharing.list']
          })] }
        }

        expect(names).toContain('files__sharing__list')
        expect(buildAgentProgressiveGuidanceSystemPrompt(catalog)).toContain('Keep the host online.')

        return { textContent: 'Ready.' }
      },
      executeFunction: vi.fn(),
      loadAgentSkill: async () => null
    })

    expect(turn).toBe(3)
    const selected = [...catalog.functionsByToolName.values()].map((fn) => fn.qualifiedName)
    const resumed = buildAgentToolCatalog(null, catalog.loadedToolkitIds, true, selected, catalog.loadedToolNames)
    expect([...resumed.functionsByToolName.keys()]).toEqual(['files__local__read', 'files__sharing__list'])
  })

  it('selectively loads large function contracts and preserves the selection on resume', async () => {
    coreMocks.getFlattenedTools.mockReturnValue(['first', 'other'].map((toolId) => ({
      toolkitId: 'test', toolkitName: 'Test', toolkitDescription: 'Test discovery.',
      toolkitProgressiveGuidance: 'Shared toolkit instructions.', toolId,
      toolName: toolId, toolDescription: 'Tool routing summary.',
      toolProgressiveGuidance: `Shared ${toolId} instructions.`
    })))
    coreMocks.getToolFunctions.mockReturnValue(Object.fromEntries(['read', 'write', 'inspect'].map((name) => [name, {
      description: `Summary for ${name}.`,
      progressive_guidance: `Detailed ${name} instructions. `.repeat(200),
      parameters: { type: 'object', properties: {}, additionalProperties: false }
    }])))
    const catalog = buildAgentToolCatalog()
    const initialLoader = structuredClone(catalog.tools.find((tool) => tool.function.name === AGENT_TOOLKIT_LOADER_NAME))
    expect(initialLoader?.function.description).toContain('first.read')
    expect(JSON.stringify(initialLoader)).not.toContain('Tool routing summary.')
    expect(JSON.stringify(catalog.tools)).not.toContain('Detailed')
    expect(JSON.stringify(catalog.tools)).not.toContain('Summary for read')
    let turn = 0
    const onDiscovery = vi.fn()
    const loadToolkitContext = vi.fn(() => 'Toolkit context files.')
    await runAgentLoop({
      transcript: [{ role: 'user', content: 'Read something.' }], catalog,
      isLocalFileTurn: () => hasOnlyCompactTools(catalog),
      callModel: async (messages, tools) => {
        turn += 1
        if (turn === 1) return { toolCalls: [toolCall('discover', AGENT_TOOLKIT_LOADER_NAME, {
          toolkit_id: 'test', tool_id: 'first'
        })] }
        if (turn === 2) {
          expect(catalog.functionsByToolName.size).toBe(0)
          expect(catalog.planTracking).toBe(true)
          expect(hasOnlyCompactTools(catalog)).toBe(true)
          const loader = tools.find((tool) => tool.function.name === AGENT_TOOLKIT_LOADER_NAME)
          expect(loader).toEqual(initialLoader)
          expect(messages.at(-1)?.content).toContain('first: Tool routing summary.')
          expect(messages.at(-1)?.content).toContain('first.read: Summary for read.')
          expect(messages.at(-1)?.content).toContain('first.inspect: Summary for inspect.')
          expect(JSON.stringify(tools)).not.toContain('Summary for read.')
          expect(JSON.stringify(tools)).not.toContain('Detailed')
          expect(buildAgentProgressiveGuidanceSystemPrompt(catalog)).toContain('Shared toolkit instructions.')
          expect(buildAgentProgressiveGuidanceSystemPrompt(catalog)).not.toContain('Shared first instructions.')
          expect(buildAgentProgressiveGuidanceSystemPrompt(catalog)).not.toContain('Shared other instructions.')
          const discoveryResume = buildAgentToolCatalog(null, catalog.loadedToolkitIds, true, [], catalog.loadedToolNames)
          expect(discoveryResume.functionsByToolName.size).toBe(0)
          expect(buildAgentProgressiveGuidanceSystemPrompt(discoveryResume)).toBe(buildAgentProgressiveGuidanceSystemPrompt(catalog))
          return { toolCalls: [toolCall('invalid', AGENT_TOOLKIT_LOADER_NAME, {
            toolkit_id: 'test', functions: ['first.read', 'missing.write']
          })] }
        }
        if (turn === 3) {
          expect(messages.at(-1)?.content).toContain('rejected')
          expect(messages.at(-1)?.content).toContain('first.read: Summary for read.')
          expect(messages.at(-1)?.content).toContain('first.inspect: Summary for inspect.')
          expect(messages.at(-1)?.content).not.toContain('Detailed')
          expect(catalog.functionsByToolName.size).toBe(0)
          return { toolCalls: [toolCall('select', AGENT_TOOLKIT_LOADER_NAME, {
            toolkit_id: 'test', functions: ['first.read', 'first.inspect']
          })] }
        }
        expect(catalog.functionsByToolName.size).toBe(2)
        expect(hasOnlyCompactTools(catalog)).toBe(false)
        expect(tools.find((tool) => tool.function.name === AGENT_TOOLKIT_LOADER_NAME)).toEqual(initialLoader)
        expect(JSON.stringify(tools)).toContain('Detailed read instructions.')
        expect(JSON.stringify(tools)).toContain('Detailed inspect instructions.')
        expect(JSON.stringify(tools)).not.toContain('Detailed write instructions.')
        expect(buildAgentProgressiveGuidanceSystemPrompt(catalog)).toContain('Shared first instructions.')
        expect(buildAgentProgressiveGuidanceSystemPrompt(catalog)).not.toContain('Detailed read instructions.')
        expect(buildAgentProgressiveGuidanceSystemPrompt(catalog)).not.toContain('Shared other instructions.')
        if (turn === 4) {
          expect(messages.at(-1)?.content).toContain(
            'Selected functions: first.read, first.inspect.'
          )
          expect(messages.at(-1)?.content).not.toContain('Summary for write.')

          return { toolCalls: [toolCall('reuse', AGENT_TOOLKIT_LOADER_NAME, {
            toolkit_id: 'test', functions: ['first.read']
          })] }
        }
        expect(tools.filter((tool) => tool.function.name === 'test__first__read')).toHaveLength(1)
        expect(messages.at(-1)?.content).toContain('Already loaded: first.read')
        return { textContent: 'Ready.' }
      },
      executeFunction: async () => { throw new Error('Discovery must not execute functions') },
      loadToolkitContext,
      onDiscovery,
      loadAgentSkill: async () => null
    })
    expect(turn).toBe(5)
    expect(onDiscovery.mock.calls.map(([message]) => message)).toEqual([
      expect.objectContaining({ content: 'Checked Test toolkit' }),
      expect.objectContaining({ content: 'Could not load toolkit' }),
      expect.objectContaining({
        content: 'Loaded Test toolkit',
        loadedFunctions: ['first.read', 'first.inspect']
      }),
      expect.objectContaining({ content: 'Checked Test toolkit' })
    ])
    expect(onDiscovery.mock.calls.filter(([message]) => message.loadedFunctions)).toHaveLength(1)
    expect(loadToolkitContext).toHaveBeenCalledTimes(1)
    const selected = [...catalog.functionsByToolName.values()].map((fn) => fn.qualifiedName)
    catalog.tools.reverse()
    const resumed = buildAgentToolCatalog(null, catalog.loadedToolkitIds, true, selected, catalog.loadedToolNames, {
      toolOrder: catalog.tools.map((tool) => tool.function.name), planTracking: false
    })
    expect(resumed.tools).toEqual(catalog.tools)
    expect([...resumed.functionsByToolName.keys()]).toEqual([...catalog.functionsByToolName.keys()])
    expect(buildAgentProgressiveGuidanceSystemPrompt(resumed)).toBe(buildAgentProgressiveGuidanceSystemPrompt(catalog))
    expect(JSON.stringify(resumed.tools)).not.toContain('Detailed write instructions.')
    const eager = buildAgentToolCatalog(null, [], false)
    expect(eager.functionsByToolName.size).toBe(6)
    expect(JSON.stringify(eager.tools)).toContain('Detailed write instructions.')
    expect(eager.tools.some((tool) => tool.function.name === AGENT_TOOLKIT_LOADER_NAME)).toBe(false)
  })

  it('preloads a toolkit when its registry label is an unambiguous match', () => {
    coreMocks.getFlattenedTools.mockReturnValue([
      {
        toolkitId: 'weather',
        toolkitName: 'Weather',
        toolkitDescription: 'Tools for weather lookup and forecasts.',
        toolId: 'openmeteo',
        toolName: 'Open-Meteo',
        toolDescription: 'Fetch current weather conditions.'
      },
      {
        toolkitId: 'search_web',
        toolkitName: 'Search & Web',
        toolkitDescription: 'Tools to search the web.',
        toolId: 'hosted',
        toolName: 'Hosted Search',
        toolDescription: 'Search current online sources.'
      }
    ])

    expect(
      findHighConfidenceAgentToolSelection(
        'What is the weather like in Shenzhen?'
      )
    ).toEqual({ toolkitId: 'weather' })

    expect(findHighConfidenceAgentToolSelection('Use Open-Meteo for Shenzhen.'))
      .toEqual({ toolkitId: 'weather', toolIds: ['openmeteo'] })
  })

  it('distinguishes an app named in a computer-use request from a second toolkit', () => {
    coreMocks.getFlattenedTools.mockReturnValue([
      {
        toolkitId: 'computer_use', toolkitName: 'Computer Use',
        toolkitDescription: 'Work with native applications.',
        toolId: 'cua', toolName: 'Cua Driver', toolDescription: 'Operate windows.'
      },
      {
        toolkitId: 'music_audio', toolkitName: 'Music & Audio',
        toolkitDescription: 'Work with music services.',
        toolId: 'spotify', toolName: 'Spotify', toolDescription: 'Playback controls.'
      }
    ])

    expect(findHighConfidenceAgentToolSelection('Use computer_use.cua.observe on the current window.'))
      .toEqual({ toolkitId: 'computer_use', toolIds: ['cua'] })
    expect(findHighConfidenceAgentToolSelection(
      'Use computer_use.cua.observe and then computer_use.cua.get_window_state.'
    )).toBeNull()
    expect(findHighConfidenceAgentToolSelection('Using Spotify computer use, continue playing.'))
      .toEqual({ toolkitId: 'computer_use' })
    expect(findHighConfidenceAgentToolSelection('Use Music & Audio and Computer Use.')).toBeNull()
  })

  it('keeps model-led discovery when registry metadata is ambiguous', () => {
    coreMocks.getFlattenedTools.mockReturnValue([
      {
        toolkitId: 'file_system',
        toolkitName: 'File System',
        toolkitDescription: 'Inspect files on the local system.',
        toolId: 'reader',
        toolName: 'Reader',
        toolDescription: 'Read a file.'
      },
      {
        toolkitId: 'document',
        toolkitName: 'Document',
        toolkitDescription: 'Read and create local documents.',
        toolId: 'document',
        toolName: 'Document',
        toolDescription: 'Read or write local files.'
      }
    ])

    expect(findHighConfidenceAgentToolSelection('Open a local file.')).toBeNull()
    expect(findHighConfidenceAgentToolSelection('Tell me a joke.')).toBeNull()
  })

  it('keeps model-led discovery for translated descriptive wording', () => {
    coreMocks.getFlattenedTools.mockReturnValue([
      {
        toolkitId: 'weather',
        toolkitName: 'Weather',
        toolkitDescription: 'Tools for weather lookup and forecasts.',
        toolId: 'openmeteo',
        toolName: 'Open-Meteo',
        toolDescription: 'Fetch current weather conditions.'
      }
    ])

    expect(findHighConfidenceAgentToolSelection('深圳今天天气如何？')).toBeNull()
  })

  it.each([false, true])('keeps downloads available when a browser device supports step downloads (%s)', (supported) => {
    coreMocks.getFlattenedTools.mockReturnValue([
      { toolkitId: 'browser_use', toolkitName: 'Browser Use', toolId: 'browser-use', toolName: 'Browser' }
    ])
    const actions = supported ? ['click', 'download'] : ['click']
    const properties = {
      tab_id: { type: 'string' }, action: { type: 'string' }, target: { type: 'object' },
      steps: { type: 'array', items: { type: 'object', properties: { action: { type: 'string', enum: actions } } } },
      timeout: { type: 'number' }
    }
    const parameters = { type: 'object', properties, required: ['tab_id'] }
    coreMocks.getToolFunctions.mockReturnValue({ act: { description: 'Use the browser.', parameters } })
    const catalog = buildAgentToolkitPreload(buildAgentToolCatalog(), 'browser_use', ['browser_use.browser-use.act'])
    const name = 'browser_use__browser-use__act'
    const offered = catalog.tools.find((tool) => tool.function.name === name)?.function.parameters
    expect(offered?.['required']).toContain('tab_id')
    expect(offered?.['required']).toContain(AGENT_TOOL_CALL_TITLE_ARGUMENT_NAME)
    expect(offered?.['properties']).toHaveProperty('steps')
    expect(Reflect.has(offered?.['properties'] as object, 'target')).toBe(!supported)
    expect((offered?.['required'] as string[]).includes('steps')).toBe(supported)
    expect(catalog.functionsByToolName.get(name)?.functionConfig.parameters).toEqual(parameters)
  })

  it('recognizes workspace paths without matching siblings, URLs or escaping paths', () => {
    const mentionsWorkspacePath = (input: string, workspace: string): boolean =>
      workspacePaths(input, workspace).length > 0

    expect(workspacePaths('Save notes.md as drafts/notes.md.', '/work')).toEqual(['notes.md', 'drafts/notes.md'])
    expect(workspacePaths('Read "sales summary.PDF" and ./revenue.pdf', '/work')).toEqual([
      'sales summary.PDF', 'revenue.pdf'
    ])
    expect(mentionsWorkspacePath('Compare `/work/reports`', '/work')).toBe(true)
    expect(mentionsWorkspacePath('Inspect "release notes.TXT"', '/work')).toBe(true)
    expect(mentionsWorkspacePath('Open report.csv.', 'C:/work')).toBe(true)
    expect(mentionsWorkspacePath('Use ../report.csv', '/work')).toBe(false)
    expect(mentionsWorkspacePath('Read https://example.org/report.csv', '/work')).toBe(false)
    expect(mentionsWorkspacePath('Use agent@example.ts', '/work')).toBe(false)
    expect(mentionsWorkspacePath('Read C:\\work\\old\\..\\memo.txt', 'C:/work')).toBe(true)
    expect(mentionsWorkspacePath('Visit https://example.org/work/data', '/work')).toBe(false)
    expect(mentionsWorkspacePath('Use "/my work/reports"', '/my work')).toBe(true)
    expect(mentionsWorkspacePath('Use "/work/my files/../../other"', '/work')).toBe(false)
    expect(mentionsWorkspacePath('Use /workshop/data', '/work')).toBe(false)
    expect(mentionsWorkspacePath('Use /work/../elsewhere', '/work')).toBe(false)
    expect(mentionsWorkspacePath('Use D:\\work\\memo.txt', 'C:\\work')).toBe(false)
    expect(mentionsWorkspacePath('Use /home/owner', '/')).toBe(false)
  })

  it('offers direct edits and deferred discovery without changing the general catalog', () => {
    coreMocks.getFlattenedTools.mockReturnValue([
      { toolkitId: 'file_system', toolkitName: 'Files', toolId: 'file', toolName: 'File' },
      { toolkitId: 'weather', toolkitName: 'Weather', toolId: 'forecast', toolName: 'Forecast' }
    ])
    const config = { description: 'File operation.', parameters: { type: 'object', properties: {} } }
    coreMocks.getToolFunctions.mockReturnValue({ read: config, patch: config, copyText: config, readPdf: config })
    coreMocks.getToolSatelliteDevice.mockReturnValue(undefined)
    const catalog = buildAgentToolCatalog()
    const loader = localFileLoader(catalog)
    const general = catalog.tools.find((tool) => tool.function.name === AGENT_TOOLKIT_LOADER_NAME)

    expect(loader?.function.parameters).toEqual({ ...general?.function.parameters, required: [] })
    expect(loader?.function.description).toContain('file.copyText')
    expect(loader?.function.description).toContain('weather: forecast')
    expect(loader?.function.description?.split(/[,\s]+/u)).not.toContain('file.read')
    expect(loader?.function.description).not.toContain('forecast.read')
    expect(general?.function.description).toContain('forecast.read')
    expect(general?.function.parameters['required']).toEqual(['toolkit_id'])

    const local = preloadLocalFileTools(catalog, (value) => value.length)
    expect([...local.functionsByToolName.keys()]).toEqual([
      'file_system__file__read', 'file_system__file__patch'
    ])
    expect(catalog.functionsByToolName.size).toBe(0)
    const pair = preloadLocalFileTools(catalog, (value) => value.length, false, [], ['a.txt', 'sub/b.txt'])
    expect(pair.functionsByToolName.has('file_system__file__copyText')).toBe(true)
    expect(pair.functionsByToolName.has('file_system__file__readPdf')).toBe(false)
    const pdf = preloadLocalFileTools(catalog, (value) => value.length, false, [], ['notes.PDF'])
    expect(pdf.functionsByToolName.has('file_system__file__readPdf')).toBe(true)
    expect(pdf.functionsByToolName.has('file_system__file__copyText')).toBe(false)

    local.loadedToolNames.add('system_utilities.tool_executions')
    expect(hasOnlyCompactTools(local)).toBe(true)
    local.loadedToolNames.add('system_utilities.network')
    expect(hasOnlyCompactTools(local)).toBe(false)

    const weather = catalog.availableToolkitsById.get('weather')!
    const forecast = weather.tools[0]!

    for (let i = 0; i < 200; i += 1) {
      weather.tools.push({ ...forecast, id: `regional_forecast_${i}` })
    }

    const large = localFileLoader(catalog)

    expect(large?.function.description).not.toContain('weather: forecast')
    expect(large?.function.description).toContain('file.copyText')
    expect(large?.function.description).toContain('{}')

    coreMocks.getToolSatelliteDevice.mockReturnValue('paired')
    expect(localFileLoader(catalog)).toBeUndefined()
  })

  it('budgets local reads by the guidance and parameters included in the opening', () => {
    coreMocks.getFlattenedTools.mockReturnValue([
      { toolkitId: 'file_system', toolkitName: 'Files', toolId: 'file', toolName: 'File' }
    ])
    const guidance = 'Inspect the file before editing. '.repeat(500)
    const read = {
      description: 'Read a file.',
      progressive_guidance: guidance,
      parameters: { type: 'object', properties: {} }
    }
    coreMocks.getToolFunctions.mockReturnValue({ read })
    const catalog = buildAgentToolCatalog()
    const estimate = (value: string): number => value.length
    const name = 'file_system__file__read'

    expect(preloadLocalFileTools(catalog, estimate).functionsByToolName.has(name)).toBe(true)
    expect(preloadLocalFileTools(catalog, estimate, true).functionsByToolName.has(name)).toBe(false)

    coreMocks.getToolFunctions.mockReturnValue({
      read: { ...read, parameters: { ...read.parameters, description: guidance } }
    })
    expect(preloadLocalFileTools(catalog, estimate).functionsByToolName.has(name)).toBe(false)
  })

  it('keeps local memory updates compact and restores general guidance for wider profile access', () => {
    coreMocks.getFlattenedTools.mockReturnValue([
      { toolkitId: 'structured_knowledge', toolkitName: 'Knowledge', toolId: 'memory', toolName: 'Memory' },
      { toolkitId: 'structured_knowledge', toolkitName: 'Knowledge', toolId: 'context', toolName: 'Context' }
    ])
    const config = { description: 'Access facts.', parameters: { type: 'object', properties: {} } }
    coreMocks.getToolFunctions.mockImplementation((_id: string, tool: string) =>
      tool === 'memory'
        ? { read: config, write: config, forget: config }
        : { updateOwnerProfile: config, readContextFile: config }
    )
    coreMocks.getToolSatelliteDevice.mockReturnValue(null)
    const local = buildAgentToolkitPreload(buildAgentToolCatalog(), 'structured_knowledge', [
      'structured_knowledge.memory.write',
      'structured_knowledge.memory.forget',
      'structured_knowledge.context.updateOwnerProfile'
    ])
    expect(local.functionsByToolName.size).toBe(3)
    expect(hasOnlyCompactTools(local)).toBe(true)
    const broader = buildAgentToolkitPreload(local, 'structured_knowledge', [
      'structured_knowledge.context.readContextFile'
    ])
    expect(hasOnlyCompactTools(broader)).toBe(false)
  })

  it('retains local guidance for finite commands but excludes remote shells and persistent sessions', () => {
    coreMocks.getFlattenedTools.mockReturnValue([
      { toolkitId: 'file_system', toolkitName: 'Files', toolId: 'file', toolName: 'File' },
      { toolkitId: 'structured_knowledge', toolkitName: 'Knowledge', toolId: 'sessions', toolName: 'Sessions' },
      { toolkitId: 'operating_system_control', toolkitName: 'OS', toolId: 'shell', toolName: 'Shell' }
    ])
    const config = { description: 'Execute.', parameters: { type: 'object', properties: {} } }
    coreMocks.getToolFunctions.mockImplementation((id: string) => {
      if (id === 'structured_knowledge') {
        return { findFiles: config, readSession: config }
      }

      return id === 'file_system' ? { read: config } : { executeCommand: config, startSession: config }
    })
    const catalog = buildAgentToolCatalog()
    coreMocks.getToolSatelliteDevice.mockReturnValue(null)
    const local = preloadLocalFileTools(catalog, (value) => value.length)

    expect([...local.functionsByToolName.keys()]).toEqual([
      'file_system__file__read', 'operating_system_control__shell__executeCommand'
    ])
    expect(hasOnlyCompactTools(local)).toBe(true)
    const workspace = preloadLocalFileTools(catalog, (value) => value.length, true)
    expect(workspace.functionsByToolName.has('structured_knowledge__sessions__findFiles')).toBe(true)
    expect(workspace.functionsByToolName.has('structured_knowledge__sessions__readSession')).toBe(false)
    expect(hasOnlyCompactTools(workspace)).toBe(true)

    const session = buildAgentToolkitPreload(local, 'operating_system_control', [
      'operating_system_control.shell.startSession'
    ])
    expect(hasOnlyCompactTools(session)).toBe(false)

    coreMocks.getToolSatelliteDevice.mockImplementation((id: string) => {
      return id === 'operating_system_control' ? 'paired' : null
    })
    expect(hasOnlyCompactTools(local)).toBe(false)
    const remote = preloadLocalFileTools(catalog, (value) => value.length)
    expect([...remote.functionsByToolName.keys()]).toEqual(['file_system__file__read'])
  })

  it('offers local app activation, reads and direct PDF export without loading either toolkit', async () => {
    coreMocks.getFlattenedTools.mockReturnValue([
      { toolkitId: 'computer_use', toolkitName: 'Computer Use', toolId: 'cua', toolName: 'Cua' },
      { toolkitId: 'browser_use', toolkitName: 'Browser Use', toolId: 'browser-use', toolName: 'Browser' }
    ])
    const config = { description: 'Use a tool.', parameters: { type: 'object', properties: {} } }
    coreMocks.getToolFunctions.mockImplementation((id: string) => id === 'computer_use'
      ? { observe: config, open_app: config, act: config }
      : { inspect: config, export_pdf: config, act: config, navigate: config, run: config })
    const catalog = buildAgentToolCatalog()
    coreMocks.getToolDeviceSelection.mockReturnValue(undefined)
    offerInteractionTools(catalog)
    coreMocks.getToolDeviceSelection.mockReturnValue('paired')
    offerInteractionTools(catalog)
    coreMocks.getToolDeviceSelection.mockReturnValue(CORE_DEVICE_SELECTION)
    offerInteractionTools(catalog, 'weather')
    expect(catalog.functionsByToolName.size).toBe(0)

    offerInteractionTools(catalog)
    const inspect = 'browser_use__browser-use__inspect'
    const exportPdf = 'browser_use__browser-use__export_pdf'
    expect([...catalog.functionsByToolName.keys()]).toEqual(['computer_use__cua__observe', 'computer_use__cua__open_app', inspect, exportPdf])
    expect(catalog.loadedToolkitIds.size).toBe(0)
    expect(catalog.loadedToolNames.size).toBe(0)
    expect(catalog.loadedProgressiveGuidance.size).toBe(0)
    const loadToolkitContext = vi.fn(() => 'Browser context')
    let turn = 0
    await runAgentLoop({
      transcript: [{ role: 'user', content: 'Read the current page.' }],
      catalog,
      callModel: async () => ++turn === 1
        ? { toolCalls: [toolCall('read', inspect, { [AGENT_TOOL_CALL_TITLE_ARGUMENT_NAME]: 'Read page' })] }
        : { textContent: 'Page read.' },
      executeFunction: async (selected) => ({
        execution: { function: selected.qualifiedName, status: 'success', observation: 'Page read.' }
      }),
      loadToolkitContext,
      loadAgentSkill: async () => null
    })
    expect(loadToolkitContext).toHaveBeenCalledOnce()
    expect([...catalog.loadedToolkitIds]).toEqual(['browser_use'])
    expect([...catalog.functionsByToolName.keys()].sort()).toEqual([
      'browser_use__browser-use__act', exportPdf, inspect, 'browser_use__browser-use__navigate', 'computer_use__cua__observe', 'computer_use__cua__open_app'
    ])
    expect(catalog.tools.some((tool) => tool.function.name === AGENT_TOOLKIT_LOADER_NAME)).toBe(true)
  })

  it.each(['direct', 'broad', 'explicit', 'partial'])('respects the scope of a %s native selection', async (scope) => {
    const name = scope === 'direct' || scope === 'partial' ? 'open_app' : 'observe'
    coreMocks.getFlattenedTools.mockReturnValue([{
      toolkitId: 'computer_use', toolkitName: 'Computer Use',
      toolkitDescription: 'Work with native applications.',
      toolId: 'cua', toolName: 'Cua Driver', toolDescription: 'Operate windows.'
    }])
    const config = {
      description: 'Use the current desktop.',
      parameters: { type: 'object', properties: {}, additionalProperties: false }
    }
    coreMocks.getToolFunctions.mockReturnValue({
      open_app: config, observe: config, act: config, press_buttons: config, prepare_save: config, record: config
    })
    const restricted = buildAgentToolCatalog()
    restricted.restricted = true
    coreMocks.getToolDeviceSelection.mockReturnValue(CORE_DEVICE_SELECTION)
    offerInteractionTools(restricted, 'computer_use')
    expect(restricted.functionsByToolName.size).toBe(0)

    const catalog = buildAgentToolCatalog()
    const launcher = 'computer_use__cua__open_app'
    const loader = catalog.tools.find((tool) => tool.function.name === AGENT_TOOLKIT_LOADER_NAME)
    expect(loader?.function.description).toContain('cua.open_app')
    expect(loader?.function.description).not.toContain('cua.prepare_save')
    expect(loader?.function.description).not.toContain('cua.record')
    expect(catalog.functionsByToolName.size).toBe(0)
    if (scope === 'direct' || scope === 'partial') {
      offerInteractionTools(catalog, 'computer_use')
      offerInteractionTools(catalog, 'computer_use')
      expect([...catalog.functionsByToolName.keys()]).toEqual(expect.arrayContaining([launcher, 'computer_use__cua__observe']))
      expect(catalog.functionsByToolName.size).toBe(2)
    }
    expect(catalog.loadedToolkitIds.size).toBe(0)
    const loadToolkitContext = vi.fn(() => 'Local desktop')
    let turns = scope === 'direct' ? 1 : 0
    await runAgentLoop({
      transcript: [{ role: 'user', content: 'Open an application' }],
      catalog,
      callModel: async () => ++turns === 1
        ? { toolCalls: [toolCall('choose', AGENT_TOOLKIT_LOADER_NAME, {
            toolkit_id: 'computer_use',
            ...(scope === 'explicit' ? { functions: [`cua.${name}`] } : {}),
            ...(scope === 'partial' ? { functions: ['cua.act'] } : {})
          })] }
        : turns === 2
        ? { toolCalls: [toolCall('launch', `computer_use__cua__${name}`, {
            [AGENT_TOOL_CALL_TITLE_ARGUMENT_NAME]: 'Open application'
          })] }
        : { textContent: 'Opened.' },
      executeFunction: async (selected) => ({
        execution: { function: selected.qualifiedName, status: 'success', observation: 'Opened.' }
      }),
      loadToolkitContext,
      loadAgentSkill: async () => null
    })
    expect(loadToolkitContext).toHaveBeenCalledOnce()
    expect(loadToolkitContext).toHaveBeenCalledWith('computer_use', scope === 'partial' ? undefined : 'cached')
    expect([...catalog.functionsByToolName.keys()].sort()).toEqual(scope === 'explicit' ? ['computer_use__cua__observe'] : [
      'computer_use__cua__act', 'computer_use__cua__observe', launcher,
      'computer_use__cua__prepare_save', 'computer_use__cua__press_buttons'
    ])
  })

  it('keeps the discovery contract and loaded tools stable when a toolkit is preloaded', () => {
    coreMocks.getFlattenedTools.mockReturnValue([
      {
        toolkitId: 'weather',
        toolkitName: 'Weather',
        toolkitDescription: 'Tools for weather lookup and forecasts.',
        toolId: 'openmeteo',
        toolName: 'Open-Meteo',
        toolDescription: 'Fetch current weather conditions.'
      },
      {
        toolkitId: 'search_web',
        toolkitName: 'Search & Web',
        toolkitDescription: 'Tools to search the web.',
        toolId: 'hosted',
        toolName: 'Hosted Search',
        toolDescription: 'Search current online sources.'
      }
    ])
    coreMocks.getToolFunctions.mockReturnValue({
      run: {
        description: 'Run the selected tool.',
        parameters: {
          type: 'object',
          properties: {},
          additionalProperties: false
        }
      }
    })

    const previousCatalog = buildAgentToolCatalog(null, ['search_web'])
    const previousTools = [...previousCatalog.tools]
    const catalog = buildAgentToolkitPreload(previousCatalog, 'weather')
    const loader = catalog.tools.find(
      (tool) => tool.function.name === AGENT_TOOLKIT_LOADER_NAME
    )

    expect(catalog.loadedToolkitIds).toEqual(new Set(['search_web', 'weather']))
    expect(catalog.tools.slice(0, previousTools.length)).toEqual(previousTools)
    expect(catalog.tools.at(-1)?.function.name).toBe('weather__openmeteo__run')
    expect([...catalog.functionsByToolName.keys()]).toEqual([
      'search_web__hosted__run', 'weather__openmeteo__run'
    ])
    expect(previousCatalog.loadedToolkitIds).toEqual(new Set(['search_web']))
    expect(previousCatalog.tools).toEqual(previousTools)
    expect(loader?.function.parameters).toMatchObject({
      properties: {
        toolkit_id: {
          enum: ['weather', 'search_web']
        }
      }
    })
    expect(loader?.function.description).toContain('weather: openmeteo.run')
    expect(loader?.function.description).toContain('search_web: hosted.run')
    expect(loader).toEqual(buildAgentToolCatalog().tools.find(
      (tool) => tool.function.name === AGENT_TOOLKIT_LOADER_NAME
    ))
  })

  it('preloads only when the toolkit payload fits the routing budget', () => {
    coreMocks.getFlattenedTools.mockReturnValue([
      {
        toolkitId: 'weather',
        toolkitName: 'Weather',
        toolkitDescription: 'Tools for weather lookup and forecasts.',
        toolId: 'openmeteo',
        toolName: 'Open-Meteo',
        toolDescription: 'Fetch current weather conditions.'
      },
      {
        toolkitId: 'search_web',
        toolkitName: 'Search & Web',
        toolkitDescription: 'Tools to search current online sources.',
        toolId: 'hosted',
        toolName: 'Hosted Search',
        toolDescription: 'Search current online sources.'
      }
    ])
    coreMocks.getToolFunctions.mockReturnValue({
      run: {
        description: 'Run the selected tool.',
        parameters: {
          type: 'object',
          properties: {},
          additionalProperties: false
        }
      }
    })

    const normalCatalog = buildAgentToolCatalog()
    const preloadedCatalog = buildAgentToolCatalog(null, ['weather'])
    const cost = evaluateAgentToolkitPreloadCost(
      normalCatalog,
      preloadedCatalog,
      'Toolkit Context: none',
      (value) => Math.ceil(value.length / 4)
    )

    expect(cost.shouldPreload).toBe(true)
    expect(cost.additionalPayloadTokens).toBeLessThanOrEqual(
      cost.normalRoutingPayloadTokens
    )
  })

  it('keeps oversized functions discoverable and rejects them for automatic preloading', () => {
    coreMocks.getFlattenedTools.mockReturnValue([
      {
        toolkitId: 'operating_system_control',
        toolkitName: 'Operating System Control',
        toolkitDescription: 'Control the local operating system.',
        toolId: 'shell',
        toolName: 'Shell',
        toolDescription: 'Execute local shell commands.'
      },
      {
        toolkitId: 'weather',
        toolkitName: 'Weather',
        toolkitDescription: 'Tools for weather lookup and forecasts.',
        toolId: 'openmeteo',
        toolName: 'Open-Meteo',
        toolDescription: 'Fetch current weather conditions.'
      }
    ])
    coreMocks.getToolFunctions.mockImplementation((toolkitId: string) => ({
      run: {
        description:
          toolkitId === 'operating_system_control'
            ? 'Execute with extensive options. '.repeat(1_000)
            : 'Run the selected tool.',
        parameters: {
          type: 'object',
          properties: {},
          additionalProperties: false
        }
      }
    }))

    const normalCatalog = buildAgentToolCatalog()
    const toolkitId = 'operating_system_control'
    const discovered = buildAgentToolkitPreload(normalCatalog, toolkitId)
    expect(discovered.functionsByToolName.size).toBe(0)

    const preloadedCatalog = buildAgentToolkitPreload(normalCatalog, toolkitId, [
      'operating_system_control.shell.run'
    ])
    const cost = evaluateAgentToolkitPreloadCost(
      normalCatalog,
      preloadedCatalog,
      'Toolkit Context: none',
      (value) => Math.ceil(value.length / 4)
    )

    expect(cost.shouldPreload).toBe(false)
    expect(cost.additionalPayloadTokens).toBeGreaterThan(
      cost.normalRoutingPayloadTokens
    )
  })

  it('executes a preloaded toolkit in two model turns', async () => {
    coreMocks.getFlattenedTools.mockReturnValue([
      {
        toolkitId: 'weather',
        toolkitName: 'Weather',
        toolkitDescription: 'Tools for weather lookup and forecasts.',
        toolId: 'openmeteo',
        toolName: 'Open-Meteo',
        toolDescription: 'Fetch current weather conditions.'
      }
    ])
    coreMocks.getToolFunctions.mockReturnValue({
      getWeather: {
        description: 'Get current weather conditions for a location.',
        parameters: {
          type: 'object',
          properties: {
            location: { type: 'string' }
          },
          required: ['location'],
          additionalProperties: false
        }
      }
    })

    const catalog = buildAgentToolCatalog(null, ['weather'])
    let modelTurn = 0
    const result = await runAgentLoop({
      transcript: [{ role: 'user', content: 'Weather in Shenzhen?' }],
      catalog,
      callModel: async (_messages, tools) => {
        modelTurn += 1
        if (modelTurn === 1) {
          expect(tools.map((tool) => tool.function.name)).toContain(
            'weather__openmeteo__getWeather'
          )
          expect(tools.map((tool) => tool.function.name)).toContain(
            AGENT_TOOLKIT_LOADER_NAME
          )
          return {
            toolCalls: [
              toolCall(
                'weather-call',
                'weather__openmeteo__getWeather',
                {
                  location: 'Shenzhen',
                  [AGENT_TOOL_CALL_TITLE_ARGUMENT_NAME]: 'Check Shenzhen weather'
                }
              )
            ]
          }
        }

        return { textContent: 'It is 29 C in Shenzhen.' }
      },
      executeFunction: async (selectedCallable) => ({
        execution: {
          function: selectedCallable.qualifiedName,
          status: 'success',
          observation: '29 C'
        }
      }),
      loadAgentSkill: async () => null
    })

    expect(modelTurn).toBe(2)
    expect(result.answer).toBe('It is 29 C in Shenzhen.')
  })

  it('loads every available toolkit schema eagerly without a discovery tool', () => {
    coreMocks.getFlattenedTools.mockReturnValue([
      {
        toolkitId: 'device_control',
        toolkitName: 'Device Control',
        toolkitDescription: 'Control a connected device.',
        toolId: 'robot',
        toolName: 'Robot',
        toolDescription: 'Control robot positioning.'
      }
    ])
    const parameters = {
      type: 'object',
      properties: {},
      additionalProperties: false
    }
    coreMocks.getToolFunctions.mockReturnValue({
      home: {
        description: 'Return the robot to its home position.',
        parameters
      }
    })

    const catalog = buildAgentToolCatalog(null, [], false)
    const toolNames = catalog.tools.map((tool) => tool.function.name)

    expect(toolNames).not.toContain(AGENT_TOOLKIT_LOADER_NAME)
    expect(toolNames).toContain('device_control__robot__home')
    expect(catalog.loadedToolkitIds).toEqual(new Set(['device_control']))

    const homeTool = catalog.tools.find(
      (tool) => tool.function.name === 'device_control__robot__home'
    )
    expect(homeTool?.function.parameters).toMatchObject({
      properties: {
        [AGENT_TOOL_CALL_TITLE_ARGUMENT_NAME]: {
          type: 'string'
        }
      },
      required: [AGENT_TOOL_CALL_TITLE_ARGUMENT_NAME]
    })
    expect(parameters).toEqual({
      type: 'object',
      properties: {},
      additionalProperties: false
    })
  })

  it('loads guidance only for the explicitly forced tool', () => {
    coreMocks.getFlattenedTools.mockReturnValue([
      {
        toolkitId: 'computer_use',
        toolkitName: 'Computer Use',
        toolkitDescription: 'Operate graphical interfaces.',
        toolkitProgressiveGuidance: 'Shared computer-use guidance.',
        toolId: 'cua',
        toolName: 'Cua',
        toolDescription: 'Operate local applications.',
        toolProgressiveGuidance: 'Cua driver guidance.'
      },
      {
        toolkitId: 'computer_use',
        toolkitName: 'Computer Use',
        toolkitDescription: 'Operate graphical interfaces.',
        toolkitProgressiveGuidance: 'Shared computer-use guidance.',
        toolId: 'remote',
        toolName: 'Remote Desktop',
        toolDescription: 'Operate a remote desktop.',
        toolProgressiveGuidance: 'Remote driver guidance.'
      }
    ])
    coreMocks.resolveToolById.mockReturnValue({
      toolkitId: 'computer_use',
      toolId: 'cua'
    })
    coreMocks.getToolFunctions.mockReturnValue({
      click: {
        description: 'Click one target.',
        parameters: {
          type: 'object',
          properties: {},
          additionalProperties: false
        }
      }
    })

    const catalog = buildAgentToolCatalog('cua')
    const guidance = buildAgentProgressiveGuidanceSystemPrompt(catalog)

    expect(guidance).toContain('Shared computer-use guidance.')
    expect(guidance).toContain('Cua driver guidance.')
    expect(guidance).not.toContain('Remote driver guidance.')
  })

  it('bounds large observations and prunes inactive schemas near the context limit', () => {
    const largeObservation = buildBoundedToolObservation({
      status: 'success',
      message: 'Subtitles loaded.',
      output_log_path: '/tmp/tool-output.log',
      execution: { id: 'retained-subtitles', state: 'completed' },
      data: { output: 'subtitle '.repeat(2_000) }
    }, 6_000)
    expect(largeObservation.length).toBeLessThanOrEqual(6_000)
    expect(largeObservation).toContain('/tmp/tool-output.log')
    expect(JSON.parse(largeObservation)).toMatchObject({
      execution: { id: 'retained-subtitles', state: 'completed' },
      result_note: expect.stringContaining('system_utilities.tool_executions.read')
    })

    const oldToolkitTool = {
      type: 'function' as const,
      function: {
        name: 'video__download__run',
        description: 'Download a video.',
        parameters: { type: 'object' }
      }
    }
    const recentToolkitTool = {
      type: 'function' as const,
      function: {
        name: 'filesystem__read__run',
        description: 'Read a file.',
        parameters: { type: 'object' }
      }
    }
    const loaderTool = {
      type: 'function' as const,
      function: {
        name: AGENT_TOOLKIT_LOADER_NAME,
        description: 'Load a toolkit.',
        parameters: { type: 'object' }
      }
    }
    const context = prepareAgentModelContext({
      transcript: [
        { role: 'user', content: 'Inspect the subtitles.' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            toolCall('read-1', recentToolkitTool.function.name, {
              path: '/tmp/subtitles.srt'
            })
          ]
        },
        {
          role: 'tool',
          toolCallId: 'read-1',
          toolName: recentToolkitTool.function.name,
          content: largeObservation
        }
      ],
      systemPrompt: 'Use tools.',
      tools: [loaderTool, oldToolkitTool, recentToolkitTool],
      compactionTriggerTokens: 1,
      forceCompaction: true
    })

    expect(context.wasCompacted).toBe(true)
    expect(context.tools).toEqual([loaderTool, recentToolkitTool])
    expect(context.transcript.at(-1)).toMatchObject({
      role: 'tool', content: largeObservation
    })
    expect(context.transcript.at(-1)?.content).toContain('/tmp/tool-output.log')
  })

  it('restores loaded toolkit schemas after clarification', () => {
    coreMocks.getFlattenedTools.mockReturnValue([
      {
        toolkitId: 'video_streaming',
        toolkitName: 'Video Streaming',
        toolkitDescription: 'Inspect online video sources.',
        toolId: 'ytdlp',
        toolName: 'yt-dlp',
        toolDescription: 'Download video metadata and subtitles.'
      }
    ])
    coreMocks.getToolFunctions.mockReturnValue({
      downloadSubtitles: {
        description: 'Download subtitles from a video source.',
        parameters: {
          type: 'object',
          properties: { url: { type: 'string' } },
          required: ['url'],
          additionalProperties: false
        }
      }
    })

    const catalog = buildAgentToolCatalog(null, ['video_streaming'])

    expect(catalog.loadedToolkitIds).toEqual(new Set(['video_streaming']))
    expect(catalog.tools.map((tool) => tool.function.name)).toContain(
      'video_streaming__ytdlp__downloadSubtitles'
    )
  })

  it('persists the task evidence and catalog needed for resumption', () => {
    const state = createAgentLoopContinuationState({
      originalInput: 'Send the message.',
      clarificationQuestion: 'Which recipient?',
      planWidgetId: 'plan-1',
      trackedSteps: [{ label: 'Send message', status: 'in_progress' }],
      executionHistory: [
        {
          function: callable.qualifiedName,
          status: 'success',
          observation: 'Recipient lookup complete.'
        }
      ],
      loadedToolkitIds: ['communication'],
      loadedFunctionNames: ['communication.mail.send'],
      loadedToolNames: ['communication.mail'],
      auroraMode: AuroraMode.Input,
      transcript: [
        { role: 'assistant', content: 'Recipient lookup complete.' }
      ],
      activeSkillId: null
    })

    expect(isAgentLoopContinuationStateValid(state)).toBe(true)
    expect(state.transcript).not.toBe(undefined)
    expect(state.executionHistory).toHaveLength(1)
    expect(state.loadedToolkitIds).toEqual(['communication'])
    expect(state.loadedFunctionNames).toEqual(['communication.mail.send'])
    expect(state.loadedToolNames).toEqual(['communication.mail'])
    expect(state.auroraMode).toBe(AuroraMode.Input)
    expect(isAgentLoopContinuationStateValid({ ...state, auroraMode: 'unknown' })).toBe(false)
    expect(isAgentLoopContinuationStateValid({ ...state, loadedFunctionNames: undefined })).toBe(true)
    expect(state.transcript).toHaveLength(1)
    expect(state.transcript[0]?.content).toContain(
      'Recipient lookup complete.'
    )
    expect(state.transcript[0]?.content).not.toContain('Which recipient?')
  })
})


describe('conversation protocol history', () => {
  let directory: string
  let manager: AgentHistoryManager
  let store: ContextStateStore<AgentConversationState | null>
  const owner: MessageLog = {
    who: 'owner',
    message: 'Inspect the project.',
    sentAt: 1,
    isAddedToHistory: true
  }
  const answer: MessageLog = {
    who: 'leon',
    message: 'Inspection verified.',
    sentAt: 2,
    isAddedToHistory: true
  }
  const transcript: AgentToolTranscriptMessage[] = [
    { role: 'user', content: '<user_request>Inspect the project.</user_request>' },
    {
      role: 'assistant',
      content: '',
      toolCalls: [toolCall('inspect', CALLABLE_TOOL_NAME, { query: 'project' })]
    },
    {
      role: 'tool',
      toolCallId: 'inspect',
      toolName: CALLABLE_TOOL_NAME,
      content: 'Verified source evidence.'
    },
    { role: 'assistant', content: 'Inspection verified.' }
  ]
  const snapshot = {
    transcript,
    loadedToolkitIds: ['test'],
    loadedToolNames: ['test.lookup'],
    loadedFunctionNames: ['test.lookup.run'],
    toolOrder: [CALLABLE_TOOL_NAME],
    planTracking: true,
    auroraMode: AuroraMode.Input
  }

  beforeEach(() => {
    coreMocks.getAgentNativeModelCapabilities.mockResolvedValue({
      agentToolLoading: { mode: DeferredToolLoading.AdditionalTools, supportsOpeningTools: true }
    })
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'leon-conversation-history-'))
    const sessionState = new AgentSessionState()
    store = new ContextStateStore<AgentConversationState | null>(
      'conversation.json', null, directory
    )
    vi.spyOn(sessionState, 'getConversationStore').mockReturnValue(store)
    manager = new AgentHistoryManager(sessionState)
    coreMocks.loadConversationLogs.mockResolvedValue([owner])
  })

  afterEach(() => {
    coreMocks.getAgentNativeModelCapabilities.mockResolvedValue({})
    fs.rmSync(directory, { recursive: true, force: true })
  })

  async function seedCompactionHistory(oldText: string): Promise<void> {
    const oldOwner = { ...owner, message: oldText, sentAt: -1 }
    const oldAnswer = { ...answer, message: 'Previous answer.', sentAt: 0 }
    const logs = [oldOwner, oldAnswer, owner]
    coreMocks.loadConversationLogs.mockResolvedValue(logs)
    await manager.saveConversationState({
      ...snapshot,
      transcript: [
        ...buildAgentTranscriptHistory([oldOwner, oldAnswer], ''),
        ...transcript
      ]
    }, answer.message, 'Project instructions.', [])
    coreMocks.loadConversationLogs.mockResolvedValue([...logs, answer])
  }

  it('compacts a few long turns according to the allocated llama.cpp window', async () => {
    useAgentModel(LLMProviders.LlamaCPP, 'local-model.gguf')
    await seedCompactionHistory('Extended source material. '.repeat(400))
    coreMocks.prompt.mockResolvedValueOnce({ output: 'The older source material was reviewed.' })
    const context = { systemPrompt: 'Project instructions.', tools: [] }

    expect(manager.prepareHistoryCompactionAfterAnswer({
      ...context, contextWindowTokens: 4_096
    })).toBeNull()

    const options = { ...context, contextWindowTokens: 2_048 }
    const task = manager.prepareHistoryCompactionAfterAnswer(options)
    expect(task).not.toBeNull()
    await expect(task!()).resolves.toMatchObject({ outcome: 'completed' })

    const restored = (await manager.loadPreparedHistory()).conversationState?.transcript
    expect(restored?.some((message) => message.content.includes('The older source material was reviewed.'))).toBe(true)
    expect(restored?.slice(-transcript.length)).toEqual(transcript)
    expect(manager.prepareHistoryCompactionAfterAnswer(options)).toBeNull()
  })

  it('uses the portable summary for remote models and defers to native OpenAI compaction', async () => {
    await seedCompactionHistory('Extended source material. '.repeat(58_000))
    const options = { systemPrompt: 'Project instructions.', tools: [] }
    useAgentModel(LLMProviders.OpenAI, 'gpt-5.4-mini')
    expect(manager.prepareHistoryCompactionAfterAnswer(options)).toBeNull()
    expect(manager.prepareHistoryCompactionAfterAnswer({
      ...options, nativeCompactionFailed: true
    })).not.toBeNull()

    useAgentModel(LLMProviders.OpenRouter, 'openai/gpt-5.4-mini')
    const task = manager.prepareHistoryCompactionAfterAnswer(options)
    expect(task).not.toBeNull()
    coreMocks.prompt.mockResolvedValueOnce({ output: 'Previous source material was reviewed.' })
    await expect(task!()).resolves.toMatchObject({ outcome: 'completed' })
    expect(store.load()?.transcript.slice(-transcript.length)).toEqual(transcript)
  })

  it.each(['completed', 'invalid-output', 'persistence-error'])(
    'publishes independently timed history maintenance through its %s outcome',
    async (outcome) => {
      useAgentModel(LLMProviders.LlamaCPP, 'local-model.gguf')
      await seedCompactionHistory('Older project history. '.repeat(500))
      const completion = Promise.withResolvers<{ output: string }>()
      coreMocks.prompt.mockReset().mockReturnValueOnce(completion.promise).mockResolvedValue({ output: '' })
      const task = manager.prepareHistoryCompactionAfterAnswer({
        systemPrompt: 'Project instructions.', tools: [], contextWindowTokens: 2_048
      })
      expect(task).not.toBeNull()
      const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000)
      if (outcome === 'persistence-error') {
        vi.spyOn(ContextStateStore.prototype, 'save').mockImplementationOnce(() => {
          throw new Error('Storage unavailable')
        })
      }
      const pending = task!()
      const started = coreMocks.emitAnswerToChatClients.mock.calls.at(-1)![0]
      expect(started).toMatchObject({
        widget: 'PlanWidget', sentAt: 1_000, fallbackText: 'Compacting history...',
        activity: { goal: TurnPhase.Compaction, outcome: 'started', startedAt: 1_000, durationMs: 0 }
      })
      expect(started.id).toBe(started.replaceMessageId)
      clock.mockReturnValue(9_679)
      completion.resolve({ output: outcome === 'invalid-output' ? '' : 'The conversation covers project inspection.' })
      if (outcome === 'persistence-error') {
        await expect(pending).rejects.toThrow('Storage unavailable')
      } else if (outcome === 'invalid-output') {
        await expect(pending).resolves.toMatchObject({ outcome: 'failed' })
      } else {
        await pending
        expect(store.load()?.transcript.some((message) =>
          message.content.includes('project inspection')
        )).toBe(true)
      }
      expect(coreMocks.emitAnswerToChatClients).toHaveBeenLastCalledWith(expect.objectContaining({
        id: started.id, replaceMessageId: started.id, sentAt: 1_000,
        fallbackText: outcome === 'completed' ? 'Compacted history' : 'History compaction failed',
        activity: expect.objectContaining({
          id: started.id, startedAt: 1_000, durationMs: 8_679,
          outcome: outcome === 'completed' ? 'completed' : 'failed'
        })
      }))
    }
  )

  it('counts retained history from earlier turns alongside the current answer and active instructions', async () => {
    const system = 'Check the project.'
    const first = await manager.saveConversationState(snapshot, answer.message, system, [])
    const followup = { role: 'user' as const, content: 'Explain the receipt.' }
    const short = { role: 'assistant' as const, content: 'I verified it.' }
    const next = { ...snapshot, transcript: [...transcript, followup, short] }
    const second = await manager.saveConversationState(next, short.content, system, [])
    const currentTurnOnly = { ...snapshot, transcript: [followup, short] }
    const current = await manager.saveConversationState(currentTurnOnly, short.content, system, [])
    const withInstructions = await manager.saveConversationState(next, short.content, system.repeat(20), [])

    expect(first).toBeGreaterThan(0)
    expect(second).toBeGreaterThan(first!)
    expect(second).toBeGreaterThan(current!)
    expect(withInstructions).toBeGreaterThan(second!)
  })

  it.each(['answer', 'clarification'])('reuses the local prompt and tools after a file %s', async (intent) => {
    const checkpoint = new ContextStateStore<AgentLoopContinuationState | null>(
      'checkpoint.json', null, directory
    )
    vi.spyOn(AgentSessionState.prototype, 'getContinuationStore').mockReturnValue(checkpoint)
    vi.spyOn(AgentSessionState.prototype, 'getConversationStore').mockReturnValue(store)
    vi.spyOn(CONFIG_STATE.getModelState(), 'getAgentTarget').mockReturnValue({
      provider: LLMProviders.OpenAI, model: 'gpt-6-sol'
    })
    coreMocks.getFlattenedTools.mockReturnValue([
      { toolkitId: 'file_system', toolkitName: 'Files', toolId: 'file', toolName: 'File' }
    ])
    coreMocks.getToolSatelliteDevice.mockReturnValue(undefined)
    coreMocks.getToolFunctions.mockReturnValue({ read: fileTool.functions.read })
    coreMocks.prompt.mockReset().mockResolvedValue({ output: answer.message })

    const paused = intent === 'clarification'
    const request = paused ? { ...owner, message: 'Ask which file to inspect.' } : owner
    const reply = paused ? { ...answer, message: 'Which file?' } : answer
    const followUp = { ...owner, message: paused ? 'Read notes.txt.' : 'Explain the result.', sentAt: 3 }
    if (paused) {
      coreMocks.prompt.mockResolvedValueOnce({
        output: '', toolCalls: [toolCall('ask', AGENT_CLARIFICATION_TOOL_NAME, { question: reply.message })]
      }).mockResolvedValueOnce({
        output: JSON.stringify({ status: 'complete', reason: 'Missing filename.', out_of_scope_steps: [] })
      })
    }

    for (const logs of [[request], [request, reply, followUp]]) {
      coreMocks.loadConversationLogs.mockResolvedValue(logs)
      const duty = new ReActLLMDuty({ input: logs.at(-1)!.message })
      Object.assign(duty, {
        createLLMCaller: () => ({}),
        buildAgentGrounding: async () => ({}),
        writeAgentPromptLog: vi.fn()
      })

      const result = await duty.execute()

      expect(result?.output).toBe(logs.length === 1 ? reply.message : answer.message)
    }

    const initial = coreMocks.prompt.mock.calls[0]
    const next = coreMocks.prompt.mock.calls.at(-1)
    if (paused) {
      const [messages, params] = coreMocks.prompt.mock.calls[1]!
      expect(params.systemPrompt).toContain('<clarification_review>')
      expect(params.systemPrompt).not.toContain(reply.message)
      expect(JSON.stringify(messages)).not.toContain('<clarification_review>')
      expect(JSON.parse(messages.at(-1).content).proposed_ending).toBe(reply.message)
    }

    expect(next?.[0].slice(0, initial?.[0].length)).toEqual(initial?.[0])
    expect(initial?.[1].systemPrompt).toEqual(expect.any(String))
    expect(next?.[1].systemPrompt).toBe(initial?.[1].systemPrompt)
    expect(initial?.[1].tools).toContainEqual(expect.objectContaining({
      function: expect.objectContaining({ name: 'file_system__file__read' })
    }))
    expect(next?.[1].tools).toEqual(initial?.[1].tools)
  })

  const toolNames = (tools: OpenAITool[]): string[] => tools.map((tool) => tool.function.name)

  async function runFreshRequest(
    input: string,
    onProgressEvent?: (event: AgentRunProgressEvent) => void,
    history: MessageLog[] = []
  ): Promise<void> {
    coreMocks.loadConversationLogs.mockResolvedValue([
      ...history,
      { ...owner, message: input, sentAt: history.length + 1 }
    ])
    const duty = new ReActLLMDuty({ input, ...(onProgressEvent ? { onProgressEvent } : {}) })
    Object.assign(duty, {
      createLLMCaller: () => ({}),
      buildAgentGrounding: async () => ({ local_workspace: 'Project folder' }),
      writeAgentPromptLog: vi.fn()
    })

    await duty.execute()
  }

  it('offers local files and commands alongside desktop controls without assuming a paired device is local', async () => {
    useAgentModel(LLMProviders.OpenAI, 'gpt-6-sol')
    coreMocks.getFlattenedTools.mockReturnValue([
      { toolkitId: 'file_system', toolkitName: 'Files', toolId: 'file', toolName: 'File' },
      { toolkitId: 'operating_system_control', toolkitName: 'OS', toolId: 'shell', toolName: 'Shell' },
      { toolkitId: 'computer_use', toolkitName: 'Computer Use', toolId: 'cua', toolName: 'Cua' }
    ])
    const config = { description: 'Run.', parameters: { type: 'object', properties: {} } }
    coreMocks.getToolFunctions.mockImplementation((id: string) => {
      if (id === 'computer_use') {
        return { observe: config }
      }

      return id === 'file_system' ? { read: fileTool.functions.read } : { executeCommand: config }
    })
    coreMocks.getToolSatelliteDevice.mockReturnValue(null)
    coreMocks.getToolDeviceSelection.mockReturnValue(CORE_DEVICE_SELECTION)
    coreMocks.prompt.mockReset().mockResolvedValue({ output: answer.message })

    for (const device of [undefined, CORE_DEVICE_SELECTION, 'paired']) {
      await runWithSelectedDevice(device, () => runFreshRequest('Count the items in my folders.'))
    }

    const [ordinary, desktop, paired] = coreMocks.prompt.mock.calls
    const defaults = ['file_system__file__read', 'operating_system_control__shell__executeCommand']
    expect(toolNames(ordinary?.[1].tools)).toEqual(expect.arrayContaining(defaults))
    expect(toolNames(desktop?.[1].tools)).toEqual(expect.arrayContaining([...defaults, 'computer_use__cua__observe']))
    for (const name of defaults) {
      expect(toolNames(paired?.[1].tools)).not.toContain(name)
    }
  })

  it('offers content search immediately when the owner names the local search tool', async () => {
    useAgentModel(LLMProviders.OpenAI, 'gpt-6-sol')
    coreMocks.getFlattenedTools.mockReturnValue([
      { toolkitId: 'file_system', toolkitName: 'Files', toolId: 'file', toolName: 'File' },
      { toolkitId: 'file_system', toolkitName: 'Files', toolId: 'ripgrep', toolName: 'ripgrep' }
    ])
    coreMocks.getToolSatelliteDevice.mockReturnValue(undefined)
    const search = { description: 'Search contents.', parameters: { type: 'object', properties: {} } }
    coreMocks.getToolFunctions.mockImplementation((_id: string, tool: string) =>
      tool === 'ripgrep' ? { listFiles: search, search } : { read: fileTool.functions.read }
    )
    coreMocks.prompt.mockReset().mockResolvedValue({ output: answer.message })

    for (const input of ['Read notes.txt.', 'Use ripgrep to find references to notes.txt.']) {
      await runFreshRequest(input)
    }

    const [ordinary, requested] = coreMocks.prompt.mock.calls

    expect(toolNames(ordinary?.[1].tools)).toContain('file_system__ripgrep__listFiles')
    expect(toolNames(ordinary?.[1].tools)).not.toContain('file_system__ripgrep__search')
    expect(toolNames(requested?.[1].tools)).toContain('file_system__ripgrep__search')
    expect(requested?.[1].systemPrompt).toBe(ordinary?.[1].systemPrompt)
  })

  it.each([
    [LLMProviders.OpenAI, 'gpt-6-sol', DeferredToolLoading.AdditionalTools],
    [LLMProviders.DeepSeek, 'deepseek-flash', DeferredToolLoading.ToolReferences],
    [LLMProviders.Anthropic, 'claude-sonnet-5-5', DeferredToolLoading.InlineTools]
  ] as const)('keeps the same opening before and after the first saved fact on %s', async (provider, model, mode) => {
    useAgentModel(provider, model)
    coreMocks.getAgentNativeModelCapabilities.mockResolvedValue({
      agentToolLoading: { mode, supportsOpeningTools: true }
    })
    coreMocks.getFlattenedTools.mockReturnValue([
      { toolkitId: 'file_system', toolkitName: 'Files', toolId: 'file', toolName: 'File' },
      { toolkitId: memoryTool.toolkit_id, toolkitName: 'Knowledge', toolId: memoryTool.tool_id, toolName: memoryTool.name }
    ])
    coreMocks.getToolSatelliteDevice.mockReturnValue(undefined)
    coreMocks.getToolFunctions.mockImplementation((toolkit: string) =>
      toolkit === memoryTool.toolkit_id ? memoryTool.functions : { read: fileTool.functions.read }
    )
    coreMocks.hasRecallMemory.mockResolvedValueOnce(false)
    const facts = [{ id: 'workshop', content: 'The workshop meets on Fridays.', source: 'explicit_user' }]
    coreMocks.prompt.mockReset().mockResolvedValue({ output: answer.message })

    await runFreshRequest('I meet on Fridays.')
    for (const [input, matches] of [
      ['When does the workshop meet?', facts],
      ['What time is choir?', []],
      ['Which dates in schedule.csv overlap my workshop?', facts],
      ['Count the rows in schedule.csv.', []]
    ] as const) {
      coreMocks.hasRecallMemory.mockResolvedValueOnce(true)
      coreMocks.getOpeningFacts.mockResolvedValueOnce(matches)
      await runFreshRequest(input)
    }

    const [first, second, unrelated, personalFile, plainFile] = coreMocks.prompt.mock.calls
    const read = 'structured_knowledge__memory__read'
    const write = 'structured_knowledge__memory__write'

    expect(toolNames(first?.[1].tools)).not.toContain(read)
    expect(toolNames(first?.[1].tools)).not.toContain(write)
    expect(toolNames(second?.[1].tools)).toEqual([...toolNames(first?.[1].tools), read, write])
    expect(second?.[1].systemPrompt).toBe(first?.[1].systemPrompt)
    expect(first?.[0][0]).toMatchObject({ runtimeContext: { local_workspace: 'Project folder' } })
    expect(second?.[0][0]).toEqual({ ...first?.[0][0], addedToolNames: [read, write] })
    expect(second?.[0][1].content).toContain('When does the workshop meet?')
    expect(second?.[0][2].runtimeContext.relevant_facts).toEqual(facts)
    expect(toolNames(unrelated?.[1].tools)).toEqual([...toolNames(first?.[1].tools), read])
    expect(unrelated?.[0][0].addedToolNames).toEqual([read])
    expect(personalFile?.[0][2].runtimeContext.relevant_facts).toEqual(facts)
    expect(toolNames(first?.[1].tools)).toContain('file_system__file__read')
    expect(toolNames(personalFile?.[1].tools)).toEqual(toolNames(first?.[1].tools))
    expect(personalFile?.[0][0]).toEqual(first?.[0][0])
    expect(toolNames(plainFile?.[1].tools)).toEqual(toolNames(first?.[1].tools))
    expect(plainFile?.[0][2].runtimeContext.relevant_facts).toBeUndefined()
  })

  it('defers speculative recall on reference providers until there is a saved record', async () => {
    useAgentModel(LLMProviders.Anthropic, 'claude-sonnet-4-6')
    coreMocks.getAgentNativeModelCapabilities.mockResolvedValue({
      agentToolLoading: { mode: DeferredToolLoading.ToolReferences, supportsOpeningTools: false }
    })
    coreMocks.getFlattenedTools.mockReturnValue([{
      toolkitId: memoryTool.toolkit_id,
      toolkitName: 'Knowledge',
      toolId: memoryTool.tool_id,
      toolName: memoryTool.name
    }])
    coreMocks.getToolSatelliteDevice.mockReturnValue(undefined)
    coreMocks.getToolFunctions.mockReturnValue(memoryTool.functions)
    coreMocks.hasRecallMemory.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    coreMocks.prompt.mockReset().mockResolvedValue({ output: answer.message })

    await runFreshRequest('My rehearsal is on Friday.')
    await runFreshRequest('When is my rehearsal?')

    const [empty, populated] = coreMocks.prompt.mock.calls
    const read = 'structured_knowledge__memory__read'

    expect(toolNames(empty?.[1].tools)).not.toContain(read)
    expect(toolNames(empty?.[1].tools)).toContain(AGENT_TOOLKIT_LOADER_NAME)
    expect(toolNames(populated?.[1].tools)).toContain(read)
  })

  it('offers only a memory reader alongside a local lookup when active context is incomplete', async () => {
    useAgentModel(LLMProviders.OpenAI, 'gpt-6-sol')
    coreMocks.getFlattenedTools.mockReturnValue([
      { toolkitId: 'weather', toolkitName: 'Weather', toolId: 'forecast', toolName: 'Forecast' },
      {
        toolkitId: memoryTool.toolkit_id, toolkitName: 'Knowledge',
        toolId: memoryTool.tool_id, toolName: memoryTool.name
      }
    ])
    coreMocks.getToolFunctions.mockImplementation((toolkit: string) => {
      if (toolkit === memoryTool.toolkit_id) {
        return memoryTool.functions
      }

      return { current: {
        description: 'Get a forecast.',
        completion_review: ToolCompletionReview.Optional,
        parameters: { type: 'object', properties: {} }
      } }
    })
    coreMocks.getToolSatelliteDevice.mockReturnValue(undefined)
    coreMocks.prompt.mockReset().mockResolvedValue({ output: answer.message })
    coreMocks.getTemporaryContextSnapshot.mockClear()

    for (const [device, hasMore] of [
      [CORE_DEVICE_SELECTION, false], [CORE_DEVICE_SELECTION, true], ['paired', true]
    ] as const) {
      coreMocks.getTemporaryContextSnapshot.mockResolvedValueOnce({ entries: [], hasMore })
      await runWithSelectedDevice(device, () => runFreshRequest('How is the weather?'))
    }

    const [complete, overflow, paired] = coreMocks.prompt.mock.calls
    const read = 'structured_knowledge__memory__read'
    expect(toolNames(complete?.[1].tools)).toContain('weather__forecast__current')
    expect(toolNames(complete?.[1].tools)).not.toContain(read)
    expect(toolNames(overflow?.[1].tools)).toContain('weather__forecast__current')
    expect(toolNames(overflow?.[1].tools)).toContain(read)
    expect(toolNames(overflow?.[1].tools)).not.toContain('structured_knowledge__memory__write')
    expect(overflow?.[0].at(-1).runtimeContext.temporary_context_has_more).toBe(true)
    expect(toolNames(paired?.[1].tools)).not.toContain(read)
    expect(coreMocks.getTemporaryContextSnapshot).toHaveBeenCalledTimes(3)
  })

  it('offers a named memory read immediately and leaves writes available through discovery', async () => {
    vi.spyOn(CONFIG_STATE.getModelState(), 'getAgentTarget').mockReturnValue({
      provider: LLMProviders.OpenAI, model: 'gpt-6-sol'
    })
    coreMocks.getFlattenedTools.mockReturnValue([{
      toolkitId: memoryTool.toolkit_id,
      toolkitName: 'Knowledge',
      toolId: memoryTool.tool_id,
      toolName: memoryTool.name
    }])
    coreMocks.getToolSatelliteDevice.mockReturnValue(undefined)
    coreMocks.getToolFunctions.mockReturnValue(memoryTool.functions)
    let opening: string[] = []
    coreMocks.prompt.mockReset()
      .mockImplementationOnce(async (_, options) => {
        opening = options.tools.map((tool: OpenAITool) => tool.function.name)
        return {
          output: '',
          toolCalls: [toolCall('load', AGENT_TOOLKIT_LOADER_NAME, {
            toolkit_id: memoryTool.toolkit_id, functions: ['memory.write']
          })]
        }
      })
      .mockResolvedValue({ output: answer.message })

    const input = 'Update my preferred editor in saved memory.'
    await runFreshRequest(input)

    const [initial, next] = coreMocks.prompt.mock.calls
    expect(opening).toContain('structured_knowledge__memory__read')
    expect(opening).not.toContain('structured_knowledge__memory__write')
    expect(next?.[1].tools).toContainEqual(expect.objectContaining({
      function: expect.objectContaining({ name: 'structured_knowledge__memory__write' })
    }))
    expect(next?.[1].systemPrompt).toBe(initial?.[1].systemPrompt)
  })

  it.each(['named', 'discovered', 'indexed'])('uses specialist guidance when a capability is %s and selected', async (route) => {
    vi.spyOn(AgentSessionState.prototype, 'getConversationStore').mockReturnValue(store)
    useAgentModel(LLMProviders.OpenAI, 'gpt-6-sol')
    coreMocks.getFlattenedTools.mockReturnValue([
      { toolkitId: 'file_system', toolkitName: 'Files', toolId: 'file', toolName: 'File' },
      { toolkitId: 'calendar', toolkitName: 'Calendar', toolId: 'events', toolName: 'Events' }
    ])
    coreMocks.getToolSatelliteDevice.mockReturnValue(undefined)
    const operation = { description: 'Calendar operation.', parameters: { type: 'object', properties: {} } }
    coreMocks.getToolFunctions.mockImplementation((toolkit: string) => toolkit === 'calendar'
      ? { list: operation, add: operation }
      : { read: fileTool.functions.read })
    coreMocks.prompt.mockReset()
    if (route === 'indexed') {
      coreMocks.prompt.mockResolvedValueOnce({
        output: '',
        toolCalls: [toolCall('index', AGENT_TOOLKIT_LOADER_NAME, {})]
      })
    }

    if (route === 'discovered') {
      vi.spyOn(agentCatalog, 'searchAgentCatalog').mockResolvedValue(JSON.stringify({
        tools: [{ id: 'calendar.events', state: 'ready' }]
      }))
      coreMocks.prompt.mockResolvedValueOnce({
        output: '', toolCalls: [toolCall('lookup', agentCatalog.CATALOG_SEARCH_TOOL_NAME, { query: 'events' })]
      })
    }

    coreMocks.prompt.mockResolvedValueOnce({
      output: '', toolCalls: [toolCall('load', AGENT_TOOLKIT_LOADER_NAME, {
        toolkit_id: 'calendar', functions: ['events.list']
      })]
    }).mockResolvedValue({ output: answer.message })
    const input = route === 'named' ? 'Check the calendar.' : 'Find the next meeting for the project in notes.txt.'
    const onProgressEvent = vi.fn<(event: AgentRunProgressEvent) => void>()

    await runFreshRequest(input, onProgressEvent)

    const initial = coreMocks.prompt.mock.calls[0]
    const loaded = coreMocks.prompt.mock.calls.at(-1)
    const read = expect.objectContaining({ function: expect.objectContaining({ name: 'file_system__file__read' }) })

    expect(initial?.[1].systemPrompt).toEqual(expect.any(String))
    if (route !== 'named') {
      const discoveries = onProgressEvent.mock.calls
        .map(([event]) => event)
        .filter((event) => event.type === 'progress_message')

      expect(discoveries.map((event) => event.message)).toMatchObject([
        { content: route === 'discovered' ? 'Checked tool catalog' : 'Checked available tools' },
        { content: 'Loaded Calendar toolkit', loadedFunctions: ['events.list'] }
      ])
      expect(JSON.stringify(loaded?.[0])).not.toContain('Loaded Calendar toolkit')
    }

    if (route === 'discovered') {
      const afterSearch = coreMocks.prompt.mock.calls[1]

      expect(initial?.[1].tools).toContainEqual(read)
      expect(afterSearch?.[0].slice(0, initial?.[0].length)).toEqual(initial?.[0])
      expect(afterSearch?.[0]).toContainEqual(expect.objectContaining({
        role: 'tool', toolName: agentCatalog.CATALOG_SEARCH_TOOL_NAME
      }))
      expect(afterSearch?.[1].systemPrompt).toBe(initial?.[1].systemPrompt)
      expect(afterSearch?.[1].tools).toEqual(initial?.[1].tools)
      expect(loaded?.[1].systemPrompt).not.toBe(initial?.[1].systemPrompt)
    } else if (route === 'indexed') {
      const afterIndex = coreMocks.prompt.mock.calls[1]
      const opening = toolNames(initial![1].tools)

      expect(opening).not.toContain(AGENT_PLAN_TOOL_NAME)
      expect(afterIndex?.[1].systemPrompt).toBe(initial?.[1].systemPrompt)
      expect(afterIndex?.[0]).toContainEqual(expect.objectContaining({
        role: 'tool',
        toolName: AGENT_TOOLKIT_LOADER_NAME,
        addedToolNames: [AGENT_PLAN_TOOL_NAME]
      }))
      expect(toolNames(afterIndex![1].tools)).toContain(AGENT_PLAN_TOOL_NAME)
      expect(toolNames(afterIndex![1].tools).filter((name) => name !== AGENT_PLAN_TOOL_NAME)).toEqual(opening)
      expect(loaded?.[1].systemPrompt).not.toBe(initial?.[1].systemPrompt)
    } else {
      expect(initial?.[1].tools).not.toContainEqual(read)
      expect(loaded?.[1].systemPrompt).toBe(initial?.[1].systemPrompt)
    }

    expect(loaded?.[1].tools).toContainEqual(expect.objectContaining({
      function: expect.objectContaining({ name: 'calendar__events__list' })
    }))

    if (route === 'discovered') {
      await runFreshRequest('Summarize the meeting.', undefined, [{ ...owner, message: input }, answer])
      const resumed = coreMocks.prompt.mock.calls.at(-1)
      expect(resumed?.[1].systemPrompt).toBe(loaded?.[1].systemPrompt)
      expect(resumed?.[1].tools).toEqual(loaded?.[1].tools)
    }
  })

  it('reuses completed tool exchanges and catalog order while appending unseen chat', async () => {
    await manager.saveConversationState(
      { ...snapshot, localFileTurn: true }, answer.message, 'Project instructions.', []
    )
    coreMocks.loadConversationLogs.mockResolvedValue([
      owner,
      answer,
      { who: 'owner', message: 'Use CSV.', sentAt: 3, isAddedToHistory: true },
      { who: 'owner', message: 'Continue.', sentAt: 4, isAddedToHistory: true }
    ])
    const restored = (await manager.loadPreparedHistory('Continue.')).conversationState

    expect(restored?.localFileTurn).toBe(true)
    expect(restored?.transcript.slice(0, transcript.length)).toEqual(transcript)
    expect(restored?.transcript.at(-1)).toEqual({ role: 'user', content: 'Use CSV.' })
    expect(restored?.toolOrder).toEqual(snapshot.toolOrder)
    expect(restored?.loadedFunctionNames).toEqual(snapshot.loadedFunctionNames)
    expect(restored?.planTracking).toBe(true)
    expect(restored?.auroraMode).toBe(AuroraMode.Input)
    expect(restored).not.toHaveProperty('trackedSteps')
    expect(restored).not.toHaveProperty('executionHistory')
    expect(new AgentSessionState().getConversationStore()).toBeNull()
  })

  it('invalidates cached protocol history when visible messages are edited or removed', async () => {
    const changedHistories = [
      [{ ...owner, message: 'Inspect another project.' }, answer],
      [answer]
    ]

    for (const history of changedHistories) {
      coreMocks.loadConversationLogs.mockResolvedValue([owner])
      await manager.saveConversationState(snapshot, answer.message, 'Project instructions.', [])
      coreMocks.loadConversationLogs.mockResolvedValue(history)

      expect((await manager.loadPreparedHistory()).conversationState).toBeNull()
      expect(store.load()).toBeNull()
    }
  })
})

describe('agent automatic compaction', () => {
  beforeEach(() => {
    coreMocks.prompt.mockReset()
  })

  afterEach(() => {
    coreMocks.prompt.mockReset()
  })

  it.each([
    {
      exchanges: 13, resultCharacters: 30_000,
      lastResultCharacters: 30_000, summaryAvailable: false
    },
    {
      exchanges: 8, resultCharacters: 100_000,
      lastResultCharacters: 100_000, summaryAvailable: false
    },
    {
      exchanges: 13, resultCharacters: 30_000,
      lastResultCharacters: 30_000, summaryAvailable: true
    },
    {
      exchanges: 1, resultCharacters: 300_000,
      lastResultCharacters: 300_000, summaryAvailable: false
    },
    {
      exchanges: 5, resultCharacters: 100,
      lastResultCharacters: 300_000, summaryAvailable: false
    }
  ])('fits large tool results when summaries cannot reduce them ($exchanges exchanges, summary available: $summaryAvailable)', async ({ exchanges, resultCharacters, lastResultCharacters, summaryAvailable }) => {
    const recoveryTarget = resolveAgentContextRecoveryTriggerTokens(LLMProviders.OpenAI)
    vi.spyOn(CONFIG_STATE.getModelState(), 'getAgentTarget').mockReturnValue({
      provider: LLMProviders.OpenAI, model: 'uncatalogued-model'
    })
    const transcript: AgentToolTranscriptMessage[] = [
      { role: 'user', content: 'Report the verified receipt without saving it again.' }
    ]
    for (let index = 0; index < exchanges; index += 1) {
      transcript.push(
        { role: 'assistant', content: '', toolCalls: [toolCall(`source-${index}`, CALLABLE_TOOL_NAME, { query: `source-${index}` })] },
        { role: 'tool', toolCallId: `source-${index}`, toolName: CALLABLE_TOOL_NAME,
          content: `Source ${index}: ${'x'.repeat(index === exchanges - 1 ? lastResultCharacters : resultCharacters)} Receipt: release-42.` }
      )
    }
    const duty = new ReActLLMDuty({ input: 'Report the verified receipt.' })
    Object.assign(duty, {
      automaticCompactionFailed: true, continuationSummaryFailed: !summaryAvailable,
      writeAgentPromptLog: vi.fn()
    })
    coreMocks.prompt.mockImplementation(async (history, params) => ({
      output: params.usagePurpose === InferencePurpose.ContextCompaction
        ? String(history)
        : 'The verified receipt is release-42.'
    }))
    const before = structuredClone(transcript)
    const result = await duty['callAgentModel'](transcript, 'Follow the request.', [], {
      isRecoveryAttempt: false, isContextRecoveryAttempt: true
    }, {
      originalInput: 'Report the verified receipt without saving it again.',
      trackedSteps: [{ label: 'Save receipt', status: 'completed', details: 'Verified release-42.' }],
      executionHistory: [{ function: 'receipt.save', status: 'success', observation: JSON.stringify({
        status: 'success', message: 'Verified release-42.', output_log_path: '/tmp/receipt.log'
      }) }],
      loadedToolkitIds: [], activeSkillId: null
    })

    expect(result?.textContent).toContain('release-42')
    expect(coreMocks.prompt).toHaveBeenCalledTimes(summaryAvailable ? 2 : 1)
    const request = coreMocks.prompt.mock.calls.at(-1)![0] as AgentToolTranscriptMessage[]
    expect(JSON.stringify(request).length).toBeLessThan(
      recoveryTarget * CHARS_PER_TOKEN
    )
    if (lastResultCharacters < recoveryTarget * CHARS_PER_TOKEN) {
      expect(request.at(-1)).toEqual(before.at(-1))
    }
    expect(JSON.stringify(request)).toContain('/tmp/receipt.log')
    expect(JSON.stringify(request)).toContain('Save receipt')
    expect(request[0]?.content).toBe(before[0]?.content)
  })

  it('keeps a short request under a reduced budget intact until a repeated stall needs its checkpoint', async () => {
    vi.spyOn(CONFIG_STATE.getModelState(), 'getAgentTarget').mockReturnValue({
      provider: LLMProviders.OpenAI, model: 'gpt-6.1-sol'
    })
    const duty = new ReActLLMDuty({ input: 'Report the verified receipt.' })
    Object.assign(duty, {
      lastDispatchedInputTokens: 100, continuationSummaryFailed: true, writeAgentPromptLog: vi.fn()
    })
    coreMocks.prompt.mockResolvedValue({ output: 'Verified release-42.' })
    const transcript: AgentToolTranscriptMessage[] = [
      { role: 'user', content: 'Report the verified receipt.' }
    ]
    const original = structuredClone(transcript)
    await duty['callAgentModel'](transcript, 'Follow the request.', [], {
      isRecoveryAttempt: false, isContextRecoveryAttempt: true, isStallRecoveryAttempt: true
    })
    expect(coreMocks.prompt.mock.calls[0]![0]).toEqual(original)

    await expect(duty['callAgentModel'](transcript, 'Follow the request.', [], {
      isRecoveryAttempt: true, isContextRecoveryAttempt: true, isStallRecoveryAttempt: true
    }, {
      originalInput: 'Report the verified receipt.',
      trackedSteps: [{ label: 'Read receipt', status: 'completed', details: 'Verified release-42.' }],
      executionHistory: [], loadedToolkitIds: [], activeSkillId: null
    })).resolves.toMatchObject({ textContent: 'Verified release-42.' })

    expect(coreMocks.prompt).toHaveBeenCalledTimes(2)
    const [history, params] = coreMocks.prompt.mock.calls[1]!
    expect(JSON.stringify(history)).toContain('Verified release-42.')
    expect(params).toMatchObject({
      systemPrompt: 'Follow the request.',
      estimatedInputTokens: expect.any(Number),
      portableCompactionThresholdTokens: expect.any(Number)
    })
  })

  it('stops irreducible context without repeating the same preparation or losing its evidence', async () => {
    vi.spyOn(CONFIG_STATE.getModelState(), 'getAgentTarget').mockReturnValue({
      provider: LLMProviders.OpenAI, model: 'uncatalogued-model'
    })
    const transcript: AgentToolTranscriptMessage[] = [
      { role: 'user', content: `Required evidence: ${'x'.repeat(500_000)}` }
    ]
    const duty = new ReActLLMDuty({ input: 'Analyze the supplied evidence.' })
    Object.assign(duty, {
      automaticCompactionFailed: true, continuationSummaryFailed: true, writeAgentPromptLog: vi.fn()
    })
    const before = structuredClone(transcript)
    await expect(duty['callAgentModel'](transcript, 'Follow the request.', [], {
      isRecoveryAttempt: false
    })).rejects.toMatchObject({
      failureKind: CompletionFailureKind.Context, canRetryWithCompaction: false
    })

    expect(coreMocks.prompt).not.toHaveBeenCalled()
    expect(transcript).toEqual(before)
  })

  it('retains the proposed answer, review instructions and capability schemas through context reduction', async () => {
    vi.spyOn(CONFIG_STATE.getModelState(), 'getAgentTarget').mockReturnValue({
      provider: LLMProviders.LlamaCPP, model: 'local.gguf'
    })
    coreMocks.getAgentNativeModelCapabilities.mockResolvedValueOnce({ contextWindowTokens: 16_384 })
    const answer = 'The verified receipt is release-42.'
    const instructions = 'Verify the exact receipt against the tool evidence.'
    const review = JSON.stringify({ completion_review: true, proposed_ending: answer })
    const transcript: AgentToolTranscriptMessage[] = [{ role: 'user', content: 'Report the verified receipt.' }]
    for (let index = 0; index < 8; index += 1) {
      transcript.push(
        { role: 'assistant', content: '', toolCalls: [toolCall(`receipt-${index}`, CALLABLE_TOOL_NAME, { query: 'receipt' })] },
        { role: 'tool', toolCallId: `receipt-${index}`, toolName: CALLABLE_TOOL_NAME, content: 'Verified details. '.repeat(2_000) }
      )
    }
    transcript.push({ role: 'assistant', content: answer }, { role: 'user', content: review })
    const before = JSON.stringify(transcript).length
    const tools = createCatalog().tools
    coreMocks.prompt.mockImplementation(async (_history, params) => ({
      output: params.usagePurpose === InferencePurpose.ContextCompaction
        ? 'The receipt was verified as release-42.'
        : JSON.stringify({ status: 'complete', reason: 'The receipt matches.' })
    }))
    const duty = new ReActLLMDuty({ input: 'Report the verified receipt.' })
    Object.assign(duty, { writeAgentPromptLog: vi.fn() })

    await duty['callAgentModel'](transcript, instructions, tools, {
      isRecoveryAttempt: false, isCompletionReview: true,
      isCompletionReviewRetry: true, isContextRecoveryAttempt: true
    }, {
      originalInput: 'Report the verified receipt.', trackedSteps: [],
      executionHistory: [{ function: callable.qualifiedName, status: 'success', observation: JSON.stringify({
        message: answer, output_log_path: '/tmp/receipt.log'
      }) }], loadedToolkitIds: [], activeSkillId: null
    })

    const [messages, params] = coreMocks.prompt.mock.calls.at(-1)!
    expect(JSON.stringify(messages).length).toBeLessThan(before)
    expect(messages).toContainEqual({ role: 'assistant', content: answer })
    expect(messages).toContainEqual({ role: 'user', content: review })
    expect(messages.at(-1)).toEqual({ role: 'user', content: review })
    expect(params.systemPrompt).toContain(instructions)
    expect(JSON.stringify(messages)).toContain('/tmp/receipt.log')
    expect(params.tools).toEqual(tools)
    expect(params.toolChoice).toBe('none')
    expect(params.data).toMatchObject({ type: 'object', required: expect.arrayContaining(['reason', 'status']) })
  })

  it.each(['lean', 'full'] as const)(
    'keeps personality in the %s prompt while clock and mood change separately',
    (profile) => {
      const persona = Object.assign(Object.create(Persona.prototype), {
        contextInfo: 'Clock one',
        whoYouAre: 'Owner facts',
        whatYouDo: 'Profile facts',
        _mood: { description: 'Calm' }
      }) as Persona
      const options = {
        profile,
        cacheFriendly: true,
        includeRuntimeContext: false,
        includePersonality: true,
        includeMood: true
      }
      const duty = 'Complete the request.'
      const rules = persona.getCompactDutySystemPrompt(duty, options)
      const context = persona.getDutyRuntimeContext({ includeMood: true })

      expect(rules).not.toBe(persona.getCompactDutySystemPrompt(duty, {
        ...options,
        includePersonality: false
      }))
      expect(rules).not.toContain('Clock one')
      expect(rules).not.toContain('Calm')
      expect(context).toContain('Clock one')
      expect(context).toContain('Calm')

      Object.assign(persona, { contextInfo: 'Clock two', _mood: { description: 'Curious' } })

      expect(persona.getCompactDutySystemPrompt(duty, options)).toBe(rules)
      expect(persona.getDutyRuntimeContext({ includeMood: true })).toContain('Clock two')
      expect(persona.getDutyRuntimeContext({ includeMood: true })).toContain('Curious')
    }
  )

  it('appends only changed runtime state while preserving the complete reusable history', () => {
    const transcript: AgentToolTranscriptMessage[] = [
      { role: 'user', content: 'Review the sources.' }
    ]
    const state = { guidance: { first: 'Inspect authoritative sources.' }, plan: ['Inspect'], elapsed_ms: 0 }
    appendAgentRuntimeContext(transcript, state)
    const prefix = structuredClone(transcript)
    appendAgentRuntimeContext(transcript, state)
    expect(transcript).toEqual(prefix)

    const followUp = { role: 'user' as const, content: 'What did you find?' }
    transcript.push(followUp)
    appendAgentRuntimeContext(transcript, { ...state, elapsed_ms: 50 })
    expect(transcript).toEqual([...prefix, followUp])

    appendAgentRuntimeContext(transcript, { ...state, plan: ['Verify'], elapsed_ms: 100 })
    expect(transcript.slice(0, prefix.length)).toEqual(prefix)
    expect(transcript.at(-1)).toMatchObject({
      runtimeContext: { plan: ['Verify'], elapsed_ms: 100 }
    })
    expect(transcript.at(-1)?.content).not.toContain(state.guidance.first)

    appendAgentRuntimeContext(transcript, {
      ...state, guidance: { ...state.guidance, second: 'Verify the requested output.' }
    })
    expect(transcript.at(-1)).toMatchObject({
      runtimeContext: { guidance: { second: 'Verify the requested output.' } }
    })
    expect(transcript.at(-1)?.content).not.toContain(state.guidance.first)
    const updated = structuredClone(transcript)
    appendAgentRuntimeContext(transcript, {
      ...state, guidance: { ...state.guidance, second: 'Verify the requested output.' }
    })
    expect(transcript).toEqual(updated)

    const compacted: AgentToolTranscriptMessage[] = [{ role: 'user', content: 'Retained summary.' }]
    appendAgentRuntimeContext(compacted, state)
    expect(compacted.at(-1)).toMatchObject({ runtimeContext: state })
  })

  it('omits inactive guidance until needed and explicitly clears it after use', () => {
    const transcript: AgentToolTranscriptMessage[] = [{ role: 'user', content: 'Check my calendar.' }]
    const inactive = { connection_guidance: '', active_skill: null }
    const snapshot = {
      temporary_context: [], temporary_context_has_more: false, remaining_operational_iterations: 0
    }

    appendAgentRuntimeContext(transcript, { ...inactive, tool_guidance: {}, ...snapshot })
    const opening = transcript.at(-1)
    expect(opening?.role === 'user' && opening.runtimeContext).toEqual(snapshot)

    appendAgentRuntimeContext(transcript, {
      connection_guidance: 'Connect the calendar first.',
      active_skill: { name: 'schedule', instructions: 'Check for conflicts.' }
    })
    const prefix = structuredClone(transcript)

    appendAgentRuntimeContext(transcript, inactive)
    expect(transcript.slice(0, -1)).toEqual(prefix)
    expect(transcript.at(-1)).toMatchObject({ runtimeContext: inactive })
  })

  it('deduplicates turn grounding and revokes temporary state without rewriting the cached prefix', async () => {
    const duty = Object.create(ReActLLMDuty.prototype) as {
      buildAgentGrounding(caller: Record<string, unknown>): Promise<Record<string, unknown>>
    }
    const caller = {
      getContextManifest: (): string => 'OWNER.md: Owner facts.',
      getSelfModelSnapshot: (): string => 'Preserve verified outcomes.',
      agentSkillCatalog: 'coding: Investigate and verify repository changes.',
      getPreviousToolArtifacts: async (): Promise<string> => 'Prior evidence.json'
    }
    const persona = Object.create(Persona.prototype) as Persona
    Object.assign(persona, {
      whoYouAre: 'Leon identity', whatYouDo: 'Help the owner', contextInfo: 'Clock one',
      _mood: { description: 'Curious' }
    })
    const transcript: AgentToolTranscriptMessage[] = [{ role: 'user', content: 'Bonjour.' }]
    const initial = {
      ...await duty.buildAgentGrounding(caller),
      persona: persona.getDutyRuntimeContextFields({ includeMood: true }),
      temporary_context: [{ id: 'current', content: 'Je séjourne à Lyon.' }],
      temporary_context_has_more: true
    }
    appendAgentRuntimeContext(transcript, initial)
    const prefix = structuredClone(transcript)
    transcript.push({ role: 'user', content: '天气怎么样？' })
    Object.assign(persona, { contextInfo: 'Clock two' })
    appendAgentRuntimeContext(transcript, {
      ...await duty.buildAgentGrounding(caller),
      persona: persona.getDutyRuntimeContextFields({ includeMood: true }),
      temporary_context: [], temporary_context_has_more: false
    })
    expect(transcript.slice(0, prefix.length)).toEqual(prefix)
    expect(transcript.at(-1)?.runtimeContext).toEqual({
      persona: { clock: 'Clock two' }, temporary_context: [], temporary_context_has_more: false
    })
    expect(transcript.at(-1)?.content).not.toContain('Owner facts')
    const compacted: AgentToolTranscriptMessage[] = []
    appendAgentRuntimeContext(compacted, {
      ...await duty.buildAgentGrounding(caller), temporary_context: [], temporary_context_has_more: false
    })
    expect(compacted.at(-1)?.content).toContain('Owner facts')
    expect(compacted.at(-1)?.runtimeContext?.['temporary_context']).toEqual([])
    expect(compacted.at(-1)?.runtimeContext?.['temporary_context_has_more']).toBe(false)
  })

  it.each([false, true])('preserves completed writes through provider overload (recovers=%s)', async (recovers) => {
    useAgentModel()
    vi.useFakeTimers()
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'leon-recovery-'))
    const outputPath = path.join(directory, 'audit.csv')
    const catalog = createCatalog()
    let failures = 0
    const runChatCompletion = vi.fn(async (messages: AgentToolTranscriptMessage[]) => {
      const hasWritten = messages.some((message) => message.role === 'tool')

      if (hasWritten && (!recovers || failures === 0)) {
        failures += 1
        throw new APICallError({
          message: 'The model is at capacity. Try again later.',
          statusCode: 503,
          responseHeaders: { 'retry-after': '5' },
          url: 'https://example.com',
          requestBodyValues: {}
        })
      }

      return { data: {
        choices: [{ message: hasWritten
          ? { content: 'One audit row was saved.' }
          : { content: '', tool_calls: [toolCall('write-audit', CALLABLE_TOOL_NAME, { query: outputPath })] },
        finish_reason: hasWritten ? 'stop' : 'tool_calls' }],
        usage: { prompt_tokens: 100, completion_tokens: 10 }
      } }
    })
    coreMocks.prompt.mockImplementation((history, params) => runCompletionAttempt(
      { modelName: 'test-model', runChatCompletion }, LLMProviders.OpenAI, history,
      { ...params, data: null, remoteProviderErrorRetries: params.remoteProviderErrorRetries ?? 1 } as PreparedCompletionParams,
      'overload-test', (retryParams) => coreMocks.prompt(history, retryParams), vi.fn()
    ))
    const duty = new ReActLLMDuty({ input: 'Append one audit row and report the count.' })
    Object.assign(duty, { writeAgentPromptLog: vi.fn() })
    const executeFunction = vi.fn(async () => {
      fs.appendFileSync(outputPath, 'probe-001,ready\n')

      return { execution: {
        function: callable.qualifiedName,
        status: 'success',
        observation: 'One matching audit row exists.',
        requestedToolInput: JSON.stringify({ query: outputPath })
      } }
    })

    try {
      const pending = runAgentLoop({
        transcript: [{ role: 'user', content: 'Append one audit row and report the count.' }],
        catalog,
        callModel: (messages, tools, options, checkpoint) => duty['callAgentModel'](
          messages, 'Complete the authorized task.', tools, options, checkpoint
        ),
        executeFunction,
        loadAgentSkill: async () => null
      })
      await vi.advanceTimersByTimeAsync(4_999)
      expect(runChatCompletion).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(1)
      const result = await pending

      expect(fs.readFileSync(outputPath, 'utf8')).toBe('probe-001,ready\n')
      expect(executeFunction).toHaveBeenCalledOnce()
      expect(runChatCompletion).toHaveBeenCalledTimes(3)
      expect(result.executionHistory).toHaveLength(1)
      expect(result.transcript.some((message) => message.role === 'tool')).toBe(true)
      expect(result.intent).toBe(recovers ? 'answer' : 'error')
      expect(result.answer).toContain(recovers ? 'One audit row was saved.' : 'The model is at capacity. Try again later.')
      expect(result.answer).not.toContain('task context')
      expect(result.answer).not.toContain('May I continue')
      expect(duty['automaticCompactionFailed']).toBe(false)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
      vi.useRealTimers()
    }
  })

  it('keeps structured image findings private and disables opaque compaction while inspections are queued', async () => {
    vi.spyOn(CONFIG_STATE.getModelState(), 'getAgentProvider').mockReturnValue(LLMProviders.OpenAI)
    vi.spyOn(CONFIG_STATE.getModelState(), 'getAgentTarget').mockReturnValue({ provider: LLMProviders.OpenAI, model: 'gpt-6.1-sol' })
    vi.spyOn(CONFIG_STATE.getModelSettingsState(), 'getSettings').mockReturnValue({ reasoning: 'high', speed: 'auto' })
    const output = { observations: [{ source_id: 'photo', findings: 'A red bicycle.' }] }
    coreMocks.prompt.mockImplementationOnce(async (_messages, params: CompletionParams) => {
      expect(params.toolChoice).toBe('none')
      expect(params.reasoningEffort).toBe('low')
      expect(params.usagePurpose).toBe(InferencePurpose.ImageInspection)
      expect(params.disableContextCompaction).toBe(true)
      expect(params.data).toHaveProperty('properties.observations')
      expect(params.onToolCall).toBeUndefined()
      params.onToken?.(JSON.stringify(output))
      params.onReasoningToken?.('Private visual inspection.')
      return { output }
    })
    const duty = new ReActLLMDuty({ input: 'Compare the collection.' })
    Object.assign(duty, { writeAgentPromptLog: vi.fn() })
    const push = vi.spyOn(duty['answerStream'], 'push')

    const result = await duty['callAgentModel']([], 'Inspect the supplied previews.', [], {
      isRecoveryAttempt: false, isImageInspection: true, hasPendingImages: true
    })

    expect(JSON.parse(result!.textContent!)).toEqual(output)
    expect(push).not.toHaveBeenCalled()
    expect(duty['reviewCount']).toBe(0)
  })

  it('withholds queued previews from finalization without deleting resumable evidence', async () => {
    useAgentModel()
    const transcript: AgentToolTranscriptMessage[] = [{
      role: 'user', content: 'Inspect the collection.',
      files: [{ dataBase64: 'uninspected-image', mediaType: 'image/png', inspectionPending: true }]
    }]
    coreMocks.prompt.mockImplementationOnce(async (messages, params: CompletionParams) => {
      expect(messages.every((message: AgentToolTranscriptMessage) =>
        message.role === 'assistant' || !message.files?.length)).toBe(true)
      expect(params.disableContextCompaction).toBe(true)
      expect(params.systemPrompt).toBe('Report the incomplete work.')
      expect(messages.at(-1)?.runtimeContext?.finalization_instructions).toContain('Operational execution has stopped.')
      return { output: 'Inspection remains incomplete.' }
    })
    const duty = new ReActLLMDuty({ input: 'Report current progress.' })
    Object.assign(duty, { writeAgentPromptLog: vi.fn() })

    await duty['callAgentModel'](transcript, 'Report the incomplete work.', [], {
      isRecoveryAttempt: false, isFinalizationAttempt: true
    })

    expect(transcript[0]).toMatchObject({ files: [expect.objectContaining({
      dataBase64: 'uninspected-image', inspectionPending: true
    })] })
    expect(transcript).toHaveLength(1)
  })

  it('lets OpenAI decide when to compact and passes returned context to the loop', async () => {
    const source: AgentToolTranscriptMessage[] = [{ role: 'user', content: 'Evidence '.repeat(60_000) }]
    const context = {
      provider: LLMProviders.OpenAI, model: 'gpt-6.1-sol', binding: 'connection',
      output: [{ type: 'compaction', id: 'cmp', encrypted_content: 'opaque' }],
      estimatedTokens: 500, sourceTranscript: source
    }
    coreMocks.prompt.mockResolvedValueOnce({ output: 'Done.', compactionContext: context, usedInputTokens: 100_000, usedOutputTokens: 400 })
    vi.spyOn(CONFIG_STATE.getModelState(), 'getAgentProvider').mockReturnValue(LLMProviders.OpenAI)
    vi.spyOn(CONFIG_STATE.getModelState(), 'getAgentTarget').mockReturnValue({ provider: LLMProviders.OpenAI, model: 'gpt-6.1-sol' })
    vi.spyOn(CONFIG_STATE.getModelSettingsState(), 'getSettings').mockReturnValue({ reasoning: 'on', speed: 'auto' })
    const duty = new ReActLLMDuty({ input: 'Continue the task.' })
    Object.assign(duty, { writeAgentPromptLog: vi.fn() })

    const result = await duty['callAgentModel'](source, 'Follow the request.', [], { isRecoveryAttempt: false })

    expect(coreMocks.prompt).toHaveBeenCalledOnce()
    expect(coreMocks.prompt.mock.calls[0]![0]).toEqual(source)
    expect(result?.compactionContext).toEqual(context)
    expect(duty['totalInputTokens']).toBe(100_000)
    expect(duty['totalOutputTokens']).toBe(400)
    expect(duty['safeJSONStringify'](context)).not.toContain('Evidence ')
    expect(duty['safeJSONStringify'](context)).not.toContain('opaque')
  })

  it('recovers from source evidence and admits new results after provider rejection', async () => {
    vi.spyOn(CONFIG_STATE.getModelState(), 'getAgentProvider').mockReturnValue(LLMProviders.OpenAI)
    vi.spyOn(CONFIG_STATE.getModelState(), 'getAgentTarget').mockReturnValue({ provider: LLMProviders.OpenAI, model: 'gpt-6.1-sol' })
    vi.spyOn(CONFIG_STATE.getModelSettingsState(), 'getSettings').mockReturnValue({ reasoning: 'on', speed: 'auto' })
    const transcript: AgentToolTranscriptMessage[] = [
      {
        role: 'assistant', content: '', compactionContext: {
          provider: LLMProviders.OpenAI, model: 'gpt-6.1-sol', binding: 'active-connection',
          output: [{ type: 'compaction', id: 'large-window', encrypted_content: 'opaque-window' }],
          estimatedTokens: 100,
          sourceTranscript: [
            { role: 'user', content: 'Keep exact evidence.' },
            { role: 'assistant', content: 'Inspection completed.', reasoningItems: [
              { provider: LLMProviders.OpenAI, id: 'reasoning', text: '', encryptedContent: 'signed-reasoning' }
            ] }
          ]
        }
      },
      { role: 'user', content: 'Exclude the green-shirt reference.' }
    ]
    coreMocks.prompt.mockImplementationOnce(async (_history, params) => {
      params.onAttempt?.({ failureKind: CompletionFailureKind.Context, outcome: 'Error' })
      return null
    })
    coreMocks.consumeLastProviderErrorMessage.mockReturnValueOnce('The request exceeded the provider transport size limit.')
    const duty = new ReActLLMDuty({ input: 'Continue.' })
    Object.assign(duty, { writeAgentPromptLog: vi.fn() })

    await expect(duty['callAgentModel'](transcript, 'Follow the request.', [], { isRecoveryAttempt: false })).rejects.toMatchObject({ canRetryWithCompaction: true })
    coreMocks.prompt.mockResolvedValue({ output: 'Done.' })
    await duty['callAgentModel'](transcript, 'Follow the request.', [], { isRecoveryAttempt: true, isContextRecoveryAttempt: true })
    const observation = 'Verified release details. '.repeat(100)
    transcript.push(
      { role: 'assistant', content: '', toolCalls: [toolCall('verify', CALLABLE_TOOL_NAME, { query: 'release' })] },
      { role: 'tool', toolCallId: 'verify', toolName: CALLABLE_TOOL_NAME, content: observation }
    )
    await duty['callAgentModel'](transcript, 'Follow the request.', [], {
      isRecoveryAttempt: false, isContextRecoveryAttempt: true
    })
    expect(coreMocks.prompt.mock.calls.at(-1)?.[0]).toContainEqual(
      expect.objectContaining({ role: 'tool', content: observation })
    )
    expect(coreMocks.prompt.mock.calls.slice(1).every(([, params]) => params.disableContextCompaction)).toBe(true)
    expect(transcript.some((message) => message.role === 'assistant' && message.compactionContext)).toBe(false)
    expect(transcript).toEqual(expect.arrayContaining([
      { role: 'user', content: 'Keep exact evidence.' },
      { role: 'assistant', content: 'Inspection completed.', reasoningItems: [] },
      { role: 'user', content: 'Exclude the green-shirt reference.' }
    ]))
  })

  it.each([false, true])('records compacted responses safely when tool calls are deferred ($0)', async (deferred) => {
    const calls = Array.from({ length: deferred ? AGENT_MAX_PARALLEL_TOOL_CALLS + 1 : 1 }, (_, index) =>
      toolCall(`lookup-compact-${index}`, CALLABLE_TOOL_NAME, { query: String(index) })
    )
    const call = calls[0]!
    const context = {
      provider: LLMProviders.OpenAI, model: 'gpt-6.1-sol', binding: 'connection',
      output: [{ type: 'compaction', id: 'cmp', encrypted_content: 'opaque' }, ...calls.map((item) => ({ type: 'function_call', call_id: item.id }))],
      estimatedTokens: 100, sourceTranscript: [{ role: 'user' as const, content: 'Find Leon.' }, { role: 'assistant' as const, content: '', toolCalls: calls }]
    }
    const callModel = vi.fn().mockResolvedValueOnce({ toolCalls: calls, compactionContext: context })
      .mockResolvedValueOnce({ textContent: 'Leon found.' })
    const result = await runAgentLoop({
      transcript: [{ role: 'user', content: 'Find Leon.' }], catalog: createCatalog(), callModel,
      executeFunction: async () => ({ execution: { function: callable.qualifiedName, status: 'success', observation: 'Leon found.', requestedToolInput: '{}' } }),
      loadAgentSkill: async () => null
    })

    if (deferred) {
      expect(result.transcript[0]).toEqual({ role: 'user', content: 'Find Leon.' })
      expect(result.transcript[1]).not.toHaveProperty('compactionContext')
      expect(result.transcript.filter((message) => message.role === 'tool')).toHaveLength(AGENT_MAX_PARALLEL_TOOL_CALLS)
    } else {
      expect(result.transcript[0]).toMatchObject({ role: 'assistant', compactionContext: context })
      expect(result.transcript[1]).toMatchObject({ role: 'tool', toolCallId: call.id })
      expect(result.transcript.filter((message) => message.role === 'user')).toHaveLength(0)
    }
    expect(JSON.stringify(result.transcript)).toContain('Leon found.')
  })

  it('does not dispatch a request after owner cancellation', async () => {
    const controller = new AbortController()
    const reason = new Error('Owner canceled')
    controller.abort(reason)
    const duty = new ReActLLMDuty({ input: 'Continue.', signal: controller.signal })

    await expect(duty['callAgentModel']([], 'Follow the request.', [], { isRecoveryAttempt: false })).rejects.toBe(reason)
    expect(coreMocks.prompt).not.toHaveBeenCalled()
  })
})

describe('completion review deadline', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(LogHelper, 'warning').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it.each([
    { clarification: false, atLimit: false },
    { clarification: false, atLimit: true },
    { clarification: true, atLimit: false },
    { clarification: true, atLimit: true }
  ])('finishes the turn with its draft when review stalls: %j', async ({ clarification, atLimit }) => {
    const answer = clarification ? 'Which recipient should I use?' : 'The verified receipt is release-42.'
    let reviewSignal: AbortSignal | undefined
    let finishLateReview!: (value: { textContent: string }) => void
    const callModel = vi.fn<AgentLoopParams['callModel']>(async (_messages, _tools, options) => {
      if (!options.isCompletionReview) {
        return clarification
          ? { toolCalls: [toolCall('recipient', AGENT_CLARIFICATION_TOOL_NAME, { question: answer })] }
          : { textContent: answer }
      }

      reviewSignal = options.signal
      // A stalled adapter may ignore cancellation; its late verdict must be ignored.
      return new Promise((resolve) => { finishLateReview = resolve })
    })
    const pending = runLongAgentTurn({
      transcript: [{ role: 'user', content: 'Deliver the verified receipt.' }],
      catalog: createCatalog(), initialExecutionHistory: [{
        function: callable.qualifiedName, status: 'success', observation: 'Verified release-42.'
      }],
      maxIterations: atLimit ? 0 : 1,
      callModel, executeFunction: vi.fn(), loadAgentSkill: async () => null
    })
    let settled = false
    void pending.then(() => { settled = true })

    await vi.advanceTimersByTimeAsync(AGENT_COMPLETION_REVIEW_TIMEOUT_MS - 1)
    expect(settled).toBe(false)
    expect(reviewSignal?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    const result = await pending

    expect(result).toMatchObject({ answer, intent: clarification ? 'clarification' : 'answer' })
    expect(reviewSignal?.aborted).toBe(true)
    expect(callModel).toHaveBeenCalledTimes(2)
    expect(LogHelper.warning).toHaveBeenCalledWith('Agent completion review timed out; sending the drafted answer')
    expect(vi.getTimerCount()).toBe(0)

    finishLateReview({ textContent: JSON.stringify({ status: 'continue', reason: 'A late verdict.' }) })
    await vi.advanceTimersByTimeAsync(0)
    expect(result.answer).toBe(answer)
    expect(callModel).toHaveBeenCalledTimes(2)
  })

  it('clears the deadline when review completes normally', async () => {
    let reviewSignal: AbortSignal | undefined
    const result = await runLongAgentTurn({
      transcript: [{ role: 'user', content: 'Report the receipt.' }],
      catalog: createCatalog(), initialExecutionHistory: [{
        function: callable.qualifiedName, status: 'success', observation: 'Verified release-42.'
      }],
      callModel: async (_messages, _tools, options) => {
        if (!options.isCompletionReview) {
          return { textContent: 'Verified release-42.' }
        }

        reviewSignal = options.signal
        return { textContent: JSON.stringify({ status: 'complete', reason: 'The receipt is verified.' }) }
      },
      executeFunction: vi.fn(), loadAgentSkill: async () => null
    })

    expect(result).toMatchObject({ answer: 'Verified release-42.', intent: 'answer' })
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(AGENT_COMPLETION_REVIEW_TIMEOUT_MS)
    expect(reviewSignal?.aborted).toBe(false)
    expect(LogHelper.warning).not.toHaveBeenCalled()
  })

  it('shares the deadline across unusable review retries', async () => {
    const signals: AbortSignal[] = []
    const callModel = vi.fn<AgentLoopParams['callModel']>(async (_messages, _tools, options) => {
      if (!options.isCompletionReview) {
        return { textContent: 'Verified release-42.' }
      }

      signals.push(options.signal!)
      if (signals.length === 1) {
        await new Promise((resolve) => setTimeout(resolve, 20_000))
        return { textContent: '{"status":', isTruncated: true }
      }

      return new Promise(() => {})
    })
    const pending = runLongAgentTurn({
      transcript: [{ role: 'user', content: 'Report the receipt.' }],
      catalog: createCatalog(), initialExecutionHistory: [{
        function: callable.qualifiedName, status: 'success', observation: 'Verified release-42.'
      }],
      callModel, executeFunction: vi.fn(), loadAgentSkill: async () => null
    })

    await vi.advanceTimersByTimeAsync(AGENT_COMPLETION_REVIEW_TIMEOUT_MS)
    expect(await pending).toMatchObject({ answer: 'Verified release-42.', intent: 'answer' })
    expect(signals).toHaveLength(2)
    expect(signals[0]).toBe(signals[1])
    expect(signals[1]?.aborted).toBe(true)
    expect(callModel).toHaveBeenCalledTimes(3)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('model response status', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    coreMocks.prompt.mockReset()

    const modelState = CONFIG_STATE.getModelState()
    vi.spyOn(modelState, 'getAgentProvider').mockReturnValue(LLMProviders.OpenAI)
    vi.spyOn(modelState, 'getAgentTarget').mockReturnValue({
      provider: LLMProviders.OpenAI, model: 'gpt-6-sol'
    })
    vi.spyOn(CONFIG_STATE.getModelSettingsState(), 'getSettings').mockReturnValue({
      reasoning: 'on', speed: 'auto'
    })
    vi.spyOn(LogHelper, 'warning').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  const statuses = (): ModelResponseStatus[] => coreMocks.emitToChatClients.mock.calls
    .filter(([event]) => event === 'model-response-status')
    .map(([, status]) => status)

  it.each([
    { input: 'What is 3 plus 8?', device: CORE_DEVICE_SELECTION },
    { input: 'What is 3 plus 8?', device: undefined },
    { input: 'Translate the word Notes into French.', device: 'paired' },
    { input: 'Translate the word Notes into French.', device: undefined },
    { input: 'Open Notes is a book title. Translate it without using tools.', device: undefined },
    { input: 'Open Calendar and show the current month.', device: undefined },
    { input: '请把“计算器”翻译成英文。', device: undefined }
  ])('offers only eligible local entry points without probing the desktop for $input on $device', async ({ input, device }) => {
    coreMocks.getFlattenedTools.mockReturnValue([{
      toolkitId: 'computer_use', toolkitName: 'Computer Use',
      toolkitDescription: 'Work with native applications.',
      toolId: 'cua', toolName: 'Cua Driver', toolDescription: 'Operate windows.'
    }])
    const config = { description: 'Inspect a window.', parameters: { type: 'object', properties: {} } }
    coreMocks.getToolFunctions.mockReturnValue({ observe: config, open_app: config })
    coreMocks.getToolDeviceSelection.mockReturnValue(CORE_DEVICE_SELECTION)
    coreMocks.loadConversationLogs.mockResolvedValueOnce([])
    coreMocks.prompt.mockResolvedValueOnce({ output: 'Done.' })
    vi.spyOn(ContextStateStore.prototype, 'load').mockReturnValue(null)
    vi.spyOn(ContextStateStore.prototype, 'save').mockReturnValue(true)

    const discovery = buildAgentToolCatalog().tools
    const duty = new ReActLLMDuty({ input })
    Object.assign(duty, {
      createLLMCaller: () => ({}),
      buildAgentGrounding: async () => ({}),
      writeAgentPromptLog: vi.fn()
    })
    const result = await runWithSelectedDevice(device, () => duty.execute())

    expect(result?.output).toBe('Done.')
    expect(coreMocks.prompt).toHaveBeenCalledOnce()
    expect(coreMocks.executeTool).not.toHaveBeenCalled()
    const tools = coreMocks.prompt.mock.calls[0]?.[1].tools
    if (device === CORE_DEVICE_SELECTION) {
      const loader = discovery.find((tool) => tool.function.name === AGENT_TOOLKIT_LOADER_NAME)!
      const description = tools.find((tool: OpenAITool) => tool.function.name === AGENT_TOOLKIT_LOADER_NAME)?.function.description
      expect(description).toContain('computer_use__cua__open_app')
      expect(description).toContain(loader.function.description)
      expect(tools).toEqual([
        ...discovery.map((tool) => tool === loader
          ? { ...tool, function: { ...tool.function, description } }
          : tool),
        expect.objectContaining({ function: expect.objectContaining({ name: 'computer_use__cua__observe' }) }),
        expect.objectContaining({ function: expect.objectContaining({ name: 'computer_use__cua__open_app' }) })
      ])
    } else {
      expect(coreMocks.getToolDeviceSelection).not.toHaveBeenCalled()
      expect(tools).toEqual(discovery)
    }
  })

  it.each(['explicit', 'unselected', 'different device', 'unavailable', 'background', 'extra instructions'])(
    'starts a browser read only for an authorized foreground selection (%s)', async (scenario) => {
      const browser = { toolkitId: 'browser_use', toolkitName: 'Browser Use', toolId: 'browser-use', toolName: 'Browser' }
      coreMocks.getFlattenedTools.mockReturnValue([browser])
      coreMocks.resolveToolById.mockReturnValue(browser)
      coreMocks.getToolFunctions.mockReturnValue({
        inspect: { description: 'Read current tab.', parameters: { type: 'object', properties: {} }, background: scenario === 'background' }
      })
      coreMocks.getToolDeviceSelection.mockReturnValue('paired')
      coreMocks.getToolAvailability.mockReturnValue({ available: scenario !== 'unavailable' })
      coreMocks.loadConversationLogs.mockResolvedValueOnce([])
      coreMocks.prompt.mockResolvedValueOnce({ output: 'Done.' })
      vi.spyOn(ContextStateStore.prototype, 'load').mockReturnValue(null)
      vi.spyOn(ContextStateStore.prototype, 'save').mockReturnValue(true)
      if (scenario === 'explicit') {
        coreMocks.executeTool.mockResolvedValueOnce({
          status: 'success', message: 'Read.', data: { output: { result: { success: true, observation: {
            tab_id: 'active', state_id: 'v1', url: 'https://example.org', items: [{ selector: '#orders' }]
          } } } }
        })
      }
      const duty = new ReActLLMDuty({
        input: 'Check my current tab.',
        ...(scenario === 'unselected' ? {} : { forcedToolName: browser.toolId }),
        ...(scenario === 'extra instructions' ? { additionalInstructions: 'Wait for approval.' } : {})
      })
      Object.assign(duty, { createLLMCaller: () => ({}), buildAgentGrounding: async () => ({}), writeAgentPromptLog: vi.fn() })
      const device = scenario === 'different device' ? 'other' : 'paired'
      const result = await runWithSelectedDevice(device, () => duty.execute())
      expect(result?.output).toBe('Done.')
      expect(coreMocks.prompt).toHaveBeenCalledOnce()
      expect(coreMocks.executeTool).toHaveBeenCalledTimes(scenario === 'explicit' ? 1 : 0)
      if (scenario === 'explicit') {
        expect(coreMocks.executeTool.mock.calls[0]?.[0]).toMatchObject({ toolId: browser.toolId, functionName: 'inspect' })
        expect(coreMocks.executeTool.mock.invocationCallOrder[0]).toBeLessThan(coreMocks.prompt.mock.invocationCallOrder[0]!)
      }
      coreMocks.resolveToolById.mockReturnValue(null)
    }
  )

  it('keeps answer drafts private while review and tool work continue', async () => {
    const progress = 'I verified the first archive and will check the second.'
    const answer = 'Both archive checksums match.'
    const replies = [
      { output: '', toolCalls: [toolCall('first', CALLABLE_TOOL_NAME, { query: 'first' })] },
      { output: 'The first archive checksum matches.' },
      { output: JSON.stringify({ status: 'continue', reason: 'Verify the second archive too.' }) },
      { output: progress, toolCalls: [toolCall('second', CALLABLE_TOOL_NAME, { query: 'second' })] },
      { output: answer },
      { output: JSON.stringify({ status: 'complete', reason: 'Both checksums were verified.' }) }
    ]
    for (const reply of replies) {
      coreMocks.prompt.mockImplementationOnce(async (_messages, params) => {
        params.onToken?.(reply.output)
        return reply
      })
    }

    const onTextStream = vi.fn()
    const onProgressMessage = vi.fn()
    const duty = new ReActLLMDuty({ input: 'Verify both archives.', onTextStream })
    Object.assign(duty, { writeAgentPromptLog: vi.fn() })
    const result = await runLongAgentTurn({
      transcript: [{ role: 'user', content: 'Verify both archives.' }],
      catalog: createCatalog(),
      callModel: (messages, tools, options) => duty['callAgentModel'](
        messages, 'Follow the request.', tools, options
      ),
      executeFunction: async () => ({
        execution: {
          function: callable.qualifiedName, status: 'success', observation: 'Checksum matches.'
        }
      }),
      loadAgentSkill: async () => null,
      onProgressMessage
    })

    expect(result).toMatchObject({ intent: 'answer', answer })
    expect(statuses().some(({ state }) => state === ModelResponseState.Reviewing)).toBe(true)
    expect(onProgressMessage).toHaveBeenCalledExactlyOnceWith(progress)
    expect(onTextStream).not.toHaveBeenCalled()
    expect(coreMocks.emitToChatClients.mock.calls.some(([event]) => event === 'llm-token')).toBe(false)
  })

  it.each([
    { names: [AGENT_TOOLKIT_LOADER_NAME], goal: TurnPhase.ToolSchemas },
    { names: [AGENT_SKILL_TOOL_NAME], goal: TurnPhase.Skill },
    { names: [AGENT_PLAN_TOOL_NAME], goal: TurnPhase.Plan },
    { names: [AGENT_CLARIFICATION_TOOL_NAME], goal: TurnPhase.Clarification },
    { names: [AGENT_CANCELLATION_TOOL_NAME], goal: TurnPhase.Cancellation },
    { names: ['load_ui'], goal: TurnPhase.VisualSetup },
    { names: ['preview_ui'], goal: TurnPhase.Visual },
    { names: ['present_ui'], goal: TurnPhase.VisualPresentation },
    { names: [CALLABLE_TOOL_NAME], goal: TurnPhase.ToolRequest },
    { names: [AGENT_TOOLKIT_LOADER_NAME, CALLABLE_TOOL_NAME], goal: TurnPhase.Request },
    { names: [], goal: TurnPhase.Answer }
  ])('records one request with its actual $goal purpose', async ({ names, goal }) => {
    coreMocks.prompt.mockResolvedValue({
      output: names.length ? '' : 'Done.',
      toolCalls: names.map((name, index) => ({
        id: `call-${index}`, type: 'function', function: { name, arguments: '{}' }
      }))
    })
    const duty = new ReActLLMDuty({ input: 'Follow the request.' })
    Object.assign(duty, { writeAgentPromptLog: vi.fn() })

    await runWithTurnTiming('request-category', null, async () => {
      await duty['callAgentModel']([], 'Follow the request.', names.map((name) => ({
        type: 'function', function: { name, description: 'Fixture action', parameters: { type: 'object' } }
      })), { isRecoveryAttempt: false })

      const lifecycle = getTurnTimings().find((timing) => timing.goal === TurnPhase.Lifecycle)
      const requests = getTurnTimings().filter((timing) =>
        timing.parentId === lifecycle?.id && timing.goal !== TurnPhase.Context
      )
      expect(requests).toHaveLength(1)
      expect(requests[0]?.goal).toBe(goal)
      expect(coreMocks.prompt).toHaveBeenCalledOnce()
    })
  })

  it.each(['review', 'owner', 'run'] as const)('honors %s cancellation during a productive completion review', async (cancellation) => {
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => Date.now())
    const owner = new AbortController()
    const ownerReason = new Error('Owner canceled')
    const budget = cancellation === 'run' ? new AgentRunBudget(Date.now() + 10_000) : undefined
    let params!: CompletionParams
    coreMocks.prompt.mockImplementationOnce((_messages, input: CompletionParams) => {
      params = input
      return new Promise((_resolve, reject) => {
        input.cancellationSignal?.addEventListener('abort', () => {
          reject(input.cancellationSignal?.reason)
        }, { once: true })
      })
    })
    const duty = new ReActLLMDuty({ input: 'Report the receipt.', signal: owner.signal })
    Object.assign(duty, { runBudget: budget, writeAgentPromptLog: vi.fn() })
    const callModel = vi.fn<AgentLoopParams['callModel']>(async (messages, tools, options) => {
      return options.isCompletionReview
        ? duty['callAgentModel'](messages, 'Follow the request.', tools, options)
        : { textContent: 'Verified release-42.' }
    })
    const pending = runLongAgentTurn({
      transcript: [{ role: 'user', content: 'Report the receipt.' }],
      catalog: createCatalog(), signal: owner.signal, runBudget: budget,
      initialExecutionHistory: [{
        function: callable.qualifiedName, status: 'success', observation: 'Verified release-42.'
      }],
      callModel, executeFunction: vi.fn(), loadAgentSkill: async () => null
    }).then((result) => result, (error) => error)

    try {
      await vi.advanceTimersByTimeAsync(0)
      if (cancellation === 'owner') {
        owner.abort(ownerReason)
      } else {
        const duration = cancellation === 'run' ? 10_000 : AGENT_COMPLETION_REVIEW_TIMEOUT_MS
        for (let elapsed = 0; elapsed < duration; elapsed += 5_000) {
          params.onReasoningToken?.('Checking evidence.')
          params.onToken?.('{')
          await vi.advanceTimersByTimeAsync(5_000)
        }
      }

      const result = await pending
      expect(params.cancellationSignal?.aborted).toBe(true)
      expect(callModel).toHaveBeenCalledTimes(2)
      expect(coreMocks.prompt).toHaveBeenCalledOnce()
      if (cancellation === 'owner') {
        expect(result).toBe(ownerReason)
      } else if (cancellation === 'run') {
        expect(result.intent).toBe('blocked')
        expect(result.answer).toBe('Verified release-42.')
      } else {
        expect(result).toMatchObject({ intent: 'answer', answer: 'Verified release-42.' })
        expect(duty['continuationSummaryFailed']).toBe(false)
      }
    } finally {
      budget?.dispose()
      clock.mockRestore()
    }
  })

  it('allows accepted reasoning to finish within the advertised response deadline', async () => {
    const runChatCompletion = vi.fn(async (_messages, params: CompletionParams) => {
      params.onStreamEvent?.({
        type: 'provider-event', providerEventType: 'response.in_progress', requestAccepted: true
      })
      await new Promise((resolve) => setTimeout(resolve, 135_000))
      return { data: { choices: [{ message: { content: 'Done.' }, finish_reason: 'stop' }] } }
    })
    coreMocks.prompt.mockImplementation((history, params) => runCompletionAttempt(
      { modelName: 'test-model', runChatCompletion }, LLMProviders.OpenAI, history,
      { ...params, data: null, remoteProviderErrorRetries: 0 } as PreparedCompletionParams,
      'reasoning-deadline-test', vi.fn(), vi.fn()
    ))
    const duty = new ReActLLMDuty({ input: 'Review the evidence.' })
    Object.assign(duty, { writeAgentPromptLog: vi.fn() })
    let settled = false
    const pending = duty['callAgentModel']([], 'Follow the request.', [], {
      isRecoveryAttempt: false
    }).finally(() => {
      settled = true
    })
    await vi.advanceTimersByTimeAsync(120_001)
    expect(settled).toBe(false)
    expect(runChatCompletion).toHaveBeenCalledOnce()

    await vi.advanceTimersByTimeAsync(15_000)
    expect((await pending)?.textContent).toBe('Done.')
    expect(runChatCompletion).toHaveBeenCalledOnce()
    expect(statuses().at(-1)?.state).toBe(ModelResponseState.Completed)
  })

  it('lets productive tool generation finish after the finishing reserve begins', async () => {
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => Date.now())
    const budget = new AgentRunBudget(Date.now() + 180_000)
    let params!: CompletionParams
    let finish!: (result: { output: string }) => void
    coreMocks.prompt.mockImplementationOnce((_messages, input: CompletionParams) => {
      params = input
      return new Promise((resolve) => {
        finish = resolve
      })
    })
    const duty = new ReActLLMDuty({ input: 'Finish the deliverable.' })
    const catalog = createCatalog()
    Object.assign(duty, { runBudget: budget, writeAgentPromptLog: vi.fn() })
    const pending = runWithConversationSession({ sessionId: 'productive-generation' }, () =>
      duty['callAgentModel']([], 'Follow the request.', catalog.tools, {
        isRecoveryAttempt: false
      }, undefined, catalog.functionsByToolName)
    )

    try {
      for (let elapsed = 0; elapsed < 120_000; elapsed += 20_000) {
        params.onStreamEvent?.({ type: 'tool-input-delta' })
        params.onToolCall?.(toolCall('draft', CALLABLE_TOOL_NAME, {
          query: `Partial content at ${elapsed}`
        }))
        await vi.advanceTimersByTimeAsync(20_000)
      }

      expect(budget.isFinishing).toBe(true)
      expect(budget.remainingMs).toBe(60_000)
      expect(params.cancellationSignal?.aborted).toBe(false)
      finish({ output: 'Done.' })
      expect(await pending).toMatchObject({ textContent: 'Done.' })
      expect(coreMocks.prompt).toHaveBeenCalledOnce()
    } finally {
      budget.dispose()
      clock.mockRestore()
    }
  })

  it('enters the finishing pass once when operational recovery reaches the reserve', async () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
    const budget = new AgentRunBudget(Date.now() + 180_000)
    const callModel = vi.fn()
      .mockImplementationOnce(async () => {
        clock.mockReturnValue(125_000)
        throw new AgentModelResponseTimeoutError()
      })
      .mockResolvedValueOnce({ textContent: 'Delivered from verified evidence.' })
      .mockResolvedValueOnce({ textContent: JSON.stringify({ status: 'complete', reason: 'Verified.' }) })

    try {
      const result = await runAgentLoopWithCompletionReview({
        transcript: [{ role: 'user', content: 'Deliver the verified results.' }],
        catalog: createCatalog(), runBudget: budget,
        callModel, executeFunction: vi.fn(), loadAgentSkill: async () => null
      })

      expect(result.answer).toBe('Delivered from verified evidence.')
      expect(JSON.stringify(callModel.mock.calls[1]?.[0])).toContain('execution_finishing_pass')
      expect(budget.remainingMs).toBe(55_000)
    } finally {
      budget.dispose()
      clock.mockRestore()
    }
  })

  it('uses monotonic remaining time and imposes no deadline when omitted', () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
    const unlimited = new AgentRunBudget()
    const budget = new AgentRunBudget(Date.now() + 180_000)

    try {
      vi.setSystemTime(Date.now() - 3_600_000)
      clock.mockReturnValue(125_000)
      expect(budget.remainingMs).toBe(55_000)
      expect(budget.isFinishing).toBe(true)
      expect(budget.capTimeout(120_000)).toBe(55_000)
      expect(unlimited.signal).toBeUndefined()
      expect(unlimited.remainingMs).toBeUndefined()
      expect(unlimited.isFinishing).toBe(false)

      clock.mockReturnValue(180_000)
      expect(() => budget.throwIfExpired()).toThrow(AgentRunDeadlineError)
    } finally {
      budget.dispose()
      clock.mockRestore()
    }
  })

  it.each([false, true])('does not renew the run deadline for productive generation (review=%s)', async (review) => {
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => Date.now())
    const budget = new AgentRunBudget(Date.now() + 30_000)
    let params!: CompletionParams
    coreMocks.prompt.mockImplementationOnce((_messages, input: CompletionParams) => {
      params = input
      return new Promise((_resolve, reject) => {
        input.cancellationSignal?.addEventListener('abort', () => {
          reject(input.cancellationSignal?.reason)
        }, { once: true })
      })
    })
    const duty = new ReActLLMDuty({ input: 'Finish the deliverable.' })
    Object.assign(duty, { runBudget: budget, writeAgentPromptLog: vi.fn() })
    const pending = duty['callAgentModel']([], 'Follow the request.', [], {
      isRecoveryAttempt: false, isCompletionReview: review
    }).then(() => null, (error) => error)

    try {
      for (let elapsed = 0; elapsed < 30_000; elapsed += 5_000) {
        params.onReasoningToken?.('Working.')
        await vi.advanceTimersByTimeAsync(5_000)
      }

      expect(await pending).toBeInstanceOf(AgentRunDeadlineError)
      expect(params.cancellationSignal?.aborted).toBe(true)
      expect(params.timeout).toBe(review ? 30_000 : 15_000)
      if (review) {
        expect(params.maxRetries).toBeGreaterThan(0)
        expect(params.remoteProviderErrorRetries).toBe(0)
      }
      expect(coreMocks.prompt).toHaveBeenCalledOnce()
    } finally {
      budget.dispose()
      clock.mockRestore()
    }
  })

  it('preserves native-admitted evidence during output recovery and reduces it only after context rejection', async () => {
    vi.spyOn(CONFIG_STATE.getModelState(), 'getAgentTarget').mockReturnValue({
      provider: LLMProviders.LlamaCPP, model: 'local.gguf'
    })
    coreMocks.getAgentNativeModelCapabilities.mockResolvedValueOnce({ contextWindowTokens: 32_768 })
    coreMocks.prompt.mockResolvedValueOnce({ output: 'Done.', usedInputTokens: 100 })
    const duty = new ReActLLMDuty({ input: 'Inspect the files.' })
    const summarize = vi.spyOn(duty as unknown as {
      prepareContinuation(): Promise<AgentToolTranscriptMessage[]>
    }, 'prepareContinuation').mockResolvedValue([])
    Object.assign(duty, { writeAgentPromptLog: vi.fn() })
    const transcript: AgentToolTranscriptMessage[] = [{ role: 'user', content: ' '.repeat(140_000) }]

    await duty['callAgentModel'](transcript, 'Follow the request.', [], {
      isRecoveryAttempt: true, isOutputRecoveryAttempt: true
    })

    expect(summarize).not.toHaveBeenCalled()
    expect(coreMocks.prompt.mock.calls[0]?.[0]).toEqual(transcript)
    expect(coreMocks.prompt.mock.calls[0]?.[1].maxTokens).toBe(32_768)
    expect(statuses().at(-1)?.contextUsage?.contextWindowTokens).toBe(32_768)

    coreMocks.getAgentNativeModelCapabilities.mockResolvedValueOnce({ contextWindowTokens: 32_768 })
    coreMocks.prompt.mockResolvedValueOnce({ output: 'Recovered.', usedInputTokens: 50 })
    await duty['callAgentModel'](transcript, 'Follow the request.', [], {
      isRecoveryAttempt: true, isContextRecoveryAttempt: true
    })
    expect(summarize).toHaveBeenCalledOnce()
  })

  it.each([undefined, 16_384])('uses native admission for recovery above the estimated target (capacity=%s)', async (capacity) => {
    vi.spyOn(CONFIG_STATE.getModelState(), 'getAgentTarget').mockReturnValue({
      provider: LLMProviders.LlamaCPP, model: 'local.gguf'
    })
    coreMocks.getAgentNativeModelCapabilities.mockResolvedValueOnce({ contextWindowTokens: capacity })
    coreMocks.prompt.mockResolvedValueOnce({ output: 'Verified release-42.', usedInputTokens: 6_000 })
    const duty = new ReActLLMDuty({ input: 'Report the receipt.' })
    Object.assign(duty, { continuationSummaryFailed: true, writeAgentPromptLog: vi.fn() })
    const transcript: AgentToolTranscriptMessage[] = [{ role: 'user', content: 'Report release-42.' }]
    const request = duty['callAgentModel'](transcript, 'Required instructions. '.repeat(2_000), [], {
      isRecoveryAttempt: true, isContextRecoveryAttempt: true
    })

    if (capacity) {
      await expect(request).resolves.toMatchObject({ textContent: 'Verified release-42.' })
      expect(coreMocks.prompt).toHaveBeenCalledOnce()
    } else {
      await expect(request).rejects.toMatchObject({ failureKind: CompletionFailureKind.Context })
      expect(coreMocks.prompt).not.toHaveBeenCalled()
    }
  })

  it('admits a first review before summarizing already recovered evidence again', async () => {
    vi.spyOn(CONFIG_STATE.getModelState(), 'getAgentTarget').mockReturnValue({
      provider: LLMProviders.LlamaCPP, model: 'local.gguf'
    })
    coreMocks.getAgentNativeModelCapabilities.mockResolvedValueOnce({
      contextWindowTokens: 16_384,
      reasoningEffortLevels: ['medium', 'xhigh']
    })
    coreMocks.prompt.mockResolvedValueOnce({
      output: JSON.stringify({ reason: 'The receipt matches.', status: 'complete', out_of_scope_steps: [] }),
      usedInputTokens: 6_000
    })
    const duty = new ReActLLMDuty({ input: 'Report the verified receipt.' })
    Object.assign(duty, { writeAgentPromptLog: vi.fn() })
    const summarize = vi.spyOn(duty as unknown as {
      prepareContinuation(): Promise<AgentToolTranscriptMessage[]>
    }, 'prepareContinuation')
    const transcript: AgentToolTranscriptMessage[] = [{ role: 'user', content: 'Report release-42.' }]

    await duty['callAgentModel'](transcript, 'Required instructions. '.repeat(2_000), [], {
      isRecoveryAttempt: false, isCompletionReview: true, isContextRecoveryAttempt: true
    })

    expect(summarize).not.toHaveBeenCalled()
    expect(coreMocks.prompt).toHaveBeenCalledOnce()
    expect(coreMocks.prompt.mock.calls[0]![0]).toEqual(transcript)
    expect(coreMocks.prompt.mock.calls[0]![1]).toMatchObject({ reasoningEffort: 'medium' })
  })

  it('retains the prepared prompt estimate when an adapter reports no input usage', async () => {
    coreMocks.prompt.mockResolvedValueOnce({
      output: 'Done.',
      usedInputTokens: 0
    })
    const duty = new ReActLLMDuty({ input: 'Inspect the files.' })
    Object.assign(duty, { writeAgentPromptLog: vi.fn() })

    await duty['callAgentModel']([], 'Follow the request.', [], {
      isRecoveryAttempt: false
    })

    const preparedUsage = statuses()[0]?.contextUsage

    expect(preparedUsage?.contextUsedTokens).toBeGreaterThan(0)
    expect(preparedUsage?.contextUsageEstimated).toBe(true)
    expect(statuses().at(-1)?.contextUsage).toEqual(preparedUsage)
  })

  it('keeps latest prompt occupancy isolated per session and active model', async () => {
    vi.mocked(CONFIG_STATE.getModelState().getAgentTarget).mockRestore()
    coreMocks.prompt
      .mockResolvedValueOnce({ output: 'First answer.', usedInputTokens: 105_000 })
      .mockResolvedValueOnce({ output: 'Second answer.', usedInputTokens: 200_000 })
      .mockResolvedValueOnce({ output: 'Continued answer.', usedInputTokens: 42_000 })
    const firstContext = {
      sessionId: 'first-session',
      modelTarget: 'openai/gpt-6.1-sol'
    }
    const secondContext = {
      sessionId: 'second-session',
      modelTarget: 'minimax/MiniMax-M3'
    }
    const first = new ReActLLMDuty({ input: 'First request.' })
    const second = new ReActLLMDuty({ input: 'Second request.' })
    Object.assign(first, { writeAgentPromptLog: vi.fn() })
    Object.assign(second, { writeAgentPromptLog: vi.fn() })
    const callOptions = { isRecoveryAttempt: false }

    await Promise.all([
      runWithConversationSession(firstContext, () =>
        first['callAgentModel']([], 'Follow the first request.', [], callOptions)
      ),
      runWithConversationSession(secondContext, () =>
        second['callAgentModel']([], 'Follow the second request.', [], callOptions)
      )
    ])

    expect(statuses().find((status) => status.sessionId === firstContext.sessionId)
      ?.contextUsage?.contextUsageEstimated).toBe(true)
    expect(statuses().findLast((status) => status.sessionId === firstContext.sessionId)
      ?.contextUsage).toMatchObject({
      contextUsedTokens: 105_000,
      contextWindowTokens: 1_050_000,
      contextUsagePercent: 10,
      contextUsageEstimated: false,
      contextTarget: { provider: 'openai', model: 'gpt-6.1-sol' },
      contextTokenBreakdown: { system: expect.any(Number), tools: expect.any(Number) }
    })
    expect(statuses().findLast((status) => status.sessionId === secondContext.sessionId)
      ?.contextUsage).toMatchObject({
      contextUsedTokens: 200_000,
      contextWindowTokens: 1_000_000,
      contextUsagePercent: 20,
      contextUsageEstimated: false,
      contextTarget: { provider: 'minimax', model: 'MiniMax-M3' },
      contextTokenBreakdown: { system: expect.any(Number), tools: expect.any(Number) }
    })

    await runWithConversationSession(firstContext, () =>
      first['callAgentModel']([], 'Follow the compacted transcript.', [], callOptions)
    )

    expect(first['contextUsage']?.contextUsagePercent).toBe(4)
    expect(first['totalInputTokens']).toBe(147_000)
    expect(second['contextUsage']?.contextUsagePercent).toBe(20)
    expect(coreMocks.prompt).toHaveBeenCalledTimes(3)
  })

  it.each(['reasoning', 'text', 'tool', 'high effort'] as const)('diagnoses sustained reasoning only before actionable output (%s)', async (kind) => {
    const warning = vi.mocked(LogHelper.warning)
    const runChatCompletion = vi.fn(async (_history, params: CompletionParams) => {
      params.onReasoningToken?.('Checking.')
      if (kind === 'text') params.onToken?.('Progress.')
      if (kind === 'tool') params.onStreamEvent?.({ type: 'tool-input-start' })
      await vi.advanceTimersByTimeAsync(14_999)
      params.onReasoningToken?.('Still checking.')
      expect(warning).not.toHaveBeenCalledWith(expect.stringContaining('reasoning without actionable output'))
      await vi.advanceTimersByTimeAsync(1)
      params.onReasoningToken?.('One more check.')
      await vi.advanceTimersByTimeAsync(1_000)
      params.onReasoningToken?.('Ready.')
      expect(params.signal?.aborted).toBe(false)
      params.onToken?.('Done.')
      params.onStreamEvent?.({ type: 'finish' })
      return { data: { choices: [{ message: { content: 'Done.' }, finish_reason: 'stop' }] } }
    })
    const params: CompletionParams = {
      dutyType: LLMDuties.ReAct, systemPrompt: '', shouldStream: true,
      reasoningEffort: kind === 'high effort' ? 'high' : 'low'
    }
    prepareCompletionRequest(params, LLMProviders.DeepSeek, {
      provider: LLMProviders.DeepSeek, model: 'deepseek-flash', label: 'DeepSeek',
      isEnabled: true, isLocal: false, isResolved: true
    })
    await runWithTurnTiming('reasoning-test', null, async () => {
      const result = await runCompletionAttempt(
        { modelName: 'deepseek-flash', runChatCompletion }, LLMProviders.DeepSeek,
        'Check.', params, 'reasoning-test', vi.fn(), vi.fn()
      )

      expect(result?.output).toBe('Done.')
      const inference = getTurnTimings().find((timing) => timing.kind === 'inference')
      expect(inference?.prolongedReasoningMs).toBe(kind === 'reasoning' ? 16_000 : undefined)
    })
    expect(runChatCompletion).toHaveBeenCalledOnce()
    expect(warning.mock.calls.filter(([line]) => String(line).includes('reasoning without actionable output')))
      .toHaveLength(kind === 'reasoning' ? 1 : 0)
  })

  it.each([false, true])('bounds DeepSeek length recovery when the retry is truncated=%s', async (truncated) => {
    vi.useRealTimers()
    const model = 'deepseek-flash'
    const target = {
      provider: LLMProviders.DeepSeek, model, label: 'DeepSeek',
      isEnabled: true, isLocal: false, isResolved: true, accountCredentials: { api_key: 'fixture-key' }
    }
    vi.spyOn(CONFIG_STATE.getModelState(), 'getAgentTarget').mockReturnValue({ provider: target.provider, model })
    vi.spyOn(CONFIG_STATE.getModelSettingsState(), 'getSettings').mockReturnValue({
      reasoning: 'low', speed: 'auto'
    })
    vi.spyOn(LogHelper, 'timeEnd').mockImplementation(() => {})
    const provider = new DeepSeekLLMProvider(target)
    const fetch = vi.fn().mockImplementation(async () => {
      const capped = fetch.mock.calls.length === 1 || truncated
      const events = [
        { type: 'message_start', message: { id: 'msg', type: 'message', role: 'assistant', model,
          content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: capped
          ? { type: 'thinking', thinking: '' } : { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: capped
          ? { type: 'thinking_delta', thinking: 'Unfinished.' } : { type: 'text_delta', text: 'Done.' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: capped ? 'max_tokens' : 'end_turn', stop_sequence: null },
          usage: { output_tokens: 20 } },
        { type: 'message_stop' }
      ]
      const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
    })
    vi.stubGlobal('fetch', fetch)
    coreMocks.prompt.mockImplementation((history, params: CompletionParams) => {
      prepareCompletionRequest(params, target.provider, target)
      return runCompletionAttempt(provider, target.provider, history, params, 'length-test',
        (retryParams) => coreMocks.prompt(history, retryParams), vi.fn())
    })
    const duty = new ReActLLMDuty({ input: 'Check the window.' })
    Object.assign(duty, { writeAgentPromptLog: vi.fn() })
    const executeFunction = vi.fn()
    try {
      const result = await runAgentLoop({
        transcript: [{ role: 'user', content: 'Check the window.' }],
        catalog: createCatalog(), executeFunction, loadAgentSkill: async () => null,
        callModel: (messages, tools, options) => duty['callAgentModel'](
          messages, 'Follow the request.', tools, options
        )
      })

      const bodies = fetch.mock.calls.map(([, request]) => JSON.parse(request.body))
      expect(bodies.map((body) => body.max_tokens)).toEqual([8_192, 16_384])
      expect(bodies.map((body) => body.output_config.effort)).toEqual(['low', 'low'])
      expect(JSON.stringify(bodies[1].messages)).not.toContain('Unfinished.')
      expect(executeFunction).not.toHaveBeenCalled()
      expect(result.intent).toBe(truncated ? 'error' : 'answer')
      if (!truncated) expect(result.answer).toBe('Done.')
    } finally {
      provider.dispose()
      vi.unstubAllGlobals()
    }
  })

  it.each([
    { focus: 'desktop', configured: 'high', expected: 'low' },
    { focus: 'desktop', configured: 'none', expected: 'none' },
    { focus: 'browser', configured: 'high', expected: 'low' },
    { focus: 'browser', configured: 'none', expected: 'none' }
  ] as const)('respects $configured reasoning during $focus focus and recovery', async ({ focus, configured, expected }) => {
    vi.spyOn(CONFIG_STATE.getModelState(), 'getAgentTarget').mockReturnValue({
      provider: LLMProviders.DeepSeek, model: 'deepseek-flash'
    })
    vi.spyOn(CONFIG_STATE.getModelSettingsState(), 'getSettings').mockReturnValue({
      reasoning: configured, speed: 'auto'
    })
    coreMocks.prompt.mockResolvedValue({ output: 'Done.' })
    const duty = new ReActLLMDuty({ input: 'Check the window.' })
    Object.assign(duty, { writeAgentPromptLog: vi.fn() })

    for (const restoreReasoning of [false, true]) {
      await duty['callAgentModel']([], 'Check the window.', [], {
        isRecoveryAttempt: false, interactionFocus: focus
      }, {
        originalInput: 'Check the window.', trackedSteps: [], loadedToolkitIds: [], activeSkillId: null,
        executionHistory: [{
          function: focus === 'desktop' ? 'computer_use.cua.click' : 'browser_use.browser-use.act', status: 'success', observation: '{}',
          desktopConvergence: { targetKey: 'window', restoreReasoning }
        }]
      })
    }

    expect(coreMocks.prompt.mock.calls.map(([, params]) => params.reasoningEffort))
      .toEqual([expected, configured])
  })

  it('uses automatic reasoning off only for successful, grounded desktop decisions', async () => {
    vi.spyOn(CONFIG_STATE.getModelState(), 'getAgentTarget').mockReturnValue({
      provider: LLMProviders.OpenAI, model: 'gpt-6.1-terra'
    })
    vi.spyOn(CONFIG_STATE.getModelSettingsState(), 'getSettings').mockReturnValue({
      reasoning: 'auto', speed: 'fast'
    })
    coreMocks.prompt.mockResolvedValue({ output: 'Done.' })
    const duty = new ReActLLMDuty({ input: 'Check the window.' })
    Object.assign(duty, { writeAgentPromptLog: vi.fn() })

    for (const [controls, status, restoreReasoning] of [
      [true, 'success', false], [false, 'success', false], [true, 'error', false], [true, 'success', true]
    ] as const) {
      await duty['callAgentModel']([], 'Check the window.', [], {
        isRecoveryAttempt: false, interactionFocus: 'desktop', hasDesktopControls: controls
      }, {
        originalInput: 'Check the window.', trackedSteps: [], loadedToolkitIds: [], activeSkillId: null,
        executionHistory: [{
          function: 'computer_use.cua.observe', status, observation: '{}',
          desktopConvergence: { targetKey: 'window', restoreReasoning }
        }]
      })
    }

    expect(coreMocks.prompt.mock.calls.map(([, params]) => params.reasoningEffort))
      .toEqual(['none', 'low', 'low', 'medium'])
  })

  it.each([
    {
      provider: LLMProviders.OpenAI,
      model: 'gpt-6.1-sol',
      taskReasoning: 'high',
      reviewEffort: 'low'
    },
    {
      provider: LLMProviders.Anthropic,
      model: 'claude-opus-5-5',
      taskReasoning: 'high',
      reviewEffort: 'low'
    },
    {
      provider: LLMProviders.Anthropic,
      model: 'claude-opus-5-5',
      taskReasoning: 'on',
      reviewEffort: 'low'
    },
    {
      provider: LLMProviders.Anthropic,
      model: 'claude-opus-5-5',
      taskReasoning: 'auto',
      reviewEffort: 'low'
    },
    {
      provider: LLMProviders.OpenAI,
      model: 'gpt-6.1-sol',
      taskReasoning: 'on',
      reviewEffort: 'low'
    },
    {
      provider: LLMProviders.DeepSeek,
      model: 'deepseek-flash',
      taskReasoning: 'high',
      reviewEffort: 'none',
      inspectionEffort: 'low'
    },
    {
      provider: LLMProviders.OpenRouter,
      model: 'meta/muse-ember',
      taskReasoning: 'high',
      reviewEffort: 'minimal',
      inspectionEffort: 'low'
    },
    {
      provider: LLMProviders.OpenRouter,
      model: 'z-ai/glm-5.1',
      taskReasoning: 'on',
      reviewEffort: 'none',
      inspectionEffort: undefined
    },
    {
      provider: LLMProviders.OpenAI,
      model: 'uncatalogued-model',
      taskReasoning: 'high',
      reviewEffort: 'high'
    }
  ] as const)(
    'uses the lightest supported review effort with $taskReasoning task reasoning for $provider/$model', async (testCase) => {
      const { provider, model, taskReasoning, reviewEffort } = testCase
      const inspectionEffort = 'inspectionEffort' in testCase
        ? testCase.inspectionEffort
        : reviewEffort

      vi.spyOn(CONFIG_STATE.getModelState(), 'getAgentTarget').mockReturnValue({
        provider, model
      })
      vi.spyOn(CONFIG_STATE.getModelSettingsState(), 'getSettings').mockReturnValue({
        reasoning: taskReasoning, speed: 'fast'
      })
      coreMocks.prompt.mockImplementation(async (_messages, params) => {
        prepareCompletionRequest(
          params,
          provider,
          CONFIG_STATE.getModelState().getAgentTarget()
        )

        return { output: 'Done.' }
      })
      const duty = new ReActLLMDuty({ input: 'Answer the question.' })
      Object.assign(duty, { writeAgentPromptLog: vi.fn() })

      for (const phase of ['task', 'review', 'inspection']) {
        await duty['callAgentModel']([], 'Follow the request.', [], {
          isRecoveryAttempt: false,
          isCompletionReview: phase === 'review',
          isImageInspection: phase === 'inspection'
        })
      }

      const taskParams = coreMocks.prompt.mock.calls[0]![1]
      const reviewParams = coreMocks.prompt.mock.calls[1]![1]
      expect(taskParams.reasoningEffort).toBe(
        taskReasoning === 'on' ? undefined : taskReasoning === 'auto' ? 'medium' : 'high'
      )
      expect(reviewParams.reasoningEffort).toBe(reviewEffort)
      expect(coreMocks.prompt.mock.calls[2]![1].reasoningEffort).toBe(inspectionEffort)
      expect(reviewParams.reasoningUseDefaultEffort).toBe(
        reviewEffort === undefined ? true : undefined
      )
      expect(taskParams.serviceTier).toBe('priority')
      expect(reviewParams.serviceTier).toBe('priority')
      expect(reviewParams.toolChoice).toBe('none')
      expect(Boolean(reviewParams.disableThinking)).toBe(reviewEffort === 'none')
      expect(Boolean(reviewParams.data)).toBe(
        provider === LLMProviders.OpenAI && model !== 'uncatalogued-model'
      )
      if (provider === LLMProviders.Anthropic) {
        expect(reviewParams.reasoningEffortBaseline).toBe(
          taskReasoning === 'auto' ? 'medium' : taskReasoning
        )
      }
    }
  )

  it.each([
    { provider: LLMProviders.OpenAI, model: 'gpt-6.1-sol', levels: undefined, reviewEffort: 'low' },
    { provider: LLMProviders.LlamaCPP, model: 'local.gguf', levels: ['medium', 'xhigh'], reviewEffort: 'medium' }
  ])('resumes task reasoning when $provider review requests more work', async ({ provider, model, levels, reviewEffort }) => {
    vi.spyOn(CONFIG_STATE.getModelState(), 'getAgentTarget').mockReturnValue({ provider, model })
    vi.spyOn(CONFIG_STATE.getModelSettingsState(), 'getSettings').mockReturnValue({
      reasoning: 'xhigh', speed: 'auto'
    })
    coreMocks.getAgentNativeModelCapabilities.mockResolvedValue({
      contextWindowTokens: 32_768,
      ...(levels ? { reasoningEffortLevels: levels } : {})
    })
    coreMocks.prompt
      .mockResolvedValueOnce({ output: 'I have the receipt.' })
      .mockResolvedValueOnce({ output: '{"status":"continue","reason":"Check the order number."}' })
      .mockResolvedValueOnce({ output: 'Receipt release-42 matches order 17.' })
      .mockResolvedValueOnce({ output: '{"status":"complete","reason":"The order matches."}' })
    const duty = new ReActLLMDuty({ input: 'Check the receipt for order 17.' })
    Object.assign(duty, { writeAgentPromptLog: vi.fn() })

    try {
      const result = await runLongAgentTurn({
        transcript: [{ role: 'user', content: 'Check the receipt for order 17.' }],
        catalog: createCatalog(),
        initialExecutionHistory: [{
          function: callable.qualifiedName, status: 'success', observation: 'Receipt release-42, order 17.'
        }],
        callModel: (messages, tools, options) =>
          duty['callAgentModel'](messages, AGENT_SYSTEM_PROMPT, tools, options),
        executeFunction: vi.fn(),
        loadAgentSkill: async () => null
      })

      expect(result).toMatchObject({ answer: 'Receipt release-42 matches order 17.', intent: 'answer' })
      expect(coreMocks.prompt.mock.calls.map(([, params]) => params.reasoningEffort)).toEqual([
        'xhigh', reviewEffort, 'xhigh', reviewEffort
      ])
    } finally {
      coreMocks.getAgentNativeModelCapabilities.mockResolvedValue({})
    }
  })

  it.each([0, 1])('uses low reasoning and disables tools for clarification review with %i operational turns', async (maxIterations) => {
    vi.spyOn(CONFIG_STATE.getModelState(), 'getAgentTarget').mockReturnValue({
      provider: LLMProviders.OpenAI, model: 'gpt-6.1-sol'
    })
    vi.spyOn(CONFIG_STATE.getModelSettingsState(), 'getSettings').mockReturnValue({
      reasoning: 'high', speed: 'fast'
    })
    coreMocks.prompt
      .mockResolvedValueOnce({
        output: '',
        toolCalls: [toolCall('choose-recipient', AGENT_CLARIFICATION_TOOL_NAME, {
          question: 'Which recipient should I use?'
        })]
      })
      .mockResolvedValueOnce({ output: JSON.stringify({
        status: 'complete', reason: 'The owner must choose the recipient.'
      }) })
    const duty = new ReActLLMDuty({ input: 'Send the document.' })
    Object.assign(duty, { writeAgentPromptLog: vi.fn() })

    const result = await runAgentLoopWithCompletionReview({
      transcript: [{ role: 'user', content: 'Send the document.' }],
      catalog: createCatalog(),
      maxIterations,
      callModel: (messages, tools, options) =>
        duty['callAgentModel'](messages, AGENT_SYSTEM_PROMPT, tools, options),
      executeFunction: vi.fn(),
      loadAgentSkill: async () => null
    })

    expect(result.intent).toBe('clarification')
    expect(coreMocks.prompt).toHaveBeenCalledTimes(2)
    expect(coreMocks.prompt.mock.calls[0]?.[1].reasoningEffort).toBe('high')
    expect(coreMocks.prompt.mock.calls[1]?.[1]).toMatchObject({
      reasoningEffort: 'low',
      toolChoice: 'none',
      disableContextCompaction: true
    })
  })

  it.each([false, true])('accounts for complete model requests independently of visible thinking (%s)', (withThinking) => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(2_500)
    const duty = new ReActLLMDuty({ input: 'Look up the result.' })
    Object.assign(duty, {
      hasFinalizedAnswer: true, executionStartedAt: 1_000,
      lastExecutionHistory: [{
        function: 'test.lookup.run', status: 'success', observation: 'Found it.',
        startedAt: 5_000, durationMs: 5_000
      }]
    })
    duty['observeCompletionMetrics']({ phase: 'agent', completionStartedAt: 1_000, completedAt: 5_000 })
    duty['observeCompletionMetrics']({ phase: 'final_answer', completionStartedAt: 10_000, completedAt: 12_000 })
    if (withThinking) {
      duty['responseTraceCollector'].recordReasoning('thought', 'Checking the request.', 'agent')
      duty['responseTraceCollector'].recordInference({
        attemptId: 'thinking', startedAt: 2_000, elapsedMs: 1_000, phase: 'agent',
        provider: LLMProviders.OpenAI, duty: LLMDuties.ReAct, transport: 'http',
        outcome: 'completed', inferenceTimeoutMs: 10_000, streamIdleTimeoutMs: 10_000,
        providerEventCount: 1, providerCompleted: true, lastEvent: 'finish'
      })
    }
    now.mockReturnValue(12_000)
    expect(duty['makeDutyResult']('Done.').data?.['llmMetrics']).toMatchObject({
      durationMs: 11_000,
      otherProcessingDurationMs: 0
    })
  })

  it('reports review time and retries even when an earlier review fails', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    vi.spyOn(CONFIG_STATE.getModelState(), 'getAgentTarget').mockReturnValue({
      provider: LLMProviders.Anthropic, model: 'claude-opus-5-5'
    })
    const duty = new ReActLLMDuty({ input: 'Check the result.' })
    Object.assign(duty, {
      writeAgentPromptLog: vi.fn(), hasFinalizedAnswer: true, executionStartedAt: 1_000
    })
    coreMocks.prompt
      .mockImplementationOnce(async (_messages, params) => {
        expect(params.data).toBeUndefined()
        now.mockReturnValue(1_200)
        throw new Error('Connection interrupted')
      })
      .mockImplementationOnce(async (_messages, params) => {
        expect(params.data).toMatchObject({
          required: ['reason', 'status', 'out_of_scope_steps'],
          additionalProperties: false
        })
        for (const attemptId of ['retry-first', 'retry-second']) {
          params.onAttempt({ attemptId, outcome: 'started' })
          params.onAttempt({ attemptId, outcome: 'completed' })
        }
        now.mockReturnValue(1_500)

        return { output: { status: 'complete', reason: 'Verified.', out_of_scope_steps: [] } }
      })

    await expect(duty['callAgentModel']([], 'Check evidence.', [], {
      isRecoveryAttempt: false, isCompletionReview: true
    })).rejects.toThrow('Connection interrupted')
    await duty['callAgentModel']([], 'Check evidence.', [], {
      isRecoveryAttempt: false, isCompletionReview: true, isCompletionReviewRetry: true
    })

    expect(duty['makeDutyResult']('Done.').data?.['llmMetrics']).toMatchObject({
      reviewCount: 1, reviewRetryCount: 2, reviewDurationMs: 500, durationMs: 500,
      otherProcessingDurationMs: 0
    })
    now.mockReturnValue(2_500)
    expect(duty['makeDutyResult']('Done.').data?.['llmMetrics']).toMatchObject({
      durationMs: 1_500, otherProcessingDurationMs: 1_000
    })
    expect(duty['responseTraceCollector'].snapshot({}).inferences).toEqual([
      expect.objectContaining({ attemptId: 'retry-first', phase: 'review' }),
      expect.objectContaining({ attemptId: 'retry-second', phase: 'review' })
    ])
  })

  it.each([false, true])('reports observed stream activity without adding chat history (review=%s)', async (review) => {
    let finish!: (result: { output: string }) => void
    let params!: CompletionParams
    coreMocks.prompt.mockImplementationOnce((_messages, input) => {
      params = input
      return new Promise((resolve) => {
        finish = resolve
      })
    })
    const duty = new ReActLLMDuty({ input: 'Inspect the files.' })
    Object.assign(duty, { writeAgentPromptLog: vi.fn() })
    const pending = duty['callAgentModel']([], 'Follow the request.', [], {
      isRecoveryAttempt: false, isCompletionReview: review
    })

    try {
      expect(params.toolChoice).toBe(review ? 'none' : 'auto')
      expect(params.disableContextCompaction).toBe(review)
      expect(params.systemPrompt).toBe('Follow the request.')
      expect(statuses().at(-1)?.state).toBe(review ? ModelResponseState.Reviewing : ModelResponseState.Waiting)
      params.onStreamEvent?.({ type: 'stream-open' })
      params.onStreamEvent?.({ type: 'reasoning-start' })
      await vi.advanceTimersByTimeAsync(AGENT_TOOL_CALL_DIAGNOSIS_DELAY_MS)
      expect(statuses().map((status) => status.state)).toEqual(review
        ? [ModelResponseState.Reviewing, ModelResponseState.Reviewing, ModelResponseState.Reviewing]
        : [ModelResponseState.Waiting, ModelResponseState.Connected, ModelResponseState.Reasoning]
      )
      expect(duty['responseTraceCollector'].snapshot({}).progressMessages).toBeUndefined()
      expect(coreMocks.emitAnswerToChatClients.mock.calls.some(([payload]) =>
        payload.historyMode === 'system_widget'
      )).toBe(false)
      expect(LogHelper.warning).toHaveBeenCalledWith(
        expect.stringContaining('approximate input tokens=')
      )
      expect(coreMocks.prompt).toHaveBeenCalledOnce()
    } finally {
      finish({ output: 'Done.' })
      await pending
    }
    expect(statuses().at(-1)?.state).toBe(ModelResponseState.Completed)
    expect(new Set(statuses().map((status) => status.requestId)).size).toBe(1)
  })

  it.each(['text', 'tool-input', 'internal-tool', 'completed', 'failed', 'canceled', 'owner-update'])(
    'clears model waiting on %s and ignores late stream events', async (state) => {
      let finish!: (result: { output: string }) => void
      let fail!: (error: Error) => void
      let params!: CompletionParams
      coreMocks.prompt.mockImplementationOnce((_messages, input) => {
        params = input
        return new Promise((resolve, reject) => {
          finish = resolve
          fail = reject
        })
      })
      const controller = new AbortController()
      const manager = new ConversationSessionManager()
      const turn = manager.openAgentTurn('model-status')
      const receipts: Array<Promise<boolean>> = []
      const duty = new ReActLLMDuty({ input: 'Inspect files.', signal: controller.signal })
      Object.assign(duty, {
        writeAgentPromptLog: vi.fn(),
        getOwnerMessageSignal: turn.getOwnerMessageSignal,
        agentTurnSignal: turn.signal
      })
      const pending = duty['callAgentModel']([], 'Follow the request.', [], {
        isRecoveryAttempt: false
      }).then(() => null, (error) => error)
      try {
        if (state === 'text') {
          params.onToken?.('Found the files.')
        } else if (state === 'tool-input') {
          params.onStreamEvent?.({ type: 'tool-input-start' })
        } else if (state === 'internal-tool') {
          params.onToolCall?.(toolCall('plan', AGENT_PLAN_TOOL_NAME, {}))
        } else if (state === 'completed') {
          finish({ output: 'Done.' })
          await pending
        } else if (state === 'failed') {
          fail(new Error('Provider failed.'))
          await pending
        } else if (state === 'owner-update') {
          receipts.push(manager.queueAgentMessage('model-status', async () => ({
            role: 'user', content: 'Stop the current task.'
          }))!)
          expect(params.cancellationSignal?.aborted).toBe(true)
        } else {
          controller.abort(new Error('Owner canceled.'))
        }
        expect(statuses().at(-1)?.state).toBe(ModelResponseState.Completed)
        const count = statuses().length
        params.onStreamEvent?.({ type: 'reasoning-start' })
        await vi.advanceTimersByTimeAsync(AGENT_TOOL_CALL_WAIT_NOTICE_DELAY_MS)
        expect(statuses()).toHaveLength(count)
      } finally {
        finish({ output: 'Done.' })
        const error = await pending
        if (state === 'canceled') {
          expect(error).toBe(controller.signal.reason)
        }
        if (state === 'owner-update') {
          expect(error).toBe(turn.getOwnerMessageSignal().reason)
        }
        turn.close()
        expect(await Promise.all(receipts)).toEqual(state === 'owner-update' ? [false] : [])
      }
    }
  )

  it('reports retries without resetting the total elapsed time', async () => {
    let finish!: (result: { output: string }) => void
    let params!: CompletionParams
    coreMocks.prompt.mockImplementationOnce((_messages, input) => {
      params = input
      return new Promise((resolve) => {
        finish = resolve
      })
    })
    const duty = new ReActLLMDuty({ input: 'Inspect files.' })
    Object.assign(duty, { writeAgentPromptLog: vi.fn() })
    const pending = duty['callAgentModel']([], 'Follow the request.', [], {
      isRecoveryAttempt: false
    })
    const attempt = {
      attemptId: 'attempt-1', startedAt: Date.now(), provider: LLMProviders.OpenAI,
      duty: LLMDuties.ReAct, transport: 'http' as const, outcome: 'started',
      elapsedMs: 0, inferenceTimeoutMs: 120_000, streamIdleTimeoutMs: 30_000,
      lastEvent: 'dispatched'
    }
    const startedAt = Date.now()
    try {
      expect(params.retryInterruptedResponse).toBe(true)
      params.onToken?.('Unfinished draft')
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        await params.onConnectionRetry?.({
          attempt, maxRetries: 5, delayMs: (attempt - 1) * 5_000,
          failureMessage: 'My connection to OpenAI stopped responding.'
        })
        expect(coreMocks.emitAnswerToChatClients).toHaveBeenCalledWith(expect.objectContaining({
          answer: expect.stringContaining(attempt === 1
            ? 'My connection to OpenAI stopped responding. I am reconnecting and retrying (1/5).'
            : `My connection to OpenAI stopped responding. I will reconnect and retry (${attempt}/5) in ${(attempt - 1) * 5} seconds.`),
          historyMode: 'system_widget'
        }))
      }
      expect(coreMocks.emitToChatClients).toHaveBeenCalledWith('llm-token', expect.objectContaining({
        token: '', reset: true
      }), { sessionId: expect.any(String) })
      params.onAttempt?.(attempt)
      params.onStreamEvent?.({ type: 'tool-input-start' })
      params.onAttempt?.({ ...attempt, outcome: 'failed', failureKind: CompletionFailureKind.Timeout })
      expect(statuses().at(-1)).toMatchObject({
        state: ModelResponseState.Retrying, retryReason: CompletionFailureKind.Timeout
      })
      await vi.advanceTimersByTimeAsync(1_000)
      params.onAttempt?.({ ...attempt, attemptId: 'attempt-2', startedAt: Date.now() })
      expect(statuses().at(-1)).toMatchObject({
        state: ModelResponseState.Waiting, startedAt, attempt: 2,
        deadlineAt: Date.now() + AGENT_MODEL_RESPONSE_TIMEOUT_MS,
        retryReason: CompletionFailureKind.Timeout, lastActivityAt: null
      })
      params.onStreamEvent?.({ type: 'stream-open' })
      expect(statuses().at(-1)?.state).toBe(ModelResponseState.Connected)
      expect(statuses().at(-1)?.lastActivityAt).toBe(Date.now())
    } finally {
      finish({ output: 'Done.' })
      await pending
    }
  })

  it.each(['text', 'reasoning', 'tool-input'])(
    'warns only when %s progress stops, independently of transport heartbeats',
    async (output) => {
      let params!: CompletionParams
      let finish!: (result: { output: string }) => void
      coreMocks.prompt.mockImplementationOnce((_messages, input) => {
        params = input

        return new Promise((resolve) => {
          finish = resolve
        })
      })
      const duty = new ReActLLMDuty({ input: 'Inspect the files.' })
      Object.assign(duty, { writeAgentPromptLog: vi.fn() })
      const pending = duty['callAgentModel']([], 'Follow the request.', [], {
        isRecoveryAttempt: false
      })

      try {
        for (let chunk = 0; chunk < 4; chunk += 1) {
          await vi.advanceTimersByTimeAsync(15_000)
          if (output === 'text') {
            params.onToken?.('Generated content.')
          } else if (output === 'reasoning') {
            params.onReasoningToken?.('Checking the files.')
          } else {
            params.onStreamEvent?.({ type: 'tool-input-delta' })
          }
        }

        expect(LogHelper.warning).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(AGENT_TOOL_CALL_WAIT_NOTICE_DELAY_MS - 1)
        params.onToken?.('')
        params.onStreamEvent?.({ type: 'transport-activity', transport: 'http' })
        expect(LogHelper.warning).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(1)
        expect(LogHelper.warning).toHaveBeenCalledWith(
          `callAgentModel: no model progress for ${AGENT_TOOL_CALL_WAIT_NOTICE_DELAY_MS}ms`
        )
        await vi.advanceTimersByTimeAsync(
          AGENT_TOOL_CALL_DIAGNOSIS_DELAY_MS - AGENT_TOOL_CALL_WAIT_NOTICE_DELAY_MS
        )
        expect(LogHelper.warning).toHaveBeenCalledWith(
          expect.stringContaining('Model progress stalled')
        )

        params.onToken?.('Done.')
        params.onStreamEvent?.({ type: 'finish' })
        vi.mocked(LogHelper.warning).mockClear()
        await vi.advanceTimersByTimeAsync(AGENT_TOOL_CALL_DIAGNOSIS_DELAY_MS)
        expect(LogHelper.warning).not.toHaveBeenCalled()
      } finally {
        finish({ output: 'Done.' })
        await pending
      }

      expect(vi.getTimerCount()).toBe(0)
    }
  )

  it.each(['text', 'reasoning', 'tool-input', 'review', 'compaction', 'prompt processing'])(
    'allows productive %s beyond the initial response deadline', async (output) => {
      let params!: CompletionParams
      let finish!: (result: { output: string }) => void
      coreMocks.prompt.mockImplementationOnce((_messages, input) => {
        params = input
        return new Promise((resolve) => {
          finish = resolve
        })
      })
      const duty = new ReActLLMDuty({ input: 'Build the deliverable.' })
      Object.assign(duty, { writeAgentPromptLog: vi.fn() })
      const pending = duty['callAgentModel']([], 'Follow the request.', [], {
        isRecoveryAttempt: false,
        isCompletionReview: output === 'review'
      })

      try {
        for (
          let elapsed = 0;
          elapsed < AGENT_MODEL_RESPONSE_TIMEOUT_MS + 60_000;
          elapsed += 20_000
        ) {
          await vi.advanceTimersByTimeAsync(20_000)
          if (output === 'compaction') {
            if (elapsed === 60_000) {
              params.onStreamEvent?.({ type: 'compaction-start' })
            } else if (elapsed === 140_000) {
              params.onStreamEvent?.({ type: 'compaction-end' })
            }
          } else if (output === 'tool-input') {
            params.onStreamEvent?.({ type: 'tool-input-delta' })
          } else if (output === 'reasoning') {
            params.onReasoningToken?.('Planning the next step.')
          } else if (output === 'prompt processing') {
            params.onStreamEvent?.({ type: 'prompt-processing-progress' })
          } else {
            params.onToken?.('Generated content.')
          }
        }

        expect(params.cancellationSignal?.aborted).toBe(false)
        expect(coreMocks.prompt).toHaveBeenCalledOnce()
        if (output === 'review') {
          expect(coreMocks.emitAnswerToChatClients).not.toHaveBeenCalled()
        }
      } finally {
        finish({ output: 'Done.' })
        await pending
      }
      expect(vi.getTimerCount()).toBe(0)
    }
  )

  it.each(['generation', 'prompt processing'])('caps productive %s and ignores output after cancellation', async (output) => {
    let params!: CompletionParams
    let finish!: (result: { output: string }) => void
    coreMocks.prompt.mockImplementationOnce((_messages, input: CompletionParams) => {
      params = input
      return new Promise((resolve, reject) => {
        finish = resolve
        input.cancellationSignal?.addEventListener('abort', () => {
          reject(input.cancellationSignal?.reason)
        }, { once: true })
      })
    })
    const duty = new ReActLLMDuty({ input: 'Build the deliverable.' })
    Object.assign(duty, { writeAgentPromptLog: vi.fn() })
    const pending = duty['callAgentModel']([], 'Follow the request.', [], {
      isRecoveryAttempt: false
    }).then(() => null, (error) => error)

    for (
      let elapsed = 0;
      elapsed < AGENT_MODEL_RESPONSE_MAX_DURATION_MS;
      elapsed += 20_000
    ) {
      if (output === 'generation') {
        params.onToken?.('Generated content.')
      } else {
        params.onStreamEvent?.({ type: 'prompt-processing-progress' })
      }
      await vi.advanceTimersByTimeAsync(20_000)
    }

    expect(await pending).toBeInstanceOf(AgentModelResponseTimeoutError)
    const count = coreMocks.emitAnswerToChatClients.mock.calls.length
    params.onToken?.('Late output')
    params.onReasoningToken?.('Late reasoning')
    params.onStreamEvent?.({ type: 'transport-activity' })
    finish({ output: 'Late result' })
    expect(coreMocks.emitAnswerToChatClients).toHaveBeenCalledTimes(count)
    expect(coreMocks.prompt).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['reasoning', 'text', 'tool input'])('continues through growing context after a %s stall and completes review', async (output) => {
    vi.spyOn(LogHelper, 'timeEnd').mockImplementation(() => {})
    vi.spyOn(CONFIG_STATE.getModelSettingsState(), 'getSettings').mockReturnValue({
      reasoning: 'high', speed: 'fast'
    })
    const attempts: { params: CompletionParams, prompt: string }[] = []
    const sourceCount = 10
    const stalledAttempts = output === 'reasoning' ? 2 : 1
    let requestedSources = 0
    const runChatCompletion = vi.fn((history, params: CompletionParams) => {
      attempts.push({ params, prompt: JSON.stringify(history) })
      if (attempts.length <= stalledAttempts) {
        if (output === 'reasoning') {
          params.onStreamEvent?.({ type: 'reasoning-start' })
          params.onReasoningToken?.('Checking saved evidence.')
          params.onStreamEvent?.({ type: 'reasoning-end' })
        } else if (output === 'text') {
          params.onToken?.('Unfinished receipt draft.')
        } else {
          params.onStreamEvent?.({ type: 'tool-input-delta' })
          params.onToolCall?.({
            id: 'unfinished', type: 'function',
            function: { name: CALLABLE_TOOL_NAME, arguments: '{' }
          })
        }

        return new Promise((_resolve, reject) => {
          params.signal?.addEventListener('abort', () => reject(params.signal?.reason), { once: true })
        })
      }

      const content = params.usagePurpose === InferencePurpose.ContextCompaction
        ? 'The saved receipt is release-42. Completed source lookups are verified; report the verified receipt.'
        : params.toolChoice === 'none'
          ? JSON.stringify({ status: 'complete', reason: 'The saved receipt is reported.' })
          : 'The saved receipt is release-42.'
      params.onToken?.(content)
      params.onStreamEvent?.({ type: 'finish' })
      const inspectSource = params.usagePurpose !== InferencePurpose.ContextCompaction &&
        params.toolChoice !== 'none' && requestedSources < sourceCount
      if (inspectSource) {
        requestedSources += 1
      }
      return Promise.resolve({ data: { choices: [{
        message: {
          content,
          ...(inspectSource ? { tool_calls: [
            toolCall(`inspect-${requestedSources}`, CALLABLE_TOOL_NAME, { query: `source-${requestedSources}` })
          ] } : {})
        },
        finish_reason: 'stop'
      }] } })
    })
    coreMocks.prompt.mockImplementation((history, params) => runCompletionAttempt(
      { modelName: 'test-model', runChatCompletion }, LLMProviders.OpenAI, history,
      { ...params, data: params.data ?? null, remoteProviderErrorRetries: params.remoteProviderErrorRetries ?? 3 } as PreparedCompletionParams,
      'recovery-test', (retryParams) => coreMocks.prompt(history, retryParams), vi.fn()
    ))
    const transcript: AgentToolTranscriptMessage[] = [
      { role: 'user', content: 'Report the saved receipt.' }
    ]
    for (let index = 0; index < 24; index += 1) {
      transcript.push(
        { role: 'assistant', content: '', toolCalls: [toolCall(`history-${index}`, CALLABLE_TOOL_NAME, { query: `source-${index}` })] },
        { role: 'tool', toolCallId: `history-${index}`, toolName: CALLABLE_TOOL_NAME, content: `Historical evidence ${index}: ${'details '.repeat(300)}` }
      )
    }
    transcript.push(
      { role: 'assistant', content: '', toolCalls: [toolCall('saved', CALLABLE_TOOL_NAME, { query: 'release' })] },
      { role: 'tool', toolCallId: 'saved', toolName: CALLABLE_TOOL_NAME, content: 'Receipt saved: release-42.' }
    )
    const executionHistory = [{
      function: callable.qualifiedName, status: 'success', observation: 'Receipt saved: release-42.'
    }]
    const duty = new ReActLLMDuty({ input: 'Report the saved receipt.' })
    Object.assign(duty, { writeAgentPromptLog: vi.fn() })
    const executeFunction = vi.fn(async (_callable, toolInput) => ({
      execution: {
        function: callable.qualifiedName, status: 'success',
        observation: `Verified source: ${'x'.repeat(30_000)}`,
        requestedToolInput: JSON.stringify(toolInput)
      }
    }))
    const pending = runLongAgentTurn({
      transcript, catalog: createCatalog(), initialExecutionHistory: executionHistory,
      executeFunction, loadAgentSkill: async () => null,
      callModel: (messages, tools, options, state) => duty['callAgentModel'](
        messages, 'Follow the request.', tools, options, {
          originalInput: 'Report the saved receipt.',
          trackedSteps: state.trackedSteps, executionHistory: state.executionHistory,
          loadedToolkitIds: [], activeSkillId: null
        }
      )
    })
    await vi.advanceTimersByTimeAsync(output === 'reasoning' ? 90_000 : 30_000)
    expect(attempts[1]!.prompt).toBe(attempts[0]!.prompt)
    expect(attempts[1]!.params.promptCachePhase).toBe(attempts[0]!.params.promptCachePhase)
    expect(attempts[1]!.params.disableContextCompaction).toBe(attempts[0]!.params.disableContextCompaction)
    if (stalledAttempts > 1) {
      await vi.advanceTimersByTimeAsync(90_000)
      await vi.advanceTimersToNextTimerAsync()
    }
    const result = await pending

    expect(result.intent).toBe('answer')
    expect(result.answer).toContain('release-42')
    const summaries = attempts.filter(({ params }) => params.usagePurpose === InferencePurpose.ContextCompaction)
    expect(summaries).toHaveLength(0)
    expect(attempts).toHaveLength(sourceCount + stalledAttempts + 2)
    expect(attempts[stalledAttempts]?.params).toMatchObject({
      reasoningEffort: 'high', maxRetries: 0,
      remoteProviderErrorRetries: 0, connectionErrorRetries: 0
    })
    if (stalledAttempts > 1) {
      expect(attempts[stalledAttempts]!.prompt.length).toBeLessThan(attempts[0]!.prompt.length)
      expect(attempts[stalledAttempts]!.params.disableContextCompaction).toBe(true)
    }
    expect(attempts[stalledAttempts]!.prompt).toContain('release-42')
    expect(attempts[stalledAttempts]!.prompt).not.toContain('Unfinished receipt draft.')
    expect(attempts[stalledAttempts]!.prompt).not.toContain('"id":"unfinished"')
    expect(executeFunction).toHaveBeenCalledTimes(sourceCount)
    expect(result.executionHistory).toHaveLength(sourceCount + 1)
    expect(result.executionHistory[0]).toEqual(executionHistory[0])
    const followupAttempts = attempts.slice(stalledAttempts + 1).filter(({ params }) =>
      params.usagePurpose !== InferencePurpose.ContextCompaction
    )
    expect(attempts.every(({ params }) => params.responseTransport === undefined)).toBe(true)
    expect(followupAttempts.some(({ prompt }) => prompt.length > attempts[0]!.prompt.length)).toBe(true)
    expect(attempts.slice(0, stalledAttempts).every(({ params }) => params.signal?.aborted)).toBe(true)
    expect(coreMocks.emitToChatClients.mock.calls.some(([event]) => event === 'llm-token')).toBe(false)
    const count = coreMocks.emitToChatClients.mock.calls.length
    attempts[0]!.params.onToken?.('Late discarded output.')
    expect(coreMocks.emitToChatClients).toHaveBeenCalledTimes(count)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['timeout', 'empty'])('bounds %s recovery while saving progress without another inference', async (firstResponse) => {
    vi.spyOn(LogHelper, 'timeEnd').mockImplementation(() => {})
    const attempts: CompletionParams[] = []
    const runChatCompletion = vi.fn((_history, params: CompletionParams) => {
      attempts.push(params)
      params.onStreamEvent?.({ type: 'stream-open' })
      params.onStreamEvent?.({ type: 'response-metadata' })
      if (attempts.length === 1 && firstResponse === 'empty') {
        params.onStreamEvent?.({ type: 'finish' })
        return Promise.resolve({ data: {
          choices: [{ message: { content: '' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 0, completion_tokens: 0 }
        } })
      }
      if (attempts.length === 2) {
        params.onStreamEvent?.({ type: 'reasoning-start' })
      }
      return new Promise(() => {})
    })
    coreMocks.prompt.mockImplementation((history, params) => runCompletionAttempt(
      { modelName: 'test-model', runChatCompletion }, LLMProviders.OpenAI, history,
      { ...params, data: params.data ?? null, remoteProviderErrorRetries: 0 } as PreparedCompletionParams,
      'deadline-test', (retryParams) => coreMocks.prompt(history, retryParams), vi.fn()
    ))
    const duty = new ReActLLMDuty({ input: 'Verify the saved results.' })
    Object.assign(duty, { writeAgentPromptLog: vi.fn() })
    const priorExecution = {
      function: 'example.verify', status: 'success', observation: 'Verified the first result.'
    }
    const trackedSteps = [{ label: 'Publish verified results', status: 'in_progress' as const }]
    const pending = runAgentLoopWithCompletionReview({
      transcript: [{ role: 'user', content: 'Verify the saved results.' }],
      catalog: createCatalog(), initialExecutionHistory: [priorExecution],
      initialTrackedSteps: trackedSteps,
      callModel: (messages, tools, options, checkpoint) => duty['callAgentModel'](
        messages, 'Follow the request.', tools, options, checkpoint
      ),
      executeFunction: vi.fn(), loadAgentSkill: async () => null
    })
    await vi.advanceTimersByTimeAsync(firstResponse === 'timeout'
      ? AGENT_MODEL_RESPONSE_TIMEOUT_MS + 1
      : 120_001)
    expect(attempts).toHaveLength(firstResponse === 'timeout' ? 1 : 2)
    expect(attempts[0]?.signal?.aborted).toBe(firstResponse === 'timeout')
    if (firstResponse === 'empty') {
      expect(attempts[1]?.signal?.aborted).toBe(false)
      // Empty-output recovery has its own bounded wait for actual generation.
      expect(statuses().at(-1)?.deadlineAt).toBeGreaterThan(
        statuses()[0]!.startedAt + AGENT_MODEL_RESPONSE_TIMEOUT_MS
      )
    }
    await vi.advanceTimersByTimeAsync(AGENT_MODEL_RESPONSE_MAX_DURATION_MS + 1_000)
    const result = await pending
    expect(attempts.at(-1)?.signal?.aborted).toBe(true)
    expect(result.intent).toBe('error')
    expect(result.answer).toContain('exceeded its time limit')
    expect(result.answer).toContain('Publish verified results')
    expect(result.answer).not.toContain('May I continue')
    expect(result.executionHistory).toEqual([priorExecution])
    expect(result.trackedSteps).toEqual(trackedSteps)
    expect(statuses().at(-1)?.state).toBe(ModelResponseState.Completed)
    const inferenceCount = coreMocks.prompt.mock.calls.length
    await duty['prepareContinuation'](result.transcript, {
      originalInput: 'Verify the saved results.',
      trackedSteps,
      executionHistory: [priorExecution],
      loadedToolkitIds: [],
      activeSkillId: null
    })
    expect(coreMocks.prompt).toHaveBeenCalledTimes(inferenceCount)
    expect(duty['responseTraceCollector'].snapshot({}).inferences?.at(-1)?.failureKind).toBe(CompletionFailureKind.Timeout)
  })

  it.each([
    { phase: 'review', status: 'in_progress' as const },
    { phase: 'review', status: 'completed' as const },
    { phase: 'finalization', status: 'in_progress' as const },
    { phase: 'finalization', status: 'completed' as const }
  ])('retains task state without restarting exhausted recovery (%j)', async ({ phase, status }) => {
    const trackedSteps = [{
      label: 'Verify the deliverable', status,
      details: 'Saved artifact /tmp/verified-result.pdf; its contents match the requested export.'
    }]
    const callModel = vi.fn(async (_messages, _tools, options) => {
      if (!options.isCompletionReview && !options.isFinalizationAttempt) {
        return { textContent: 'Proposed result.' }
      }
      throw new AgentModelResponseTimeoutError()
    })
    const result = await runLongAgentTurn({
      transcript: [{ role: 'user', content: 'Verify the deliverable.' }],
      catalog: createCatalog(), initialTrackedSteps: trackedSteps, callModel,
      ...(phase === 'finalization' ? { maxIterations: 0, finishingIterations: 0 } : {}),
      executeFunction: vi.fn(), loadAgentSkill: async () => null
    })
    expect(result.intent).not.toBe('answer')
    if (phase === 'review') {
      expect(result.answer).toBe('Proposed result.')
    } else {
      expect(result.answer).toContain('exceeded its time limit')
      if (status === 'completed') {
        expect(result.answer).toContain('Reported completed work:\n- Verify the deliverable')
        expect(result.answer).toContain(trackedSteps[0]!.details)
        expect(result.answer).not.toContain('The task is incomplete')
      }
    }
    expect(result.trackedSteps).toEqual(trackedSteps)
    expect(callModel).toHaveBeenCalledTimes(phase === 'review' ? 2 : 1)
  })
})

describe('plan state', () => {
  const collection = {
    scope: 'Requested documents from the authoritative list', enumeration: 'completed' as const,
    evidence: 'All pages inspected. Range A has two documents; range B is empty.', cursor: '',
    items: [
      { id: 'A', status: 'completed' as const, details: 'Verified /tmp/A.pdf against document A' },
      { id: 'B', status: 'pending' as const }
    ]
  }
  const plan = [{ label: 'Retrieve documents', status: 'in_progress' as const, collection }]

  it('preserves step order and completed outcomes across partial and reordered updates', () => {
    const previous = [
      {
        label: 'Find video files',
        status: 'completed' as const,
        details: 'The full inventory is saved.'
      },
      { label: 'Group extensions', status: 'in_progress' as const }
    ]
    const updated = parseAgentPlan(JSON.stringify({
      steps: [{ label: 'Group extensions', status: 'completed' }]
    }), previous)

    expect(updated).toEqual([
      previous[0],
      { label: 'Group extensions', status: 'completed' }
    ])
    expect(isAgentPlanComplete(updated!)).toBe(true)
    expect(previous[1]?.status).toBe('in_progress')

    const extended = parseAgentPlan(JSON.stringify({
      steps: [
        { label: 'Show examples', status: 'pending' },
        updated![1],
        { label: 'Find video files', status: 'completed' }
      ]
    }), updated!)

    expect(extended).toEqual([
      ...updated!,
      { label: 'Show examples', status: 'pending' }
    ])
    expect(isAgentPlanComplete(extended!)).toBe(false)
    expect(parseAgentPlan(JSON.stringify({
      steps: [updated![1], updated![1]]
    }), updated!)).toBeNull()
  })

  it('retains omitted collection ledgers when another step is added or completed', () => {
    const updated = parseAgentPlan(JSON.stringify({
      steps: [{ label: 'Summarize documents', status: 'completed' }]
    }), plan)

    expect(updated).toEqual([
      ...plan,
      { label: 'Summarize documents', status: 'completed' }
    ])
    expect(updated?.[0]?.collection).not.toBe(collection)
    expect(isAgentPlanComplete(updated!)).toBe(false)
  })

  it('merges item deltas and preserves coverage and verified outcomes across plan updates', () => {
    const updated = parseAgentPlan(JSON.stringify({ steps: [{ ...plan[0],
      status: 'completed', collection: { ...collection, items: [
        { id: 'B', status: 'completed', details: 'Verified /tmp/B.pdf against document B' }
      ] }
    }] }), plan)
    expect(updated?.[0]?.collection?.items.map((item) => item.id)).toEqual(['A', 'B'])
    expect(updated?.[0]?.collection?.items[0]).toEqual(collection.items[0])
    expect(isAgentPlanComplete(updated!)).toBe(true)
    expect(parseAgentPlan(JSON.stringify({ steps: [{ label: 'Retrieve documents', status: 'completed' }] }), updated!)).toEqual(updated)
    expect(plan[0]?.collection.items[1]?.status).toBe('pending')
    expect(parseAgentPlan(JSON.stringify({ steps: [{ ...plan[0], collection: {
      ...collection, items: [{ id: 'A', status: 'pending' }]
    } }] }), plan)).toBeNull()
    expect(parseAgentPlan(JSON.stringify({ steps: [{ ...plan[0], collection: {
      ...collection, items: [{ id: 'A', status: 'pending', details: 'Source version changed; the saved copy is outdated.' }]
    } }] }), plan)?.[0]?.collection?.items[0]?.status).toBe('pending')
  })

  it('rejects premature completion and execution before enumeration', () => {
    for (const steps of [
      [{ ...plan[0], status: 'completed' }],
      [{ ...plan[0], collection: { ...collection, enumeration: 'in_progress', items: [
        { id: 'B', status: 'in_progress' }
      ] } }],
      [{ ...plan[0], collection: { ...collection, items: [
        { id: 'B', status: 'completed' }
      ] } }],
      [{ ...plan[0], collection: { ...collection, items: [collection.items[0], collection.items[0]] } }]
    ]) {
      expect(parseAgentPlan(JSON.stringify({ steps }), plan)).toBeNull()
    }
  })

  it('keeps an unfinished collection blocked at the limit even if the reviewer says complete', async () => {
    const steps = [
      ...plan,
      { label: 'Activate the installed runtime', status: 'pending' as const }
    ]
    const result = await runLongAgentTurn({
      transcript: [{ role: 'user', content: 'Retrieve the requested documents.' }], catalog: createCatalog(),
      initialTrackedSteps: steps, maxIterations: 0,
      callModel: vi.fn()
        .mockResolvedValueOnce({ textContent: 'All done.' })
        .mockResolvedValueOnce({ textContent: JSON.stringify({
          status: 'complete', reason: 'Runtime activation belongs to a separate request.',
          out_of_scope_steps: ['Activate the installed runtime']
        }) }),
      executeFunction: vi.fn(), loadAgentSkill: async () => null
    })
    expect(result.intent).toBe('blocked')
    expect(result.answer).toContain('Retrieve documents')
    expect(result.trackedSteps).toEqual(steps)
  })
})
