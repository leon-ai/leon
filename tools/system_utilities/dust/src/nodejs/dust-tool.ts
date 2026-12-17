import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import { Tool } from '@sdk/base-tool'
import { ToolkitConfig } from '@sdk/toolkit-config'

const run = promisify(execFile)
const SCAN_BUDGET_MS = 8_000
const FULL_SCAN_MS = 2_500
const PROBE_MS = 1_000
const MAX_PROBES = 64
const PROGRESS_INTERVAL_MS = 500
const MAX_OUTPUT_BYTES = 1_024 * 1_024
const MAX_PATHS = 5
const MAX_ENTRIES = 100
const MAX_DEPTH = 12
const THREADS = 2
const BYTE_SUFFIX = 'B'

interface DustNode {
  size: string
  name: string
  children: DustNode[]
}

interface InspectOptions {
  depth?: number
  entries?: number
  apparentSize?: boolean
}

interface UsageNode {
  path: string
  sizeBytes: number
  children: UsageNode[]
}

/**
 * Convert dust's byte display strings into numeric values for agent projections.
 */
function usageTree(node: DustNode): UsageNode {
  const sizeBytes = node.size.endsWith(BYTE_SUFFIX)
    ? Number(node.size.slice(0, -BYTE_SUFFIX.length))
    : NaN
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
    throw new Error('Dust returned an invalid byte count.')
  }

  return {
    path: node.name, sizeBytes,
    children: node.children.map(usageTree)
  }
}

// A full Dust tree is emitted only at exit. On slow scans, measure a bounded
// set of independent siblings, without crossing mounts or following links.
async function probePaths(
  root: string, limit: number, deadline: number, signal?: AbortSignal
): Promise<string[]> {
  const parent = await fs.lstat(root)
  if (!parent.isDirectory()) return parent.isFile() ? [root] : []

  const candidates: string[] = []
  let inspected = 0
  for await (const entry of await fs.opendir(root)) {
    signal?.throwIfAborted()
    if (++inspected > limit || performance.now() >= deadline) break
    if (!entry.isFile() && !entry.isDirectory()) continue
    const target = path.join(root, entry.name)
    const stat = await fs.lstat(target).catch(() => undefined)
    if (stat?.dev === parent.dev && !stat.isSymbolicLink()) candidates.push(target)
  }
  return candidates
}

/**
 * Rank disk usage without inheriting interactive dust configuration.
 */
export default class DustTool extends Tool {
  private readonly config = ToolkitConfig.load(this.toolkit, this.toolName)

  get toolName(): string {
    return 'dust'
  }

  get toolkit(): string {
    return 'system_utilities'
  }

  get description(): string {
    return this.config.description
  }

  /**
   * Bound the displayed tree while keeping filesystem usage and warnings visible.
   */
  public async inspect(paths: string[], options: InspectOptions = {}): Promise<Record<string, unknown>> {
    if (!Array.isArray(paths) || !paths.length || paths.length > MAX_PATHS) {
      throw new Error(`Select between 1 and ${MAX_PATHS} absolute paths.`)
    }

    const depth = options.depth ?? 3
    const entries = options.entries ?? 30
    if (!Number.isInteger(depth) || depth < 1 || depth > MAX_DEPTH ||
        !Number.isInteger(entries) || entries < 1 || entries > MAX_ENTRIES) {
      throw new Error('Invalid depth or entries limit.')
    }
    // Capacity is independent of directory coverage. A partial scan can still
    // answer how much space is available without a second tool or a GUI.
    let filesystem: { capacityBytes: number, availableBytes: number } | undefined
    for (const target of paths) {
      if (typeof target !== 'string' || !path.isAbsolute(target)) {
        throw new Error('Each path must be absolute.')
      }
      const stat = await fs.lstat(target)
      if (paths.length === 1 && stat.isDirectory()) {
        const volume = await fs.statfs(target).catch(() => undefined)
        if (volume) {
          filesystem = {
            capacityBytes: volume.blocks * volume.bsize,
            availableBytes: volume.bavail * volume.bsize
          }
        }
      }
    }

    const binary = await this.getBinaryPath('dust')
    const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'leon-dust-'))
    try {
      // An explicit empty config prevents owner shell preferences from changing
      // machine-readable output or enabling recursive symlink traversal.
      const configPath = path.join(temporary, 'dust.toml')
      await fs.writeFile(configPath, '')
      const signal = this.executionContext?.signal
      const args = ['--config', configPath, '--output-json', '--output-format', 'b',
        '--no-progress', '--no-colors', '--full-paths', '--limit-filesystem', '--print-errors']
      if (options.apparentSize) args.push('--apparent-size')

      const scan = async (
        targets: string[], timeout: number, probe = false
      ): Promise<{ tree: UsageNode, warnings: string | null } | null> => {
        signal?.throwIfAborted()
        const command = [...args, '--threads', String(probe ? 1 : THREADS),
          '--depth', String(probe ? 0 : depth), '--number-of-lines', String(probe ? 1 : entries),
          '--', ...targets]
        if (!probe) {
          await this.report('bridges.tools.executing_command', {
            binary_name: 'dust', command: JSON.stringify([binary, ...command])
          })
        }
        try {
          const { stdout, stderr } = await run(binary, command, {
            timeout, maxBuffer: MAX_OUTPUT_BYTES, killSignal: 'SIGKILL', windowsHide: true,
            ...(signal ? { signal } : {})
          })
          return { tree: usageTree(JSON.parse(stdout) as DustNode), warnings: stderr.trim() || null }
        } catch (error) {
          // Cancellation and native failures must never trigger more filesystem work.
          signal?.throwIfAborted()
          if (error instanceof Error && 'killed' in error && error.killed &&
              'signal' in error && error.signal === 'SIGKILL') return null
          throw error
        }
      }

      const metadata = {
        paths, sizeUnits: 'bytes', sizeMode: options.apparentSize ? 'apparent' : 'allocated',
        preview: { depth, entries }, ...(filesystem ? { filesystem } : {})
      }
      const deadline = performance.now() + SCAN_BUDGET_MS
      const result = await scan(paths, FULL_SCAN_MS)
      if (result) {
        return {
          ...metadata, ...result, scanComplete: !result.warnings,
          coverage: 'Ranked, depth-limited preview; omitted entries remain included in directory totals.'
        }
      }

      this.emitProgress('The full scan reached its time limit. Checking individual paths.')
      // Interleave samples so the first slow directory cannot consume every slot.
      const limit = Math.floor(MAX_PROBES / paths.length)
      const groups = await Promise.all(paths.map((root) =>
        probePaths(root, limit, deadline, signal).catch(() => {
          signal?.throwIfAborted()
          return []
        })
      ))
      const candidates: string[] = []
      for (let index = 0; index < limit; index++) {
        for (const group of groups) {
          const target = group[index]
          if (target) candidates.push(target)
        }
      }
      const measured: UsageNode[] = []
      const unmeasured: string[] = []
      let checked = 0
      let lastProgress = performance.now()
      const pending = candidates.values()
      const worker = async (): Promise<void> => {
        for (const target of pending) {
          const remaining = Math.floor(deadline - performance.now())
          if (remaining <= 0) {
            unmeasured.push(target, ...pending)
            return
          }
          // A disappearing or unreadable sibling must not discard other results.
          const sample = await scan([target], Math.min(PROBE_MS, remaining), true).catch(() => {
            signal?.throwIfAborted()
            return null
          })
          if (sample && !sample.warnings) measured.push(sample.tree)
          else unmeasured.push(target)

          checked++
          if (checked === candidates.length || performance.now() - lastProgress >= PROGRESS_INTERVAL_MS) {
            this.emitProgress(`Checked ${checked} of ${candidates.length} sampled paths. Measured ${measured.length}.`)
            lastProgress = performance.now()
          }
        }
      }
      await Promise.all(Array.from({ length: THREADS }, worker))
      signal?.throwIfAborted()

      // Independent scans cannot safely be added together (e.g. shared hard links).
      return {
        ...metadata, tree: null, scanComplete: false,
        warnings: 'Full scan exceeded its time budget. Some paths may be missing.',
        measured: measured.sort((a, b) => b.sizeBytes - a.sizeBytes).slice(0, entries),
        unmeasured: unmeasured.slice(0, entries),
        coverage: 'Partial sample of immediate children. Sizes are independent. Parent totals and overall rankings are unknown.'
      }
    } finally {
      await fs.rm(temporary, { recursive: true, force: true })
    }
  }
}
