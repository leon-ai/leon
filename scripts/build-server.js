import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { execa } from 'execa'
import ts from 'typescript'

import { LogHelper } from '@/helpers/log-helper'

import buildAurora from './build-aurora'
import { stopCheckoutServer } from './stop-checkout-server.js'
import train from './train/train'

const MOVE_FALLBACK_ERROR_CODES = new Set(['EXDEV', 'EPERM', 'EBUSY', 'EACCES'])
const SERVER_DIST_PATH = path.join(process.cwd(), 'server', 'dist')
const SERVER_MEMORY_SQL_SOURCE_PATH = path.join(
  process.cwd(),
  'server',
  'src',
  'core',
  'memory-manager',
  'sql'
)

function isMoveFallbackError(error) {
  return (
    error instanceof Error &&
    'code' in error &&
    MOVE_FALLBACK_ERROR_CODES.has(error.code)
  )
}

async function movePath(sourcePath, destinationPath) {
  try {
    await fs.promises.rename(sourcePath, destinationPath)
  } catch (error) {
    if (!isMoveFallbackError(error)) {
      throw error
    }

    await fs.promises.cp(sourcePath, destinationPath, {
      recursive: true,
      force: true
    })
    await fs.promises.rm(sourcePath, { recursive: true, force: true })
  }
}

/**
 * Preserve module links when server/src moves beside compiled tools and bridges.
 * Parse imports so ordinary strings and comments are never rewritten as paths.
 */
async function relocateDistImports(output, serverSource) {
  const relocatedPath = (filePath) => {
    if (filePath.startsWith(`${serverSource}${path.sep}`)) {
      return path.join(output, path.relative(serverSource, filePath))
    }
    // Reshaping discards these copies; they remain codebase-owned runtime assets.
    if (filePath.startsWith(`${path.join(output, 'core')}${path.sep}`) ||
        filePath === path.join(output, 'package.json')) {
      return path.join(process.cwd(), path.relative(output, filePath))
    }
    return filePath
  }
  const entries = await fs.promises.readdir(output, {
    recursive: true,
    withFileTypes: true
  })
  await Promise.all(entries.filter((entry) => entry.isFile() &&
    (entry.name.endsWith('.js') || entry.name.endsWith('.d.ts'))).map(async (entry) => {
    const filePath = path.join(entry.parentPath, entry.name)
    const source = await fs.promises.readFile(filePath, 'utf8')
    const tree = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true)
    const edits = []
    const visit = (node) => {
      const specifier = ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
        ? node.moduleSpecifier
        : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
          ? node.arguments[0] : undefined
      if (specifier && ts.isStringLiteral(specifier) &&
          (specifier.text.startsWith('./') || specifier.text.startsWith('../'))) {
        const target = path.resolve(path.dirname(filePath), specifier.text)
        let relative = path.relative(path.dirname(relocatedPath(filePath)), relocatedPath(target))
          .split(path.sep).join('/')
        if (!relative.startsWith('../')) relative = `./${relative}`
        if (relative !== specifier.text) {
          edits.push({ start: specifier.getStart(tree) + 1, end: specifier.end - 1, text: relative })
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(tree)
    if (!edits.length) return
    let rewritten = source
    for (const edit of edits.sort((a, b) => b.start - a.start)) {
      rewritten = rewritten.slice(0, edit.start) + edit.text + rewritten.slice(edit.end)
    }
    await fs.promises.writeFile(filePath, rewritten)
  }))
}

async function reshapeServerDist(output) {
  const serverSource = path.join(output, 'server', 'src')
  await relocateDistImports(output, serverSource)
  await Promise.all([
    fs.promises.rm(path.join(output, 'core'), {
      recursive: true,
      force: true
    }),
    fs.promises.rm(path.join(output, 'package.json'), {
      force: true
    })
  ])

  const entries = await fs.promises.readdir(serverSource, {
    withFileTypes: true
  })

  await Promise.all(
    entries.map((entry) =>
      movePath(
        path.join(serverSource, entry.name),
        path.join(output, entry.name)
      )
    )
  )

  await fs.promises.rm(path.join(output, 'server'), {
    recursive: true,
    force: true
  })
}

async function copyRuntimeAssets(output, signIn) {
  await fs.promises.copyFile(signIn, path.join(output, path.basename(signIn)))
  const memorySQL = path.join(output, 'core', 'memory-manager', 'sql')
  await fs.promises.mkdir(path.join(output, 'tmp'), {
    recursive: true
  })
  await fs.promises.mkdir(memorySQL, {
    recursive: true
  })
  await fs.promises.cp(
    SERVER_MEMORY_SQL_SOURCE_PATH,
    memorySQL,
    {
      recursive: true,
      force: true
    }
  )
}

async function runBuildStep(stepName, step, quiet) {
  if (!quiet) {
    LogHelper.info(stepName)
  }

  return step()
}

/**
 * Build the Leon server and include its runtime assets in the distribution.
 */
export default async function buildServer(options = {}) {
  const { quiet = false, isolatedOutput } = options
  const output = isolatedOutput ?? SERVER_DIST_PATH

  // Packaged setup trains its own profile. Never stop a live checkout to build a disposable archive.
  if (!isolatedOutput) {
    await runBuildStep('Stopping the server for this checkout...', () => stopCheckoutServer(process.cwd()), quiet)
    await runBuildStep(
      'Deleting server/dist...',
      () =>
        fs.promises.rm(SERVER_DIST_PATH, {
          recursive: true,
          force: true
        }),
      quiet
    )
    await runBuildStep(
      'Training skill router duty...',
      () => train({ quiet }),
      quiet
    )
  }
  const signIn = await runBuildStep(
    'Building Aurora...',
    () => buildAurora({ quiet }),
    quiet
  )
  await runBuildStep(
    'Compiling TypeScript...',
    // Capture output in quiet mode so execa includes compiler diagnostics on failure.
    () => execa('tsrs', ['--fast', '--project', 'tsconfig.json', '--outDir', output], {
      stdio: quiet ? 'pipe' : 'inherit'
    }),
    quiet
  )
  await runBuildStep(
    'Resolving TS paths...',
    () => execa('resolve-tspaths', ['--out', output], { stdio: quiet ? 'pipe' : 'inherit' }),
    quiet
  )
  await runBuildStep('Reshaping server/dist...', () => reshapeServerDist(output), quiet)
  await runBuildStep('Copying runtime assets...', () => copyRuntimeAssets(output, signIn), quiet)
}

const isMainModule =
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href

if (isMainModule) {
  ;(async () => {
    try {
      await buildServer()
    } catch (e) {
      LogHelper.error(`Failed to build the server: ${e}`)
      process.exit(1)
    }
  })()
}
