import type { OpenAITool } from '@/core/llm-manager/types'

import type { PlanStepStatus, TrackedPlanCollection, TrackedPlanStep } from './agent-types'

const PLAN_STATUSES = ['pending', 'in_progress', 'completed', 'error'] as const

// Planning guidance follows activation; the function schema stays stable so
// starting a plan does not invalidate the provider's conversation prefix.
export const AGENT_PLAN_GUIDANCE = `<planning>
- Keep source references, scope, navigation, acceptance criteria and checks in step details. Inspect relevant lists and pages first.
- Attach collections before processing. Record stable source IDs, pages or scroll ranges, empty ranges and the observed end. Complete enumeration only after covering scope. Filtered snippets cannot establish full coverage. Justify bounds on open-ended sources. Keep the step active until every item is verified. Record verified exclusions and reasons as completed outcomes and omit them from delivery unless requested.
- Use the supplied source's metadata and version unless the owner requests latest. For exact exports use that page's native export, preserving format and fields. Never substitute or reconstruct it.
- For research, record questions, authoritative sources and gaps. Inspect the bounded inventory before sampling. Change methods if inspection adds no relevant evidence. Distinguish observed behavior from written guidance. Resolve each question with evidence or a precise limitation.
- Save verified work progressively. Cover all requested sections before expanding detail. Mark gaps and fill them in small writes. Reserve time for assembly and checks against supplied deadlines. Diagnostic timings impose no task limit.
- On each verified milestone, call update_plan to complete the current step and, when work remains, set the next in_progress and include its operational call in the same response. At the final milestone, reconcile the plan without inventing another action. Do not start/report later work with a stale plan or batch historical completions at final reconciliation.
- Revisit discovery only when evidence changes scope. Preserve completed outcomes and empty ranges. Before answering, verify the active step and every criterion against final sources. Plans and successful UI input alone cannot prove completion. Leave unmet or unverified criteria unfinished.
</planning>`

/**
 * Checks recorded coverage and outcomes as well as visible step statuses.
 */
export function isAgentPlanComplete(steps: TrackedPlanStep[]): boolean {
  return steps.every((step) => {
    if (step.status !== 'completed') {
      return false
    }

    if (!step.collection) {
      return true
    }

    return (
      step.collection.enumeration === 'completed' &&
      Boolean(step.collection.evidence) &&
      step.collection.items.every(
        (item) => item.status === 'completed' && Boolean(item.details)
      )
    )
  })
}

function readStatus(value: unknown): PlanStepStatus {
  if (!PLAN_STATUSES.includes(value as PlanStepStatus)) {
    throw new Error('Invalid plan status.')
  }

  return value as PlanStepStatus
}

function readText(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('Missing plan text.')
  }

  return value.trim()
}

function readCollection(
  value: unknown,
  previous?: TrackedPlanCollection
): TrackedPlanCollection {
  const collection = value as TrackedPlanCollection
  const scope = readText(collection.scope)

  if (
    !['in_progress', 'completed'].includes(collection.enumeration) ||
    !Array.isArray(collection.items)
  ) {
    throw new Error('Invalid collection.')
  }

  const evidence = readText(collection.evidence)
  const items = new Map(previous?.items.map((item) => [item.id, { ...item }]))
  const updatedIds = new Set<string>()

  for (const item of collection.items) {
    const id = readText(item.id)

    if (updatedIds.has(id)) {
      throw new Error('Duplicate collection item.')
    }

    updatedIds.add(id)

    const status = readStatus(item.status)
    const details = item.details == null
      ? items.get(id)?.details
      : readText(item.details)

    if (
      items.get(id)?.status === 'completed' &&
      status !== 'completed' &&
      (!item.details || details === items.get(id)?.details)
    ) {
      throw new Error('Reopening verified work requires new contradictory evidence.')
    }

    if (status === 'completed' && !details) {
      throw new Error('Completed items require outcome evidence.')
    }

    // Discover the relevant collection before execution, while still allowing
    // already-verified items to survive a later coverage correction.
    if (
      collection.enumeration !== 'completed' &&
      status !== 'pending' &&
      items.get(id)?.status !== status
    ) {
      throw new Error('Finish enumeration before processing items.')
    }

    items.set(id, { id, status, ...(details ? { details } : {}) })
  }

  return {
    scope,
    enumeration: collection.enumeration,
    evidence,
    ...(typeof collection.cursor === 'string'
      ? { cursor: collection.cursor.trim() }
      : previous?.cursor ? { cursor: previous.cursor } : {}),
    items: [...items.values()]
  }
}

/**
 * Merges step and item deltas while preserving recorded outcomes and step order.
 */
export function parseAgentPlan(
  input: string,
  previous: TrackedPlanStep[]
): TrackedPlanStep[] | null {
  try {
    const parsed = JSON.parse(input)

    if (!Array.isArray(parsed.steps) || !parsed.steps.length) {
      return null
    }

    const labels = new Set<string>()
    const steps = new Map(
      previous.map((step) => [step.label, structuredClone(step)])
    )

    for (const step of parsed.steps as TrackedPlanStep[]) {
      const label = readText(step.label)

      if (labels.has(label)) {
        throw new Error('Duplicate plan label.')
      }

      labels.add(label)

      const prior = steps.get(label)
      const details = step.details == null ? prior?.details : readText(step.details)
      const collection = step.collection == null
        ? prior?.collection
        : readCollection(step.collection, prior?.collection)
      const next = {
        label,
        status: readStatus(step.status),
        ...(details ? { details } : {}),
        ...(collection ? { collection: structuredClone(collection) } : {})
      }

      if (next.status === 'completed' && !isAgentPlanComplete([next])) {
        throw new Error('Collection coverage or outcomes are incomplete.')
      }

      // Existing keys keep their positions, so partial or reordered updates
      // cannot shift the step identities used by the widget and durable trace.
      steps.set(label, next)
    }

    return [...steps.values()]
  } catch {
    return null
  }
}

/**
 * Exposes one stable contract for visible milestones and collection coverage.
 */
export function createAgentPlanTool(
  name: string
): OpenAITool {
  return {
    type: 'function',
    function: {
      name,
      description: 'Track complex or collection work. Start one step in_progress and later steps pending. Batch with independent calls. Send only changes by step label and item id.',
      parameters: {
        type: 'object',
        properties: {
          final_answer: {
            type: 'string',
            description: 'On a standalone update finishing the plan, include the owner reply if all work is verified.'
          },
          steps: {
            type: 'array',
            description: 'Changed or new steps. Omitted steps keep their state and order; new steps append to the plan.',
            minItems: 1,
            items: {
              type: 'object',
              properties: {
                label: {
                  type: 'string',
                  description: 'Short verb-first user-facing step label. Keep the same label when updating an existing step.'
                },
                status: {
                  type: 'string',
                  enum: [...PLAN_STATUSES]
                },
                details: {
                  type: 'string',
                  description: 'Concise criteria/checks and observed outcomes or remaining gaps. Reference evidence by path/id; do not draft deliverables or repeat source summaries. Omit unchanged details.'
                },
                collection: {
                  type: 'object',
                  description: 'Attach to the end-to-end collection work step, which stays active until its items are verified. Omission preserves previous state. Items merge by stable source id, not list position or temporary UI handles.',
                  properties: {
                    scope: {
                      type: 'string',
                      description: 'Requested boundaries, authoritative source and desired outcome.'
                    },
                    enumeration: {
                      type: 'string',
                      enum: ['in_progress', 'completed']
                    },
                    evidence: {
                      type: 'string',
                      description: 'Observed coverage: relevant filters, pages/cursors and end condition. Record empty ranges explicitly; do not invent missing items.'
                    },
                    cursor: {
                      type: 'string',
                      description: 'Current source/list position or continuation; empty when no continuation remains.'
                    },
                    items: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          id: {
                            type: 'string',
                            description: 'Stable source identity; retain the same id across revisits.'
                          },
                          status: {
                            type: 'string',
                            enum: [...PLAN_STATUSES]
                          },
                          details: {
                            type: 'string',
                            description: 'Observed identity/location, or verified outcome and artifact path when completed.'
                          }
                        },
                        required: ['id', 'status'],
                        additionalProperties: false
                      }
                    }
                  },
                  required: ['scope', 'enumeration', 'evidence', 'items'],
                  additionalProperties: false
                }
              },
              required: ['label', 'status'],
              additionalProperties: false
            }
          }
        },
        required: ['steps'],
        additionalProperties: false
      }
    }
  }
}
