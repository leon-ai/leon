import type { SatelliteToolInvocation } from '@/core/satellite/types'
import type { ToolExecutionResult } from '@/core/tool-manager/tool-executor'

/**
 * Reports a failed invocation without inviting the caller to replay native input.
 */
export function buildSatelliteToolError(
  invocation: SatelliteToolInvocation,
  error: unknown
): ToolExecutionResult {
  return {
    status: 'error',
    message: error instanceof Error ? error.message : String(error),
    data: {
      tool_id: invocation.input.toolId,
      toolkit_id: invocation.input.toolkitId || null,
      function_name: invocation.input.functionName || null,
      input: invocation.input.toolInput || null,
      parsed_input: invocation.input.parsedInput || null,
      output: {}
    }
  }
}
