import { TOOL_EXECUTOR, TOOLKIT_REGISTRY, TOOL_WORKER_MANAGER } from '@/core'
import { uploadSatelliteDeliverables } from '@/core/satellite/satellite-deliverables'
import { runWithProfileContext } from '@/core/profile-runtime/profile-context'
import { runWithConversationSession } from '@/core/session-manager/session-context'
import { collectSatelliteArtifacts, getSatelliteArtifactRoot } from '@/core/satellite/satellite-artifacts'
import { runOnSatellite } from '@/core/satellite/device-context'
import { buildSatelliteToolError } from '@/core/satellite/satellite-tool-error'
import {
  SATELLITE_MAX_MESSAGE_BYTES,
  type SatelliteArtifactBundle,
  type SatelliteToolkitDefinition,
  type SatelliteToolCancellation,
  type SatelliteToolInvocation,
  type SatelliteToolProgressPayload,
  type SatelliteToolResultPayload
} from '@/core/satellite/types'
import type { SatelliteExecution } from '@/core/satellite/desktop-satellite-execution'
import type { ToolExecutionResult } from '@/core/tool-manager/tool-executor'

interface ExecutorOptions {
  localProfile: string
  manifest?: readonly SatelliteToolkitDefinition[]
  remote?: { url: string, baseURL: string, token: string }
  onProgress: (payload: SatelliteToolProgressPayload) => void
  onResult: (payload: SatelliteToolResultPayload) => void
}

/**
 * Executes invocations in the selected local profile and retains their cancellation scopes.
 */
export function createSatelliteExecutor({ localProfile, manifest, remote,
  onProgress, onResult }: ExecutorOptions): SatelliteExecution & { isIdle: () => boolean } {
  const activeInvocations = new Map<string, AbortController>()
  const activePreparations = new Map<string, AbortController>()
  const initialized = runWithProfileContext({ profileName: localProfile }, () => TOOLKIT_REGISTRY.load())

  async function invoke(invocation: SatelliteToolInvocation): Promise<void> {
    if (activeInvocations.has(invocation.invocationId)) {
      return
    }

    const controller = new AbortController()
    const preparationController = new AbortController()
    activeInvocations.set(invocation.invocationId, controller)
    activePreparations.set(invocation.invocationId, preparationController)
    let result: ToolExecutionResult
    let artifacts: SatelliteArtifactBundle | undefined
    let timing: SatelliteToolResultPayload['timing']
    const startedAt = performance.now()

    try {
      await initialized
      controller.signal.throwIfAborted()
      if (manifest && !manifest.some((toolkit) =>
        toolkit.id === invocation.input.toolkitId &&
        Boolean(invocation.input.functionName && Object.hasOwn(
          toolkit.tools[invocation.input.toolId]?.functions ?? {}, invocation.input.functionName
        ))
      )) {
        throw new Error('This tool function is outside the device grant.')
      }
      result = await runWithProfileContext(
        { profileName: localProfile },
        async () => {
          const execute = (): Promise<ToolExecutionResult> =>
            runOnSatellite(() => TOOL_EXECUTOR.executeTool({
              ...invocation.input,
              deferArtifactDelivery: true,
              ...(remote ? { leonService: { baseURL: remote.baseURL, token: remote.token } } : {}),
              signal: controller.signal,
              retainedSignal: preparationController.signal,
              onProgress: (progress) => {
                onProgress({
                  invocationId: invocation.invocationId,
                  progress
                })
              }
            }))

          return invocation.conversationSessionId
            ? runWithConversationSession(
                { sessionId: invocation.conversationSessionId },
                execute
              )
            : execute()
        }
      )
      const executedAt = performance.now()
      if (invocation.conversationSessionId && !controller.signal.aborted) {
        if (remote) {
          result = await uploadSatelliteDeliverables({
            result,
            root: getSatelliteArtifactRoot(localProfile, invocation.conversationSessionId),
            sessionId: invocation.conversationSessionId,
            remoteURL: remote.url,
            token: remote.token,
            signal: controller.signal
          })
        }
        artifacts = await collectSatelliteArtifacts(
          getSatelliteArtifactRoot(localProfile, invocation.conversationSessionId), result
        ).catch((error: unknown) => {
          throw new Error(`Satellite artifact transfer failed; the action may have executed, do not replay it blindly: ${String(error)}`)
        })
      }
      timing = { executionMs: executedAt - startedAt, artifactPreparationMs: performance.now() - executedAt }
    } catch (error) {
      result = buildSatelliteToolError(invocation, error)
    } finally {
      activeInvocations.delete(invocation.invocationId)
      activePreparations.delete(invocation.invocationId)
    }

    const payload: SatelliteToolResultPayload = {
      invocationId: invocation.invocationId,
      result,
      ...(timing ? { timing } : {}),
      ...(artifacts ? { artifacts } : {})
    }

    if (Buffer.byteLength(JSON.stringify(payload)) > SATELLITE_MAX_MESSAGE_BYTES) {
      // Report the limit without dropping the connection or retrying the input.
      payload.result = buildSatelliteToolError(invocation,
        new Error('Satellite result exceeds the transport limit. The action may have executed; do not replay it blindly.'))
      delete payload.artifacts
    }

    if (!controller.signal.aborted) {
      onResult(payload)
    }
  }

  function abort(): void {
    for (const controller of activeInvocations.values()) {
      controller.abort()
    }
    for (const controller of activePreparations.values()) {
      controller.abort()
    }
  }

  return {
    invoke,
    cancel({ invocationId, interruptOnly }: SatelliteToolCancellation): void {
      activeInvocations.get(invocationId)?.abort()
      if (!interruptOnly) {
        activePreparations.get(invocationId)?.abort()
      }
    },
    abort,
    isIdle(): boolean {
      return activeInvocations.size === 0 && TOOL_WORKER_MANAGER.isIdle()
    },
    async close(): Promise<void> {
      abort()
      await TOOL_WORKER_MANAGER.dispose()
    }
  }
}
