import { shortcutParameters } from './action-contract'
import type { SequenceStep } from './computer-use-action-sequence'
import type { CuaToolResult } from './types'
import { asRecord, hasCuaError, hasText, parseJsonRecord } from './utils'

const ROW_ROLES = new Set(['AXRow', 'AXCell', 'AXListItem'])
const KEY_ARGUMENTS = new Map([
  ['press_key', new Set(['key', 'modifiers'])],
  ['hotkey', new Set(['keys'])],
  ['type_text', new Set(['text', 'delay_ms', 'literal'])]
])

/** Keep checks, paste, replacement, sheet edits and target changes in Leon. */
export function nativeKeys(steps: SequenceStep[]): Record<string, unknown>[] | undefined {
  if (steps.length < 2) return
  const batch = []
  for (const step of steps) {
    const fields = KEY_ARGUMENTS.get(step.action)
    const { target, ...args } = step.parameters
    if (!fields || !target || Object.keys(args).some((key) => !fields.has(key)) ||
        Object.entries(step).some(([key, value]) => key !== 'action' && key !== 'parameters' && value !== undefined)) return
    batch.push(step.action === 'hotkey'
      ? { tool: 'press_key', args: shortcutParameters(args) }
      : { tool: step.action, args })
  }
  return batch
}

/** A row label may be a static child, or even an editable text field. */
function selectableRow(elements: unknown[], item: Record<string, unknown>): Record<string, unknown> | undefined {
  let node: Record<string, unknown> | null = item
  const seen = new Set<unknown>()
  while (node && !seen.has(node)) {
    if (ROW_ROLES.has(String(node['role'])) && typeof node['selected'] === 'boolean') return node
    const parent: unknown = node['parent_index']
    if (!Number.isInteger(parent)) break
    seen.add(node)
    node = asRecord(elements.find((row) => asRecord(row)?.['element_index'] === parent))
  }
  return
}

/** Let the macOS driver verify a selection without treating a missing press as permission to open. */
export function supportsSelection(elements: unknown[], item: Record<string, unknown>): boolean {
  return process.platform === 'darwin' && Boolean(selectableRow(elements, item))
}

/** Resolve the whole set in one snapshot. Never toggle an already selected target on recovery. */
export function resolveRowSelection(elements: unknown[], names: string[]): {
  verified: boolean
  pending: { name: string, step: Record<string, unknown> }[]
} {
  const rows = elements.map(asRecord)
  const targets = names.map((name) => {
    const matches = rows.filter((item) => item && (item['label'] === name || item['value'] === name))
    const item = matches[0]
    const row = item && selectableRow(elements, item)
    if (matches.length !== 1 || !item || !row || !Number.isInteger(row['parent_index']) ||
        item['enabled'] === false || row['enabled'] === false || !hasText(item['element_token']) ||
        (Array.isArray(item['actions']) && item['actions'].includes('AXPress'))) {
      throw new Error('Each selection needs one exact enabled row label in the observed list.')
    }
    return { name, row, token: item['element_token'] }
  })
  const parent = targets[0]?.row['parent_index']
  const wanted = new Set(targets.map(({ row }) => row))
  if (wanted.size !== names.length || targets.some(({ row }) => row['parent_index'] !== parent)) {
    throw new Error('Select distinct rows of one list.')
  }
  const peers = rows.filter((row) => row && row['parent_index'] === parent && ROW_ROLES.has(String(row['role'])))
  if (peers.some((row) => typeof row?.['selected'] !== 'boolean')) {
    throw new Error('The list does not expose a verifiable selection.')
  }
  const reset = peers.some((row) => row && row['selected'] === true && !wanted.has(row))
  const selected = targets.filter(({ row }) => row['selected'] === true)
  const pending = reset ? targets : targets.filter(({ row }) => !row['selected'])
  return {
    verified: !pending.length,
    pending: pending.map(({ name, token }, index) => ({
      name,
      step: { tool: 'click', args: {
        element_token: token, ...(index || (!reset && selected.length) ? { modifier: ['cmd'] } : {})
      } }
    }))
  }
}

/** Accept only the contiguous, ordered receipts. Never infer delivery from the requested count. */
export function readBatchReport(
  receipt: CuaToolResult,
  steps: Record<string, unknown>[],
  selection?: ReturnType<typeof resolveRowSelection>
): { completed: number, results: Record<string, unknown>[], error: string | undefined } {
  const report = parseJsonRecord(receipt.structuredJson) ?? parseJsonRecord(receipt.rawJson)
  const records = report?.['steps']
  const results: Record<string, unknown>[] = []
  let completed = 0
  if (Array.isArray(records) && records.length <= steps.length) {
    for (const [index, entry] of records.entries()) {
      const row = asRecord(entry)
      if (row?.['index'] !== index || row['tool'] !== steps[index]?.['tool']) break
      const success = row['ok'] === true
      results.push({
        action: row['tool'], success, name: selection?.pending[index]?.name,
        result: { message: row['message'], refound: row['refound'] }
      })
      if (!success) break
      completed++
    }
  }
  const failed = hasCuaError(receipt) || report?.['ok'] !== true || completed !== steps.length
  return { completed, results, error: failed ? receipt.text || 'Inspect the interrupted sequence before continuing.' : undefined }
}
