import { ToolExecutionState } from '@/core/tool-manager/tool-execution-manager'

import { asRecord } from './agent-utils'

/**
 * Only project settled file operations. Failures and retained executions
 * need their original diagnostics and handles.
 */
export function isSuccessfulFileOperation(
  observation: Record<string, unknown> | null,
  operation: 'read' | 'write' | 'copyText'
): boolean {
  const data = asRecord(observation?.['data'])

  return observation?.['status'] === 'success' && !observation['execution'] &&
    !observation['observed_tool_failure'] && !observation['observation_compacted'] &&
    data?.['toolkit_id'] === 'file_system' && data['tool_id'] === 'file' &&
    data['function_name'] === operation
}

/**
 * A complete file needs its source, text and edit safeguards in the model
 * view. Keep paging and recovery metadata in the original execution record.
 */
export function completeFileEvidence(
  observation: Record<string, unknown> | null
): Record<string, unknown> | null {
  if (!observation || !isSuccessfulFileOperation(observation, 'read')) {
    return null
  }

  const data = asRecord(observation['data'])
  const output = asRecord(data?.['output'])
  const result = asRecord(output?.['result'])
  const page = asRecord(result?.['data'])

  if (
    result?.['success'] !== true || !page || typeof page['path'] !== 'string' ||
    page['truncated'] !== false || page['offsetChars'] !== 0 ||
    typeof page['totalChars'] !== 'number' || page['returnedChars'] !== page['totalChars'] ||
    (typeof page['content'] !== 'string' && typeof page['contentReference'] !== 'string') ||
    typeof page['modelContextId'] !== 'string'
  ) {
    return null
  }

  const evidence = { ...page }
  delete evidence['modelContextId']
  delete evidence['returnedChars']
  delete evidence['totalChars']
  delete evidence['offsetChars']
  delete evidence['nextOffsetChars']

  return { status: observation['status'], ...evidence }
}

/**
 * A retained search may be complete on disk while only its first page is
 * visible to the agent. Require the full inventory for local delivery.
 */
export function completeFileInventory(
  observation: Record<string, unknown> | null
): Record<string, unknown> | null {
  const output = asRecord(asRecord(observation?.['data'])?.['output'])
  const result = asRecord(output?.['result'])
  const summary = asRecord(result?.['summary'])
  const execution = asRecord(observation?.['execution']) ?? asRecord(output?.['execution'])

  const complete = observation?.['status'] === 'success' && !observation['observed_tool_failure'] &&
    !observation['observation_compacted'] && (!execution || execution['state'] === ToolExecutionState.Completed) &&
    result?.['truncated'] === false && summary?.['complete'] === true && !result['skippedPaths'] &&
    asRecord(result['preview'])?.['truncated'] === false &&
    Array.isArray(result['files']) && result['files'].length === summary['returnedRecords']

  return complete ? result : null
}

/**
 * A finite command can replace its receipt with stdout only if no warnings,
 * failures, omitted output or retained work require the model's attention.
 */
export function completeCommandOutput(
  observation: Record<string, unknown> | null
): string | null {
  const output = asRecord(asRecord(observation?.['data'])?.['output'])
  if (observation?.['execution'] || output?.['execution']) {
    return null
  }

  const command = completeCommandEvidence(observation)
  return command?.stderr === '' ? command.stdout : null
}

/**
 * A retained command may still expose both final streams in the transcript.
 * Keep warnings and the retrieval handle visible when assessing delivery.
 */
export function completeCommandEvidence(
  observation: Record<string, unknown> | null
): { stdout: string, stderr: string } | null {
  const output = asRecord(asRecord(observation?.['data'])?.['output'])
  const command = asRecord(output?.['result'])

  if (observation?.['status'] !== 'success' || observation['observed_tool_failure'] ||
      observation['observation_compacted'] || !isSuccessfulCommand(command)) {
    return null
  }

  for (const handle of [observation['execution'], output?.['execution']]) {
    if (handle && asRecord(handle)?.['state'] !== ToolExecutionState.Completed) {
      return null
    }
  }

  return command
}

/**
 * A successful command can still have warnings. Keep both streams together
 * for the model and require a clean stderr before using stdout on its own.
 */
export function isSuccessfulCommand(
  command: Record<string, unknown> | null
): command is Record<string, unknown> & { stdout: string, stderr: string } {
  return command?.['commandSucceeded'] === true &&
    command['returncode'] === 0 && command['success'] === true &&
    !command['output_truncated'] && typeof command['stderr'] === 'string' &&
    typeof command['stdout'] === 'string'
}
