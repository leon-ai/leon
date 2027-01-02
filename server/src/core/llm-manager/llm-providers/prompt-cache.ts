import { createHash } from 'node:crypto'

import { getActiveProfileName } from '@/core/profile-runtime/profile-context'
import { getActiveConversationSessionId } from '@/core/session-manager/session-context'
import { getActiveInferencePurpose } from '@/core/llm-manager/llm-usage/usage-context'
import {
  InferencePurpose,
  type PromptCacheComparison,
  type PromptCacheItem,
  type PromptCacheObservation
} from '@/core/llm-manager/types'

const MAXIMUM_TRACKED_SCOPES = 32
const CACHE_KEY_HASH_LENGTH = 48

interface RequestSnapshot {
  phase: string
  systemHash: string
  toolsHash: string
  optionsHash: string
  items: Array<{ hash: string, summary: PromptCacheItem }>
  tools: Map<string, string>
}

interface RequestSnapshots {
  previous: RequestSnapshot
  byPhase: Map<string, RequestSnapshot>
}

function hashSerialized(serialized: string): string {
  return createHash('sha256').update(serialized).digest('hex')
}

function fingerprint(value: unknown): string {
  return hashSerialized(JSON.stringify(value) ?? '')
}

/**
 * Recognizes tool additions in the final Responses or Messages payload.
 */
function hasAdditionalTools(item: Record<string, unknown>): boolean {
  if (item['type'] === 'additional_tools') {
    return true
  }

  const content = item['content']
  return Array.isArray(content) && content.some((part) =>
    part?.type === 'tool_addition' || (part?.type === 'tool_result' &&
      Array.isArray(part.content) && part.content.some((block: { type?: string }) => block?.type === 'tool_reference'))
  )
}

/**
 * Use fixed categories because provider fields can contain owner data.
 */
function historyItemKind(item: Record<string, unknown>): PromptCacheItem['kind'] {
  if (hasAdditionalTools(item)) {
    return 'tools'
  }
  if (item['type'] === 'compaction') {
    return 'compaction'
  }

  const content = item['content'] ?? item['output']
  if (Array.isArray(content)) {
    if (content.some((part) => part?.type === 'input_image' || part?.type === 'image' || part?.type === 'image_url')) {
      return 'image'
    }
    if (content.some((part) => part?.type === 'tool_result')) {
      return 'tool_result'
    }
  }

  if (item['type'] === 'function_call_output' || item['role'] === 'tool') {
    return 'tool_result'
  }

  return item['role'] ? 'message' : 'other'
}

/**
 * Compares wire sections without treating a matching prefix as a cache hit.
 */
function compareSnapshots(
  snapshot: RequestSnapshot,
  previous: RequestSnapshot | undefined
): PromptCacheComparison {
  let matchingPrefixItems = 0

  while (previous && matchingPrefixItems < previous.items.length &&
    previous.items[matchingPrefixItems]!.hash === snapshot.items[matchingPrefixItems]?.hash) {
    matchingPrefixItems += 1
  }

  const changedInputs: string[] = []
  const displaced = previous?.items[matchingPrefixItems]

  if (previous) {
    if (previous.systemHash !== snapshot.systemHash) {
      changedInputs.push('system')
    }
    if (previous.toolsHash !== snapshot.toolsHash) {
      changedInputs.push('tools')
    }
    if (previous.optionsHash !== snapshot.optionsHash) {
      changedInputs.push('options')
    }
    if (displaced) {
      changedInputs.push('history')
    }
  }

  return {
    previousInputItems: previous?.items.length ?? 0,
    matchingPrefixItems,
    changedInputs,
    ...(displaced ? {
      firstChangedItem: {
        previous: displaced.summary,
        current: snapshot.items[matchingPrefixItems]?.summary ?? null
      }
    } : {}),
    ...(previous ? { toolChanges: {
      added: [...snapshot.tools.keys()].filter((name) => !previous.tools.has(name)).length,
      removed: [...previous.tools.keys()].filter((name) => !snapshot.tools.has(name)).length,
      modified: [...snapshot.tools].filter(([name, hash]) =>
        previous.tools.has(name) && previous.tools.get(name) !== hash
      ).length,
      reordered: fingerprint([...snapshot.tools.keys()].filter((name) => previous.tools.has(name))) !==
        fingerprint([...previous.tools.keys()].filter((name) => snapshot.tools.has(name)))
    } } : {})
  }
}

/**
 * Scopes provider hints and compares final payloads without retaining owner data.
 */
export class ProviderPromptCache {
  private readonly snapshots = new Map<string, RequestSnapshots>()

  /**
   * Keeps cache identity stable across retries and compaction, with optional
   * prefix reuse across conversations belonging to the same profile and binding.
   */
  public prepare(
    body: Record<string, unknown>,
    binding: string,
    {
      observeOnly = false,
      scope = 'agent',
      shareAcrossSessions = false,
      phase = getActiveInferencePurpose() ?? scope
    }: {
      observeOnly?: boolean
      scope?: string | undefined
      shareAcrossSessions?: boolean
      phase?: string | undefined
    } = {}
  ): { sessionId: string | null, observation?: PromptCacheObservation } {
    const sessionId = getActiveConversationSessionId()
    const hint = body['prompt_cache_key']

    if (!observeOnly && (typeof hint !== 'string' || !hint)) {
      return { sessionId }
    }

    const key = `leon-${fingerprint([
      getActiveProfileName(), binding,
      shareAcrossSessions ? null : sessionId, body['model'],
      typeof hint === 'string' ? hint : scope
    ]).slice(0, CACHE_KEY_HASH_LENGTH)}`
    if (!observeOnly) {
      body['prompt_cache_key'] = key
    }

    const input = Array.isArray(body['input'])
      ? body['input'] as Record<string, unknown>[]
      : typeof body['input'] === 'string'
        ? [{ role: 'user', content: body['input'] }]
        : Array.isArray(body['messages'])
          ? body['messages'] as Record<string, unknown>[]
          : []
    // Late instruction updates are history additions, not a rewritten head.
    const firstHistoryIndex = input.findIndex((item) =>
      item?.['role'] !== 'system' && item?.['role'] !== 'developer'
    )
    const head = input.slice(0, firstHistoryIndex < 0 ? input.length : firstHistoryIndex)
    const compactionIndex = input.findLastIndex((item) => item?.['type'] === 'compaction')
    const items = input.map((item) => {
      const serialized = JSON.stringify(item)

      return {
        hash: hashSerialized(serialized),
        summary: { kind: historyItemKind(item), bytes: Buffer.byteLength(serialized) }
      }
    })
    const additionalToolItems = items.filter((item) => item.summary.kind === 'tools').length
    const tools = new Map<string, string>()

    for (const tool of (Array.isArray(body['tools']) ? body['tools'] : [])) {
      const name = tool?.function?.name ?? tool?.name ?? tool?.type
      tools.set(String(name), fingerprint(tool))
    }

    const snapshot: RequestSnapshot = {
      phase,
      systemHash: fingerprint([
        body['instructions'], body['system'], head
      ]),
      toolsHash: fingerprint(body['tools']),
      optionsHash: fingerprint([
        body['reasoning'], body['reasoning_effort'], body['thinking'],
        body['chat_template_kwargs'], body['tool_choice'], body['text'],
        body['context_management'], body['service_tier'], body['response_format'],
        body['prompt_cache_options'], body['prompt_cache_retention'], body['cache_control']
      ]),
      items,
      tools
    }
    // Pulse can share a session and provider cache key without sharing the owner transcript.
    const snapshotKey = fingerprint([key, sessionId, getActiveInferencePurpose() === InferencePurpose.Pulse])
    const snapshots = this.snapshots.get(snapshotKey)
    const previous = snapshots?.previous
    const previousSamePhase = snapshots?.byPhase.get(phase)
    const comparison = compareSnapshots(snapshot, previous)
    const samePhase = previousSamePhase && (previousSamePhase === previous
      ? comparison : compareSnapshots(snapshot, previousSamePhase))
    // An unbound helper request must not become another conversation's baseline.
    if (sessionId) {
      this.snapshots.delete(snapshotKey)
      const byPhase = snapshots?.byPhase ?? new Map<string, RequestSnapshot>()
      byPhase.set(phase, snapshot)
      this.snapshots.set(snapshotKey, { previous: snapshot, byPhase })

      if (this.snapshots.size > MAXIMUM_TRACKED_SCOPES) {
        this.snapshots.delete(this.snapshots.keys().next().value!)
      }
    }

    return {
      sessionId,
      observation: {
        key,
        systemHash: snapshot.systemHash,
        toolsHash: snapshot.toolsHash,
        inputItems: snapshot.items.length,
        ...(additionalToolItems > 0 ? { additionalToolItems } : {}),
        ...(compactionIndex < 0 ? {} : {
          // System instructions are independent of the compacted history window.
          compactionItems: input.filter((item) => item?.['type'] === 'compaction').length,
          preCompactionItems: Math.max(0, compactionIndex - Math.max(0, firstHistoryIndex))
        }),
        phase,
        ...(previous ? { previousPhase: previous.phase } : {}),
        ...comparison,
        ...(samePhase ? { samePhase } : {})
      }
    }
  }
}
