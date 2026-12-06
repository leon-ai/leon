import type { ToolContentPart } from '../../../../server/src/core/session-manager/tool-content-contract'
import { TOOL_CONTENT_PREVIEW_CHARACTERS } from '../../../../server/src/core/session-manager/tool-content-contract'
import type { JsonValue } from '@/data/feed'

const MAXIMUM_FORMATTED_INPUT_CHARACTERS = 65_536
const MARKDOWN_FORMAT_HINT = JSON.stringify({ format: 'markdown' }, null, 2)

/**
 * Reads the native tool runtime's result/data envelope without discarding the
 * original response used by the inspector. Direct legacy values remain valid.
 */
export function getToolResultData(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined
  }
  let result = value as Record<string, unknown>
  if (result['result'] && typeof result['result'] === 'object' && !Array.isArray(result['result'])) {
    result = result['result'] as Record<string, unknown>
  }
  if (result['data'] && typeof result['data'] === 'object' && !Array.isArray(result['data'])) {
    result = result['data'] as Record<string, unknown>
  }

  return result
}

/**
 * Rich text is declared by the producer, not guessed from shell/code contents.
 * Older search results identify their prose through the source-bearing envelope.
 */
export function getToolOutputFormat(value: unknown): 'markdown' | 'text' {
  const result = getToolResultData(value)

  return result?.['format'] === 'markdown' ||
    (Array.isArray(result?.['sources']) && typeof result?.['content'] === 'string')
    ? 'markdown' : 'text'
}

/**
 * Extracts a bounded readable document while preserving the original result for
 * raw details. Native file reads keep their existing source-code presentation.
 */
export function toToolDisplayContent(value: unknown, complete = false): ToolContentPart | undefined {
  const result = getToolResultData(value)
  if (getToolOutputFormat(value) !== 'markdown' || !result ||
    (typeof result['path'] === 'string' && typeof result['contentHash'] === 'string')) {
    return undefined
  }
  const text = typeof result['content'] === 'string' ? result['content'] : result['text']

  return typeof text === 'string' && text.trim() ? toToolContent(text, complete, false, 'markdown') : undefined
}

/**
 * Shows the running status until readable output arrives. A format-only report
 * describes the upcoming text and is serialized as JSON by both output paths.
 */
export function getToolOutputProgress(output: ToolContentPart | undefined, message?: string): string | undefined {
  if (output?.language === 'json' && output.text === MARKDOWN_FORMAT_HINT) {
    return message || 'Waiting for tool output…'
  }

  return message && !output?.text.trim() ? message : undefined
}

/**
 * Native invocations retain serialized JSON arguments, while live preparation
 * can contain unfinished JSON. Format only complete, reasonably sized values.
 */
export function toToolInput(value: JsonValue | undefined, complete = false): ToolContentPart | undefined {
  if (typeof value === 'string' && value.length <= MAXIMUM_FORMATTED_INPUT_CHARACTERS) {
    try {
      const parsed = JSON.parse(value) as JsonValue
      if (typeof parsed !== 'string') {
        return toToolContent(parsed, complete)
      }
    } catch {
      // Keep unfinished arguments visible as they arrive instead of hiding them.
    }
  }

  return toToolContent(value, complete)
}

/**
 * Shows streamed text when it exists and leaves structured results visible when the stream is empty.
 */
export function toToolCommandContent(
  value: string | undefined, saved: ToolContentPart | undefined, complete: boolean, format: 'markdown' | 'text'
): ToolContentPart | undefined {
  const live = toToolContent(value, complete, !complete && format !== 'markdown', format)

  if (live?.text.trim()) {
    return live
  }

  return saved?.text.trim() ? saved : undefined
}

/**
 * Gives live and mock values the same bounded text contract as saved tool bodies.
 * Terminal previews retain the tail so incoming lines do not disappear at the cap.
 */
export function toToolContent(value: JsonValue | undefined, complete = false, tail = false, format?: string): ToolContentPart | undefined {
  if (value === undefined) {
    return undefined
  }
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  const truncated = !complete && text.length > TOOL_CONTENT_PREVIEW_CHARACTERS

  return {
    text: truncated ? (tail ? text.slice(-TOOL_CONTENT_PREVIEW_CHARACTERS) : text.slice(0, TOOL_CONTENT_PREVIEW_CHARACTERS)) : text,
    totalCharacters: text.length,
    truncated,
    language: format ?? (typeof value === 'string' ? 'text' : 'json')
  }
}
