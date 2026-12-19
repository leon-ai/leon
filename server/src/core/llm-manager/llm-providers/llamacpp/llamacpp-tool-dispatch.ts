import path from 'node:path'

import { getLocalLLMModelForFile, GLIMMER_LOCAL_MODEL_ID, QWEN4_LOCAL_MODEL_ID } from '../../local-model-catalog'
import { restoreCompactionSources } from '../../provider-compaction'
import type { AgentToolTranscriptMessage, OpenAITool, OpenAIToolCall, OpenAIToolFunction } from '../../types'

const DISPATCH_TOOL: OpenAITool = {
  type: 'function',
  function: {
    name: 'execute_loaded_function',
    description: 'Call a function declared in <loaded_functions>. Use its exact name and put the schema arguments in arguments. A later declaration replaces an earlier one. A null declaration removes a function.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        arguments: { type: 'object', additionalProperties: true }
      },
      required: ['name', 'arguments'],
      additionalProperties: false
    }
  }
}

/**
 * Uses the stable dispatcher on local models verified with this calling format.
 */
export function supportsLlamaCPPToolDispatch(model: string): boolean {
  const id = getLocalLLMModelForFile(path.basename(model))?.id

  return id === QWEN4_LOCAL_MODEL_ID || id === GLIMMER_LOCAL_MODEL_ID
}

/**
 * Records changed declarations at the point where they became callable.
 */
export function appendLlamaCPPToolDefinitions(
  transcript: AgentToolTranscriptMessage[],
  tools: OpenAITool[]
): void {
  const previous = new Map<string, OpenAIToolFunction>()

  for (const message of transcript) {
    if (message.role !== 'user' || !message.localToolDefinitions) {
      continue
    }
    for (const [name, definition] of Object.entries(message.localToolDefinitions)) {
      if (definition) {
        previous.set(name, definition)
      } else {
        previous.delete(name)
      }
    }
  }

  const current = new Map(tools.map((tool) => [tool.function.name, tool.function]))
  const changes = [
    ...[...current].filter(([name, definition]) =>
      JSON.stringify(previous.get(name)) !== JSON.stringify(definition)),
    ...[...previous.keys()].filter((name) => !current.has(name)).map((name) => [name, null] as const)
  ]

  if (changes.length > 0) {
    transcript.push({
      role: 'user',
      content: '',
      runtimeContext: {},
      localToolDefinitions: structuredClone(Object.fromEntries(changes))
    })
  }
}

function parseArguments(input: string): Record<string, unknown> | undefined {
  try {
    const result = JSON.parse(input)

    if (result && typeof result === 'object' && !Array.isArray(result)) {
      return result
    }
  } catch {
    // Streaming arguments may still be incomplete.
  }
  return undefined
}

/**
 * Projects the portable transcript into the local model's calling format.
 */
export function prepareLlamaCPPToolDispatch(
  transcript: AgentToolTranscriptMessage[],
  tools: OpenAITool[]
): {
  prompt: AgentToolTranscriptMessage[]
  tools: OpenAITool[]
  decode: (call: OpenAIToolCall) => OpenAIToolCall | undefined
} {
  // Compaction or a focused request can project away earlier declarations.
  const completeTranscript = restoreCompactionSources(transcript, null)
  appendLlamaCPPToolDefinitions(completeTranscript, tools)
  const toolNames = new Set(tools.map((tool) => tool.function.name))
  const dispatcherName = DISPATCH_TOOL.function.name
  const prompt = completeTranscript.map((message) => {
    if (message.role === 'user' && message.localToolDefinitions) {
      return {
        ...message,
        content: `<loaded_functions>\n${JSON.stringify(message.localToolDefinitions)}\n</loaded_functions>`
      }
    }
    if (message.role === 'assistant' && message.toolCalls?.length) {
      return {
        ...message,
        toolCalls: message.toolCalls.map((call) => {
          const { name, arguments: input } = call.function

          return name === dispatcherName ? call : {
            ...call,
            function: {
              name: dispatcherName,
              arguments: JSON.stringify({ name, arguments: parseArguments(input) ?? input })
            }
          }
        })
      }
    }
    return message
  })

  return {
    prompt,
    tools: [DISPATCH_TOOL],
    decode: (call): OpenAIToolCall | undefined => {
      if (call.function.name !== dispatcherName) {
        return toolNames.has(call.function.name) ? call : undefined
      }

      const envelope = parseArguments(call.function.arguments)
      const name = envelope?.['name']
      const input = envelope?.['arguments']
      // Only unwrap functions offered by this request. Leon validates the
      // original arguments and authorizes execution through the normal path.
      if (typeof name !== 'string' || !toolNames.has(name) ||
        !input || typeof input !== 'object' || Array.isArray(input)) {
        return undefined
      }
      return {
        ...call,
        function: { name, arguments: JSON.stringify(input) }
      }
    }
  }
}
