import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { Tool } from '@sdk/base-tool'
import { ToolkitConfig } from '@sdk/toolkit-config'
import { FileHelper } from '@/helpers/file-helper'
import { RuntimeHelper } from '@/helpers/runtime-helper'

const MAX_PATHS = 100
const SEARCH_TIMEOUT_MS = 120_000
const MAX_RESULTS = 1_000
const EMPTY_CONFIG = 'ruleDirs: []\n'
const TYPESCRIPT_LANGUAGE = 'TypeScript'
const EXACT_SIGNATURE_RULE = `
id: typescript-exported-function-header
language: ${TYPESCRIPT_LANGUAGE}
role: item
symbolType: function
name: $NAME
signature: $HEADER
rule:
  all:
    - kind: export_statement
    - pattern: $DECLARATION
    - has:
        field: declaration
        kind: function_declaration
        has:
          field: name
          pattern: $NAME
transform:
  HEADER:
    rewrite:
      source: $DECLARATION
      rewriters: [omit-function-body]
rewriters:
  - id: omit-function-body
    rule:
      kind: statement_block
      inside:
        kind: function_declaration
        field: body
        inside:
          kind: export_statement
          field: declaration
    fix: ''
`

enum OutlineItems {
  All = 'all',
  Structure = 'structure',
  Imports = 'imports',
  Exports = 'exports'
}

interface OutlineOptions {
  items?: OutlineItems
  symbolTypes?: string[]
  exactSignatures?: boolean
}

interface OutlineFile {
  path: string
  language: string
  items: OutlineItem[]
}

interface OutlineItem {
  name: string
  symbolType: string
  isExported: boolean
  signature: string
  declaration?: string
  range: { byteOffset: { start: number } }
}

/**
 * Read-only structural code search, with native AST locations and captures.
 */
export default class AstGrepTool extends Tool {
  private readonly config = ToolkitConfig.load(this.toolkit, this.toolName)

  get toolName(): string {
    return 'ast-grep'
  }

  get toolkit(): string {
    return 'coding_development'
  }

  get description(): string {
    return this.config.description
  }

  /**
   * Find syntax patterns without rewrite flags or loading workspace grammars.
   */
  async search(pattern: string, paths: string[], language?: string): Promise<Record<string, unknown>> {
    if (typeof pattern !== 'string' || !pattern.trim() || pattern.includes('\0')) {
      throw new Error('pattern must be non-empty without NUL bytes')
    }
    return this.run(['run', '--pattern', pattern], paths, language)
  }

  /**
   * Read bundled symbol outlines before opening complete source files.
   */
  async outline(paths: string[], language?: string | null, options: OutlineOptions = {}): Promise<Record<string, unknown>> {
    const command = ['outline', '--items', options.items ?? OutlineItems.All, '--view', 'signatures']

    if (options.symbolTypes?.length) {
      command.push('--type', options.symbolTypes.join(','))
    }

    // A skipped positional argument arrives as null over the tool worker's JSON channel.
    return this.run(command, paths, language ?? undefined, options.exactSignatures)
  }

  /**
   * Keep structural reads independent of workspace grammars and configuration.
   */
  private async run(
    command: string[], paths: string[], language?: string, exactSignatures = false
  ): Promise<Record<string, unknown>> {
    if (!Array.isArray(paths) || paths.length < 1 || paths.length > MAX_PATHS) {
      throw new Error(`Provide 1 to ${MAX_PATHS} local paths`)
    }
    if (language !== undefined && (typeof language !== 'string' || !language || language.includes('\0'))) {
      throw new Error('language must be a non-empty native ast-grep language name')
    }

    const resolved = await Promise.all(paths.map(async (input) => {
      if (typeof input !== 'string' || !input || input.includes('\0')) {
        throw new Error('Paths must be non-empty strings without NUL bytes')
      }

      const absolute = path.resolve(FileHelper.expandHomeAlias(input))
      const stat = await fs.stat(absolute)
      if (!stat.isFile() && !stat.isDirectory()) {
        throw new Error(`Not a regular file or directory: ${absolute}`)
      }
      if (exactSignatures && !stat.isFile()) {
        throw new Error('Exact signatures require explicit source files.')
      }

      return absolute
    }))
    const binary = await this.getBinaryPath('ast-grep')
    const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'leon-ast-grep-'))

    try {
      // An explicit empty configuration prevents ambient project configuration
      // from loading custom native libraries during an ordinary read-only scan.
      const configPath = path.join(temporary, 'sgconfig.yml')
      await fs.writeFile(configPath, EMPTY_CONFIG)
      const records = await this.runNative<Record<string, unknown>>(
        binary, command, configPath, resolved, language
      )
      const matches = records.slice(0, MAX_RESULTS)
      let truncated = records.length > MAX_RESULTS

      if (command[0] === 'outline') {
        let remaining = MAX_RESULTS

        for (const record of matches) {
          if (Array.isArray(record['items'])) {
            const items = record['items']
            record['items'] = items.slice(0, remaining)
            truncated ||= items.length > remaining
            remaining -= Math.min(items.length, remaining)
          }
        }

        if (exactSignatures) {
          await this.addExactSignatures(binary, configPath, matches as unknown as OutlineFile[])
        }
      }

      return {
        [command[0] === 'outline' ? 'files' : 'matches']: matches,
        paths: resolved,
        summary: { returnedRecords: Math.min(matches.length, MAX_RESULTS), complete: !truncated },
        truncated
      }
    } finally {
      await fs.rm(temporary, { recursive: true, force: true })
    }
  }

  /**
   * Applies the same read-only parser policy to searches and outline extractors.
   */
  private async runNative<T>(
    binary: string, command: string[], config: string, paths: string[], language?: string
  ): Promise<T[]> {
    const args = [...command, '--config', config, '--custom-languages', 'ignore',
      '--json=compact', '--color', 'never']

    if (language) {
      args.push('--lang', language)
    }
    args.push('--', ...paths)

    const output = await RuntimeHelper.runBinary(binary, args, {
      timeoutMs: SEARCH_TIMEOUT_MS,
      ...(this.executionContext?.signal ? { signal: this.executionContext.signal } : {}),
      successExitCodes: [0, 1]
    })

    return JSON.parse(output || '[]') as T[]
  }

  /**
   * Supplements bundled outline entries with exact headers for named TypeScript exports.
   */
  private async addExactSignatures(binary: string, config: string, files: OutlineFile[]): Promise<void> {
    const candidates = files.filter((file) => file.language === TYPESCRIPT_LANGUAGE &&
      file.items.some((item) => item.symbolType === 'function' && item.isExported))

    if (candidates.length === 0) {
      return
    }

    // The bundled outline remains authoritative for symbol coverage. Its rules
    // take precedence over custom extractors, so collect full headers separately.
    const rule = path.join(path.dirname(config), 'signatures.yml')
    await fs.writeFile(rule, EXACT_SIGNATURE_RULE)
    const declarations = await this.runNative<OutlineFile>(binary, [
      'outline', '--items', OutlineItems.Exports, '--type', 'function', '--view', 'signatures',
      '--no-default-outline-rules', '--outline-rules', rule
    ], config, candidates.map((file) => file.path), TYPESCRIPT_LANGUAGE)
    const byPath = new Map(declarations.map((file) => [file.path, file.items]))

    for (const file of candidates) {
      const headers = new Map(byPath.get(file.path)?.map((item) => [item.range.byteOffset.start, item]))

      for (const item of file.items) {
        const header = headers.get(item.range.byteOffset.start)
        if (item.symbolType === 'function' && item.isExported && header?.name === item.name) {
          item.declaration = header.signature.trimEnd()
        }
      }
    }
  }
}
