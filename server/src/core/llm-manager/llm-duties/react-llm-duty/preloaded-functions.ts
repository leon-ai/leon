import path from 'node:path'

import {
  BROWSER_USE_DEVICE_TOOL, BROWSER_USE_TOOL_ID, BROWSER_USE_TOOLKIT_ID,
  COMPUTER_USE_TOOLKIT_ID, COMPUTER_USE_TOOL_ID, CORE_DEVICE_SELECTION
} from '@@/bridges/runtime/contracts/device-execution'
import { MEMORY_MANAGER, TOOLKIT_REGISTRY } from '@/core'
import { DeferredToolLoading } from '@/core/llm-manager/llm-model-catalog'
import type { OpenAITool } from '@/core/llm-manager/types'
import type { OpeningFact } from '@/core/memory-manager/memory-manager'
import { FileHelper, PDF_FILE_EXTENSION } from '@/helpers/file-helper'
import { LogHelper } from '@/helpers/log-helper'
import { ToolCompletionReview } from '@/types'

import {
  AGENT_TOOLKIT_LOADER_NAME,
  FILE_INVENTORY,
  FILE_SEARCH_TOOL,
  FILE_TOOL,
  FILE_TOOLKIT,
  KNOWLEDGE_TOOLKIT,
  MEMORY_FORGET,
  MEMORY_READ,
  MEMORY_TOOL,
  MEMORY_WRITE,
  OWNER_PROFILE_UPDATE,
  PDF_FILE_READ,
  RESULT_TOOL,
  RESULT_TOOLKIT,
  SHELL_COMMAND,
  SHELL_TOOL,
  SHELL_TOOLKIT,
  TEXT_FILE_COPY,
  TEXT_FILE_READ,
  TEXT_FILE_WRITE
} from './agent-constants'
import { buildToolkitContextSection } from './agent-helpers'
import {
  type AgentToolCatalog,
  type AgentToolSelection,
  buildAgentToolCatalog,
  buildAgentToolkitPreload,
  evaluateAgentToolkitPreloadCost,
  localOpeningTool
} from './agent-loop'
import type { LLMCaller } from './agent-types'
import { BROWSER_INSPECT } from './browser-evidence'
import { DESKTOP_ENTRY_FUNCTIONS, DESKTOP_OPEN_APP, DESKTOP_WINDOW_FUNCTIONS } from './desktop-tools'

// Preloaded Functions are available on the first model request. Both built-in
// and installed extension tools must first be available in the agent catalog.
// Select named capabilities before considering defaults for unbound requests.
const DEFAULT_PRELOADED_FILE_FUNCTIONS = [
  FILE_INVENTORY,
  TEXT_FILE_READ,
  TEXT_FILE_WRITE,
  `${FILE_TOOLKIT}.file.patch`,
  `${FILE_TOOLKIT}.file.attach`
]
const LOCAL_TOOL_INDEX_MAX_CHARS = 1_024
const MEMORY_FUNCTIONS = [MEMORY_READ, MEMORY_WRITE]
// Removal uses the same record IDs and guidance, but stays on demand.
export const COMPACT_MEMORY_FUNCTIONS = new Set([
  ...MEMORY_FUNCTIONS,
  MEMORY_FORGET,
  OWNER_PROFILE_UPDATE
])

// Budget these additions separately so an oversized command or search
// cannot displace the default file functions.
const SESSIONS_TOOL = 'sessions'
const RECENT_FILE_LOOKUP = {
  toolkitId: KNOWLEDGE_TOOLKIT,
  toolId: SESSIONS_TOOL,
  qualifiedName: `${KNOWLEDGE_TOOLKIT}.${SESSIONS_TOOL}.findFiles`
}
const LOCAL_COMMAND = {
  toolkitId: SHELL_TOOLKIT, toolId: SHELL_TOOL, qualifiedName: SHELL_COMMAND
}
const FILE_CONTENT_SEARCH = {
  toolkitId: FILE_TOOLKIT,
  toolId: FILE_SEARCH_TOOL,
  qualifiedName: `${FILE_TOOLKIT}.${FILE_SEARCH_TOOL}.search`
}
const WORKSPACE_PATH_TOKENS = /(?:^|\s)(?:(['"`])(.+?)\1|(\S+))/gu

type EstimateTokens = (value: string) => number

/**
 * Select a named capability before building the owner request so it can
 * carry the toolkit context. Preserve the saved tool order on later turns.
 */
export function preloadSelectedFunctions(
  catalog: AgentToolCatalog,
  selection: AgentToolSelection,
  caller: LLMCaller,
  hasConversation: boolean,
  estimateTokens: EstimateTokens
): { catalog: AgentToolCatalog, context: string, lookupToolName?: string } {
  const { toolkitId, toolIds } = selection
  const desktop = toolkitId === COMPUTER_USE_TOOLKIT_ID
  const selectedFunctions = desktop
    ? DESKTOP_ENTRY_FUNCTIONS
    : toolIds?.flatMap((toolId) =>
        Object.keys(TOOLKIT_REGISTRY.getToolFunctions(toolkitId, toolId, { forAgent: true }) || {})
          .map((name) => `${toolkitId}.${toolId}.${name}`))
  const candidate = hasConversation
    ? buildAgentToolkitPreload(catalog, toolkitId, selectedFunctions)
    : buildAgentToolCatalog(undefined, [toolkitId], true, selectedFunctions)
  const context = [
    `<preloaded_toolkit toolkit_id="${toolkitId}">`,
    'Use available function schemas directly. Call load_toolkit to discover and select additional functions before constructing calls.',
    buildToolkitContextSection(caller, toolkitId, desktop ? 'cached' : undefined),
    '</preloaded_toolkit>'
  ].join('\n')
  const cost = evaluateAgentToolkitPreloadCost(catalog, candidate, context, estimateTokens)
  const added = candidate.functionsByToolName.size - catalog.functionsByToolName.size

  // A label in ordinary prose can match multiple functions. Only fresh
  // desktop requests can select a bounded set of entry points together.
  const accepted = cost.shouldPreload && candidate.loadedToolkitIds.has(toolkitId) &&
    (desktop && !hasConversation ? added > 0 : added === 1)
  const action = accepted ? 'Preloaded' : 'Skipped'
  LogHelper.info(
    `${action} high-confidence agent toolkit: ${toolkitId} | added_tokens=${cost.additionalPayloadTokens} | routing_budget=${cost.normalRoutingPayloadTokens}`
  )

  if (!accepted) {
    return { catalog, context: '' }
  }

  // Optional review is reserved for complete, low-risk lookups.
  if (candidate.functionsByToolName.size === 1) {
    const [name, callable] = candidate.functionsByToolName.entries().next().value!
    if (callable.functionConfig.completion_review === ToolCompletionReview.Optional) {
      return { catalog: candidate, context, lookupToolName: name }
    }
  }

  return { catalog: candidate, context }
}

interface DefaultPreloadOptions {
  input: string
  canOfferTools: boolean
  selection: AgentToolSelection | null
  fresh: boolean
  hasWorkspace: boolean
  restoreLocalFiles: boolean | undefined
  restoreCompactTools: boolean | undefined
  lookupToolName: string | undefined
  temporaryContextHasMore: boolean
  selectedDevice: string | undefined
  isLocalModel: boolean
  loading: DeferredToolLoading | undefined
  estimateTokens: EstimateTokens
}

/**
 * Resolve the file and memory functions once the workspace and provider
 * are known. A restored turn keeps its existing functions and permissions.
 */
export async function preloadDefaultFunctions(
  catalog: AgentToolCatalog,
  options: DefaultPreloadOptions
): Promise<{
  catalog: AgentToolCatalog
  fileLoader?: OpenAITool
  compactOpening: boolean
  openingMemory: string[]
  openingFacts: OpeningFact[]
}> {
  const {
    input, selection, fresh, hasWorkspace, lookupToolName,
    selectedDevice, isLocalModel, loading, estimateTokens
  } = options

  if (!options.canOfferTools || catalog.restricted) {
    return { catalog, compactOpening: false, openingMemory: [], openingFacts: [] }
  }

  const unbound = catalog.loadedToolkitIds.size === 0
  const followUp = options.restoreLocalFiles && hasOnlyCompactTools(catalog)
  const localDevice = !selectedDevice || selectedDevice === CORE_DEVICE_SELECTION
  const namedMemory = selection?.toolkitId === KNOWLEDGE_TOOLKIT &&
    selection.toolIds?.length === 1 && selection.toolIds[0] === MEMORY_TOOL
  const paths = fresh && (unbound || selection) ? workspacePaths(input, process.cwd()) : []
  const namedFile = paths.length > 0

  // Only speculate when the provider can append specialist schemas without
  // replacing the opening catalog. Leave other named tools to discovery.
  const canPreload = fresh && localDevice && !isLocalModel
  const canChooseDefaults = canPreload && unbound
  const canAppend = loading === DeferredToolLoading.AdditionalTools || loading === DeferredToolLoading.InlineTools
  const canAppendDefaults = canChooseDefaults && canAppend
  const allowsFileTools = !selection || selection.toolkitId === FILE_TOOLKIT ||
    (namedMemory && canAppendDefaults)
  const fileLoader = allowsFileTools && localDevice && !lookupToolName &&
    (followUp || namedFile || canAppendDefaults) ? localFileLoader(catalog) : undefined

  if (fileLoader && unbound) {
    catalog = preloadLocalFileTools(
      catalog,
      estimateTokens,
      hasWorkspace,
      selection?.toolkitId === FILE_TOOLKIT ? selection.toolIds : undefined,
      paths
    )
  }

  // An empty store has no durable evidence for a speculative lookup.
  // Explicit selections and ordinary discovery still support all scopes.
  const references = loading === DeferredToolLoading.ToolReferences && !fileLoader
  const implicitRecall = canChooseDefaults && !selection &&
    (references || Boolean(canAppendDefaults && fileLoader && !hasWorkspace)) &&
    await MEMORY_MANAGER.hasRecallMemory()

  // A selected lookup already owns its toolkit. Offer a reader when the
  // model must check omitted evidence before relying on profile defaults.
  const overflowLookup = Boolean(lookupToolName) && options.temporaryContextHasMore && canAppend
  const directRead = overflowLookup || (canAppendDefaults && (namedMemory || implicitRecall))
  const preloadReferences = references && (lookupToolName || (unbound && namedMemory) || implicitRecall)
  const openingMemory: string[] = []
  let openingFacts: OpeningFact[] = []

  if (canPreload && (directRead || preloadReferences) &&
      canPreloadLocally(catalog, KNOWLEDGE_TOOLKIT, MEMORY_TOOL)) {
    const memory = buildAgentToolkitPreload(
      catalog,
      KNOWLEDGE_TOOLKIT,
      namedMemory && !directRead ? MEMORY_FUNCTIONS : [MEMORY_READ]
    )
    if (evaluateAgentToolkitPreloadCost(catalog, memory, '', estimateTokens).shouldPreload) {
      const openingRead = directRead
        ? [...memory.functionsByToolName].find(([, fn]) => fn.qualifiedName === MEMORY_READ)?.[0]
        : undefined

      if (implicitRecall && openingRead) {
        openingFacts = await MEMORY_MANAGER.getOpeningFacts(input)
      }

      // A named file can depend on an earlier choice. Supply the fact
      // and leave further lookups or edits to ordinary tool discovery.
      if (!namedFile || !implicitRecall) {
        catalog = memory
        if (openingRead) {
          openingMemory.push(openingRead)
        }
      }
    }
  }

  // Keep the shared file and recall prefix. Only append a write when the
  // owner can correct a known note without a discovery or lookup round.
  if (openingMemory.length && loading === DeferredToolLoading.AdditionalTools &&
      openingFacts.some((fact) => fact.id)) {
    const candidate = buildAgentToolkitPreload(catalog, KNOWLEDGE_TOOLKIT, MEMORY_FUNCTIONS)
    const added = candidate.tools.slice(catalog.tools.length)
    if (added.length && evaluateAgentToolkitPreloadCost(catalog, candidate, '', estimateTokens).shouldPreload) {
      catalog = candidate
      openingMemory.push(...added.map((tool) => tool.function.name))
    }
  }

  const compactOpening = !hasWorkspace && (unbound || Boolean(followUp && options.restoreCompactTools))

  return {
    catalog,
    compactOpening,
    openingMemory,
    openingFacts,
    ...(fileLoader ? { fileLoader } : {})
  }
}

/**
 * Local defaults cannot assume a tool on a paired device shares the
 * owner's workspace or memory store.
 */
function canPreloadLocally(catalog: AgentToolCatalog, toolkitId: string, toolId: string): boolean {
  const toolkit = catalog.availableToolkitsById.get(toolkitId)

  return Boolean(toolkit?.tools.some(({ id }) => id === toolId)) &&
    !TOOLKIT_REGISTRY.getToolSatelliteDevice(toolkitId, toolId)
}

/**
 * Make discovery, reading and delivery available together on local file turns.
 * Use registered contracts and the same payload limit as ordinary routing.
 */
export function preloadLocalFileTools(
  catalog: AgentToolCatalog,
  estimateTokens: EstimateTokens,
  hasWorkspace = false,
  namedFileTools: readonly string[] = [],
  paths: readonly string[] = []
): AgentToolCatalog {
  let candidate = buildAgentToolkitPreload(catalog, FILE_TOOLKIT, DEFAULT_PRELOADED_FILE_FUNCTIONS)
  const entries = hasWorkspace ? [RECENT_FILE_LOOKUP, LOCAL_COMMAND] : [LOCAL_COMMAND]

  // Workspace requests retain full guidance. Compact openings only send the
  // local schemas, so charge those against the routing call they can save.
  const routingBudget = estimateTokens(JSON.stringify(catalog.tools))
  const fits = (preloaded: AgentToolCatalog): boolean => {
    if (hasWorkspace) {
      return evaluateAgentToolkitPreloadCost(catalog, preloaded, '', estimateTokens).shouldPreload
    }

    const added = preloaded.tools.slice(catalog.tools.length).map((tool) => {
      const callable = preloaded.functionsByToolName.get(tool.function.name)

      return callable ? localOpeningTool(tool, callable, true) : tool
    })

    return estimateTokens(JSON.stringify(added)) <= routingBudget
  }

  if (!fits(candidate)) {
    return catalog
  }

  // Offer a reader for a named PDF or an exact copy for a pair of text
  // paths. Leave the ordinary opening unchanged for other requests.
  if (paths.some((name) => path.extname(name).toLowerCase() === PDF_FILE_EXTENSION)) {
    entries.push({ toolkitId: FILE_TOOLKIT, toolId: FILE_TOOL, qualifiedName: PDF_FILE_READ })
  }
  if (paths.filter((name) => FileHelper.hasTextFileExtension(name)).length === 2) {
    entries.push({ toolkitId: FILE_TOOLKIT, toolId: FILE_TOOL, qualifiedName: TEXT_FILE_COPY })
  }

  // Prioritize explicitly requested content search when the tool budget
  // cannot fit both search and shell commands alongside file operations.
  if (namedFileTools.includes(FILE_SEARCH_TOOL)) {
    entries.unshift(FILE_CONTENT_SEARCH)
  }

  for (const { toolkitId, toolId, qualifiedName } of entries) {
    if (!canPreloadLocally(catalog, toolkitId, toolId)) {
      continue
    }

    const combined = buildAgentToolkitPreload(candidate, toolkitId, [qualifiedName])
    if (fits(combined)) {
      candidate = combined
    }
  }

  return candidate
}

/**
 * Let the first local decision choose between passive inspection and visible
 * interaction. Offering a schema never starts an app or reads the device.
 */
export function offerInteractionTools(catalog: AgentToolCatalog, selectedToolkitId?: string): void {
  if (catalog.restricted) {
    return
  }

  const offer = (toolkitId: string, toolId: string, functions: string[]): void => {
    if ((selectedToolkitId && selectedToolkitId !== toolkitId) || catalog.loadedToolkitIds.has(toolkitId) ||
        !catalog.availableToolkitsById.get(toolkitId)?.tools.some((tool) => tool.id === toolId) ||
        TOOLKIT_REGISTRY.getToolDeviceSelection(toolkitId, toolId) !== CORE_DEVICE_SELECTION) {
      return
    }

    const candidate = buildAgentToolkitPreload(catalog, toolkitId, functions)

    for (const tool of candidate.tools.slice(catalog.tools.length)) {
      const callable = candidate.functionsByToolName.get(tool.function.name)
      if (callable && functions.includes(callable.qualifiedName)) {
        // Explain automatic loading at the point where the model might
        // otherwise spend a turn discovering actions before opening the app.
        if (callable.qualifiedName === BROWSER_INSPECT || callable.qualifiedName === DESKTOP_OPEN_APP) {
          const loader = catalog.tools.find((entry) => entry.function.name === AGENT_TOOLKIT_LOADER_NAME)
          if (loader) {
            const hint = callable.qualifiedName === DESKTOP_OPEN_APP
              ? `For changes in a named native app, call ${tool.function.name} directly. Supply shortcut in that call to go straight to settings, search or another known view. Use observe for passive reads.`
              : `For an open browser page, call ${tool.function.name} directly. It loads browser actions automatically.`
            loader.function.description = `${hint}\n${loader.function.description}`
          }
        }
        catalog.tools.push(tool)
        catalog.functionsByToolName.set(tool.function.name, callable)
      }
    }
  }

  offer(COMPUTER_USE_TOOLKIT_ID, COMPUTER_USE_TOOL_ID, DESKTOP_WINDOW_FUNCTIONS)
  offer(BROWSER_USE_TOOLKIT_ID, BROWSER_USE_TOOL_ID, [BROWSER_INSPECT, `${BROWSER_USE_DEVICE_TOOL}.export_pdf`])
}

/**
 * A path in owner text is a routing hint only. Check complete path components
 * so sibling folders, URLs and parent traversal do not signal local work.
 */
export function workspacePaths(input: string, workspace: string): string[] {
  const platform = path.posix.isAbsolute(workspace) ? path.posix : path.win32
  const root = platform.normalize(workspace)
  if (!platform.isAbsolute(root) || root === platform.parse(root).root) {
    return []
  }

  const paths = new Set<string>()
  for (const [, , quoted, bare] of input.matchAll(WORKSPACE_PATH_TOKENS)) {
    const token = quoted ?? bare
    if (!token) {
      continue
    }

    // Relative references need a known file type. Exclude URLs, addresses
    // and Windows paths that would resolve on an unrelated host.
    const name = bare?.endsWith('.') ? bare.slice(0, -1) : token
    if (!platform.isAbsolute(name)) {
      if (name.includes(':') || name.includes('@') || path.win32.isAbsolute(name) ||
          (platform === path.posix && name.includes(path.win32.sep)) ||
          !(FileHelper.hasTextFileExtension(name) || platform.extname(name).toLowerCase() === PDF_FILE_EXTENSION)) {
        continue
      }
    } else if (platform === path.win32 && platform.parse(name).root.length === 1) {
      continue
    }

    const relative = platform.relative(root, platform.resolve(root, name))
    if (relative !== '..' && !relative.startsWith(`..${platform.sep}`) &&
        !platform.isAbsolute(relative)) {
      paths.add(relative)
    }
  }

  return [...paths]
}

/**
 * Local actions already have schemas. Keep every toolkit addressable by ID
 * and let the model request the full index without guessing a capability.
 */
export function localFileLoader(catalog: AgentToolCatalog): OpenAITool | undefined {
  const files = catalog.availableToolkitsById.get(FILE_TOOLKIT)
  const loader = catalog.tools.find((tool) => tool.function.name === AGENT_TOOLKIT_LOADER_NAME)
  if (!loader || !files || catalog.restricted ||
      files.tools.some(({ id }) => TOOLKIT_REGISTRY.getToolSatelliteDevice(FILE_TOOLKIT, id))) {
    return undefined
  }

  // Name the remaining functions of the default file tools so the agent
  // can select them without loading an entire toolkit to learn their IDs.
  const additional = files.tools.flatMap(({ id }) => {
    const prefix = `${FILE_TOOLKIT}.${id}.`
    if (!DEFAULT_PRELOADED_FILE_FUNCTIONS.some((name) => name.startsWith(prefix))) {
      return []
    }

    const functions = TOOLKIT_REGISTRY.getToolFunctions(FILE_TOOLKIT, id, { forAgent: true })

    return Object.keys(functions || {})
      .filter((name) => !DEFAULT_PRELOADED_FILE_FUNCTIONS.includes(prefix + name))
      .map((name) => `${id}.${name}`)
  })

  // Give the first decision enough information to select a tool alongside
  // other work. A partial list would make installed integrations look absent.
  const toolIndex = [...catalog.availableToolkitsById.values()]
    .map((toolkit) => `${toolkit.id}: ${toolkit.tools.map((tool) => tool.id).join(', ')}`)
    .join('\n')

  return {
    ...loader,
    function: {
      ...loader.function,
      description: [
        'Load by toolkit ID and optional tool ID. Pass {} for the function index and tracked planning.',
        ...(toolIndex.length <= LOCAL_TOOL_INDEX_MAX_CHARS
          ? [`Tools by toolkit (connection may be needed):\n${toolIndex}`]
          : []),
        ...(additional.length ? [`${FILE_TOOLKIT}: ${additional.join(', ')}`] : [])
      ].join('\n'),
      parameters: { ...loader.function.parameters, required: [] }
    }
  }
}

/**
 * Keep the compact prompt while its instructions cover every local function.
 * Remote execution, persistent sessions and other tools require general guidance.
 */
export function hasOnlyCompactTools(catalog: AgentToolCatalog): boolean {
  for (const name of catalog.loadedToolNames) {
    if (name.startsWith(`${FILE_TOOLKIT}.`) || name === `${RESULT_TOOLKIT}.${RESULT_TOOL}`) {
      continue
    }

    const functions = [...catalog.functionsByToolName.values()].filter(
      (fn) => name === `${fn.toolkitId}.${fn.toolId}`
    )
    // A discovery receipt can name a tool whose schemas are all deferred.
    // It cannot execute yet. Restore broader guidance on actual selection.
    if (!functions.length) {
      const [toolkitId] = name.split('.')
      if (!toolkitId || !catalog.loadedToolkitIds.has(toolkitId)) {
        return false
      }

      continue
    }

    if (functions.some((fn) =>
      TOOLKIT_REGISTRY.getToolSatelliteDevice(fn.toolkitId, fn.toolId) ||
      !(COMPACT_MEMORY_FUNCTIONS.has(fn.qualifiedName) ||
        fn.qualifiedName === RECENT_FILE_LOOKUP.qualifiedName ||
        fn.qualifiedName === LOCAL_COMMAND.qualifiedName))) {
      return false
    }
  }

  return true
}
