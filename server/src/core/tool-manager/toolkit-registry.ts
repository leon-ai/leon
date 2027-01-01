import fs from 'node:fs'
import path from 'node:path'

import { TOOLS_PATH } from '@/constants'
import { CONFIG_MANAGER } from '@/config'
import { CONFIG_STATE } from '@/core/config-states/config-state'
import { getNativeCapabilities } from '@/core/llm-manager/native-capabilities'
import { MediaKind } from '@/core/llm-manager/media-generation/media-generation-types'
import { LLMProviders } from '@/core/llm-manager/types'
import { LogHelper } from '@/helpers/log-helper'
import { resolveToolDirectory } from '@/leon-roots'
import { ProfileHelper } from '@/helpers/profile-helper'
import { getProfilePaths } from '@/core/profile-runtime/profile-paths'
import { ConnectionStatus } from '@/core/connections/connection-store'
import type { ToolConnectionSchema } from '@/schemas/tool-schemas'
import type { ToolBinary } from '@@/bridges/runtime/contracts/tool-binary'
import type { ToolTimeoutPolicy } from '@@/bridges/runtime/contracts/tool-runtime-types'
import { ToolConcurrency, type ToolCompletionReview } from '@/types'
import type {
  SatelliteToolkitDefinition,
  SatelliteToolDefinition
} from '@/core/satellite/types'
import type { MCPSource, MCPManifest, MCPFunction } from './tool-source'
import { readMCPCache } from './mcp/installations'
import { isCatalogInstalled } from '@/core/catalog/activation'
import { CatalogDistribution, CatalogMaintenance } from '@/schemas/catalog-metadata-schemas'
import type { CapabilityUsage } from '@/core/telemetry/report-contract'
import type { LogoMaskMode, MaskedPackageLogo } from '@@/aurora/src/contracts/package-logo'
import {
  BROWSER_USE_DEVICE_TOOL, COMPUTER_USE_DEVICE_TOOL, CORE_DEVICE_SELECTION, ToolExecutionTarget
} from '@@/bridges/runtime/contracts/device-execution'
import { getConversationDevice, getSelectedDevice, isSatelliteWorker } from '@/core/satellite/device-context'

const HOSTED_SEARCH_TOOLKIT_ID = 'search_web'
const HOSTED_SEARCH_TOOL_ID = 'hosted'
const HOSTED_SHORTCUTS: Record<string, LLMProviders> = {
  searchOpenAI: LLMProviders.OpenAI,
  searchAnthropic: LLMProviders.Anthropic
}
const GENERATION_TOOLS = new Map([
  ['media_production.image', MediaKind.Image],
  ['document.document', MediaKind.Document]
])

interface ToolkitToolDefinition {
  logo?: string
  logo_mask?: LogoMaskMode
  distribution?: CatalogDistribution
  maintenance?: CatalogMaintenance
  source?: MCPSource
  tool_id: string
  toolkit_id: string
  name: string
  description: string
  concurrency?: ToolConcurrency
  execution_target?: ToolExecutionTarget
  defer_on_discovery?: boolean
  progressive_guidance?: string
  icon_name?: string
  binaries?: Record<string, ToolBinary>
  resources?: Record<string, string[]>
  connection?: ToolConnectionSchema
  functions: Record<
    string,
    {
      description: string
      remote_name?: string
      concurrency?: ToolConcurrency
      progressive_guidance?: string
      parameters: Record<string, unknown>
      output_schema?: Record<string, unknown>
      deduplicate_calls?: boolean
      read_only?: boolean
      background?: boolean
      device_allowed?: boolean
      timeout?: ToolTimeoutPolicy
      completion_review?: ToolCompletionReview
      hooks?: {
        post_execution?: {
          response_jq?: string
        }
      }
    }
  >
}

interface FlattenedToolkitTool {
  toolkitId: string
  toolkitName: string
  toolkitDescription: string
  toolkitProgressiveGuidance?: string
  toolkitIconName: string
  toolId: string
  toolName: string
  toolDescription: string
  deferOnDiscovery?: boolean
  toolProgressiveGuidance?: string
  toolIconName: string
}

interface UnavailableToolkitTool extends FlattenedToolkitTool {
  missingSettings: string[]
  settingsPath: string | null
  reason?: string
}

interface ToolAvailability {
  available: boolean
  requiredSettings: string[]
  missingSettings: string[]
  settingsPath: string | null
  reason?: string
}

interface ResolvedToolkitTool {
  toolkitId: string
  toolkitName: string
  toolkitIconName: string
  toolId: string
  toolName: string
  toolDescription: string
  toolIconName: string
}

interface ToolkitDefinition {
  id: string
  name: string
  description: string
  progressiveGuidance?: string
  iconName: string
  contextFiles?: string[]
  tools?: Record<string, ToolkitToolDefinition>
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null
  }

  return value as Record<string, unknown>
}

export default class ToolkitRegistry {
  private readonly profilePaths = getProfilePaths()
  private _toolkits: ToolkitDefinition[] = []
  private _localToolkits: ToolkitDefinition[] = []
  private _toolAvailability = new Map<string, ToolAvailability>()
  private _localToolAvailability = new Map<string, ToolAvailability>()
  private readonly satelliteToolkits = new Map<
    string,
    SatelliteToolkitDefinition[]
  >()
  private readonly satelliteToolTargets = new Map<string, string>()
  private readonly pairedDevices = new Set<string>()
  private readonly publicTelemetryTools = new WeakSet<ToolkitToolDefinition>()
  private _isLoaded = false

  constructor() {
    LogHelper.title('Toolkit Registry')
    LogHelper.success(`New instance for profile ${this.profilePaths.name}`)
  }

  public get toolkits(): ToolkitDefinition[] {
    return this._toolkits
  }

  public get isLoaded(): boolean {
    return this._isLoaded
  }

  public getFlattenedTools(
    options: { includeConnectionSetup?: boolean } = {}
  ): FlattenedToolkitTool[] {
    const flattened: FlattenedToolkitTool[] = []

    for (const toolkit of this._toolkits) {
      if (!toolkit.tools) {
        continue
      }

      for (const [toolId, tool] of Object.entries(toolkit.tools)) {
        const availability = this.getToolAvailability(toolkit.id, toolId)
        const canConnect =
          options.includeConnectionSetup &&
          !this.getToolSatelliteDevice(toolkit.id, toolId) &&
          availability.missingSettings.length === 0 &&
          (this.needsToolConnection(toolkit.id, toolId) || tool.source?.type === 'mcp')

        if (!availability.available && !canConnect) {
          continue
        }

        flattened.push({
          toolkitId: toolkit.id,
          toolkitName: toolkit.name,
          toolkitDescription: toolkit.description,
          ...(toolkit.progressiveGuidance
            ? { toolkitProgressiveGuidance: toolkit.progressiveGuidance }
            : {}),
          toolkitIconName: toolkit.iconName,
          toolId,
          toolName: tool.name,
          toolDescription: tool.description,
          ...(tool.defer_on_discovery ? { deferOnDiscovery: true } : {}),
          ...(tool.progressive_guidance
            ? { toolProgressiveGuidance: tool.progressive_guidance }
            : {}),
          toolIconName: tool.icon_name || toolkit.iconName
        })
      }
    }

    return flattened
  }

  public getUnavailableTools(): UnavailableToolkitTool[] {
    const unavailable: UnavailableToolkitTool[] = []

    for (const toolkit of this._toolkits) {
      if (!toolkit.tools) {
        continue
      }

      for (const [toolId, tool] of Object.entries(toolkit.tools)) {
        const availability = this.getToolAvailability(toolkit.id, toolId)
        if (availability.available) {
          continue
        }

        const unavailableTool: UnavailableToolkitTool = {
          toolkitId: toolkit.id,
          toolkitName: toolkit.name,
          toolkitDescription: toolkit.description,
          toolkitIconName: toolkit.iconName,
          toolId,
          toolName: tool.name,
          toolDescription: tool.description,
          toolIconName: tool.icon_name || toolkit.iconName,
          missingSettings: availability.missingSettings,
          settingsPath: availability.settingsPath
        }
        if (availability.reason) {
          unavailableTool.reason = availability.reason
        }

        unavailable.push(unavailableTool)
      }
    }

    return unavailable
  }

  public getToolAvailability(
    toolkitId: string,
    toolId: string
  ): ToolAvailability {
    if (this.getToolExecutionTarget(toolkitId, toolId) === ToolExecutionTarget.Device &&
        !isSatelliteWorker() && !this.getToolDeviceSelection(toolkitId, toolId)) {
      return {
        available: false,
        requiredSettings: [], missingSettings: [], settingsPath: null,
        reason: 'Connect a device to use this tool.'
      }
    }

    const deviceId = this.getToolSatelliteDevice(toolkitId, toolId)
    if (deviceId && !this.satelliteToolkits.get(deviceId)?.some((toolkit) =>
      toolkit.id === toolkitId && Boolean(toolkit.tools[toolId]))) {
      return {
        available: false,
        requiredSettings: [], missingSettings: [], settingsPath: null,
        reason: `Satellite "${deviceId}" is offline or does not provide this tool.`
      }
    }
    if (deviceId && this.pairedDevices.has(deviceId)) {
      return { available: true, requiredSettings: [], missingSettings: [], settingsPath: null }
    }
    const availability = this._toolAvailability.get(
      this.getQualifiedToolId(toolkitId, toolId)
    )

    if (!availability) {
      return {
        available: true,
        requiredSettings: [],
        missingSettings: [],
        settingsPath: null
      }
    }

    const dynamicUnavailableReason = this.getDynamicUnavailableReason(
      toolkitId,
      toolId
    )

    if (availability.requiredSettings.length === 0 || !availability.settingsPath) {
      return {
        ...availability,
        available: !dynamicUnavailableReason,
        missingSettings: [],
        ...(dynamicUnavailableReason
          ? { reason: dynamicUnavailableReason }
          : {})
      }
    }

    const configuredSettings = this.readSettingsSync(availability.settingsPath)
    const missingSettings = availability.requiredSettings.filter((key) =>
      this.isMissingSetting(configuredSettings[key])
    )

    return {
      ...availability,
      available: missingSettings.length === 0 && !dynamicUnavailableReason,
      missingSettings,
      ...(dynamicUnavailableReason
        ? { reason: dynamicUnavailableReason }
        : {})
    }
  }

  public isToolAvailable(toolkitId: string, toolId: string): boolean {
    return this.getToolAvailability(toolkitId, toolId).available
  }

  public resolveToolById(
    toolId: string,
    toolkitId?: string
  ): ResolvedToolkitTool | null {
    if (!toolId) {
      return null
    }

    const normalizedToolId = toolId.trim()
    if (!normalizedToolId) {
      return null
    }

    if (toolkitId) {
      const toolkit = this._toolkits.find((item) => item.id === toolkitId)
      const tool = toolkit?.tools?.[normalizedToolId]

      if (!tool || !toolkit) {
        return null
      }

      return {
        toolkitId: toolkit.id,
        toolkitName: toolkit.name,
        toolkitIconName: toolkit.iconName,
        toolId: normalizedToolId,
        toolName: tool.name,
        toolDescription: tool.description,
        toolIconName: tool.icon_name || toolkit.iconName
      }
    }

    const toolkitAndToolId = normalizedToolId.split('.')
    const hasToolkitPrefix = toolkitAndToolId.length === 2

    if (hasToolkitPrefix) {
      const [toolkitIdFromTool, toolKey] = toolkitAndToolId
      if (!toolkitIdFromTool || !toolKey) {
        return null
      }
      const toolkit = this._toolkits.find(
        (item) => item.id === toolkitIdFromTool
      )
      const tool = toolkit?.tools?.[toolKey]

      if (!tool || !toolkit) {
        return null
      }

      return {
        toolkitId: toolkit.id,
        toolkitName: toolkit.name,
        toolkitIconName: toolkit.iconName,
        toolId: toolKey,
        toolName: tool.name,
        toolDescription: tool.description,
        toolIconName: tool.icon_name || toolkit.iconName
      }
    }

    const matches: ResolvedToolkitTool[] = []
    for (const toolkit of this._toolkits) {
      if (!toolkit.tools) {
        continue
      }

      const tool = toolkit.tools[normalizedToolId]
      if (tool) {
        matches.push({
          toolkitId: toolkit.id,
          toolkitName: toolkit.name,
          toolkitIconName: toolkit.iconName,
          toolId: normalizedToolId,
          toolName: tool.name,
          toolDescription: tool.description,
          toolIconName: tool.icon_name || toolkit.iconName
        })
      }
    }

    if (matches.length === 1) {
      return matches[0] || null
    }

    return null
  }

  /**
   * Filter discovery for the active model without changing direct tool calls,
   * worker timeout lookup or the manifest shared by other sessions.
   */
  public getToolFunctions(
    toolkitId: string,
    toolId: string,
    options: { forAgent?: boolean } = {}
  ): ToolkitToolDefinition['functions'] | null {
    const device = this.getToolSatelliteDevice(toolkitId, toolId)
    if (device && this.pairedDevices.has(device)) {
      return this.satelliteToolkits.get(device)?.find((item) =>
        item.id === toolkitId)?.tools[toolId]?.functions ?? null
    }

    const toolkit = this._toolkits.find((item) => item.id === toolkitId)
    const tool = toolkit?.tools?.[toolId]
    if (!tool) {
      return null
    }

    if (!options.forAgent) {
      return tool.functions || null
    }

    if (toolkitId === HOSTED_SEARCH_TOOLKIT_ID && toolId === HOSTED_SEARCH_TOOL_ID) {
      if (this.getDynamicUnavailableReason(toolkitId, toolId)) {
        return null
      }

      const target = CONFIG_STATE.getModelState().getAgentTarget()

      return Object.fromEntries(Object.entries(tool.functions).filter(([name]) =>
        !Object.hasOwn(HOSTED_SHORTCUTS, name) || HOSTED_SHORTCUTS[name] === target.provider
      ))
    }

    const kind = GENERATION_TOOLS.get(this.getQualifiedToolId(toolkitId, toolId))
    if (kind && tool.functions['generate']) {
      const settingsPath = this._toolAvailability.get(this.getQualifiedToolId(toolkitId, toolId))?.settingsPath
      const selected = settingsPath && this.readSettingsSync(settingsPath)?.['provider']
      const provider = typeof selected === 'string' && selected !== 'inherit'
        ? selected as LLMProviders
        : CONFIG_STATE.getModelState().getAgentTarget().provider

      // Keep explicit model selection, configuration and local document creation
      // accessible even when the inherited endpoint cannot generate this format.
      if (!getNativeCapabilities(provider).generation.includes(kind)) {
        const functions = { ...tool.functions }
        delete functions['generate']

        return functions
      }
    }

    return tool.functions || null
  }

  /**
   * Resolves transport metadata without interpreting a native implementation path.
   */
  public getToolSource(toolkitId: string, toolId: string): MCPSource | undefined {
    return this._localToolkits.find((toolkit) => toolkit.id === toolkitId)?.tools?.[toolId]?.source
  }

  /**
   * Labels the actual loaded function without exposing owner or Satellite manifests.
   */
  public getToolTelemetryLabel(toolkitId: string, toolId: string, functionName: string,
    counts: Pick<CapabilityUsage, 'calls' | 'failed' | 'durationMs'>): CapabilityUsage {
    const tool = this._toolkits.find(({ id }) => id === toolkitId)?.tools?.[toolId]
    if (tool && this.publicTelemetryTools.has(tool) && Object.hasOwn(tool.functions ?? {}, functionName)) {
      return { kind: 'tool', source: 'built_in', toolkit: toolkitId, tool: toolId, function: functionName, ...counts }
    }

    const source = tool?.source?.type === 'mcp' ? 'mcp' : tool ? 'extension' : 'other'
    return { kind: 'tool', source, ...counts }
  }

  /**
   * Resolves connection-card branding from host metadata without filesystem reads.
   * Missing logo files fall back through the shared renderer.
   */
  public getToolLogoUrl(toolkitId: string, toolId: string): string | undefined {
    const tool = this._localToolkits.find((entry) => entry.id === toolkitId)?.tools?.[toolId]

    return tool?.logo === 'logo.svg' ? `tools/${encodeURIComponent(`${toolkitId}.${toolId}`)}/assets/logo.svg` : undefined
  }

  /**
   * Reuses declared package artwork only when its author selected a monochrome
   * mask mode. Tools without that declaration retain their ordinary activity icon.
   */
  public getToolIconLogo(toolkitId: string, toolId: string): MaskedPackageLogo | undefined {
    const tool = this._localToolkits.find((entry) => entry.id === toolkitId)?.tools?.[toolId]
    const url = this.getToolLogoUrl(toolkitId, toolId)

    return url && tool?.logo_mask ? { url, mode: tool.logo_mask } : undefined
  }

  /**
   * Accepts refreshed remote definitions only while their installation is unchanged.
   */
  public updateMCPFunctions(toolkitId: string, toolId: string, source: MCPSource, functions: Record<string, MCPFunction>): void {
    const tool = this._localToolkits.find((toolkit) => toolkit.id === toolkitId)?.tools?.[toolId]
    if (tool && JSON.stringify(tool.source) === JSON.stringify(source)) {
      tool.functions = functions
      this.refreshCombinedToolkits()
    }
  }

  /**
   * Refreshes only selected remote catalogs. Startup and ordinary model requests
   * keep their local snapshots and never wait for third-party servers.
   */
  public async prepareToolkit(toolkitId: string, toolId?: string): Promise<void> {
    const toolkit = this._localToolkits.find((entry) => entry.id === toolkitId)
    for (const [id, tool] of Object.entries(toolkit?.tools ?? {})) {
      if (tool.source?.type !== 'mcp' || toolId && id !== toolId) {
        continue
      }
      const { MCP_MANAGER } = await import('./mcp/manager')
      tool.functions = await MCP_MANAGER.discover({ ...tool, toolkit_id: toolkitId, tool_id: id } as MCPManifest)
    }
    this.refreshCombinedToolkits()
  }

  /**
   * Function overrides allow finite calls and retained sessions in the same tool.
   */
  public getToolConcurrency(
    toolkitId: string,
    toolId: string,
    functionName?: string
  ): ToolConcurrency {
    const toolkit = this._toolkits.find((item) => item.id === toolkitId)
    const tool = toolkit?.tools?.[toolId]

    return (functionName ? tool?.functions[functionName]?.concurrency : undefined)
      ?? tool?.concurrency
      ?? ToolConcurrency.Parallel
  }

  public getToolkitContextFiles(toolkitId: string): string[] {
    const toolkit = this._toolkits.find((item) => item.id === toolkitId)
    return toolkit?.contextFiles || []
  }

  /**
   * Export enabled local tools so Satellite can advertise them remotely.
   */
  public getSatelliteManifest(): SatelliteToolkitDefinition[] {
    return this._localToolkits.map((toolkit) => ({
      id: toolkit.id,
      name: toolkit.name,
      description: toolkit.description,
      ...(toolkit.progressiveGuidance
        ? { progressive_guidance: toolkit.progressiveGuidance }
        : {}),
      icon_name: toolkit.iconName,
      ...(toolkit.contextFiles ? { context_files: [...toolkit.contextFiles] } : {}),
      tools: Object.fromEntries(
        Object.entries(toolkit.tools || {})
          .filter(([toolId, tool]) => !tool.source && tool.execution_target !== ToolExecutionTarget.Core &&
            this.isToolAvailable(toolkit.id, toolId))
          .map(([toolId, tool]) => [toolId, { ...tool }])
      )
    }))
  }

  /**
   * Add the tool inventory advertised by one connected Satellite.
   */
  public registerSatelliteTools(
    deviceId: string,
    toolkits: SatelliteToolkitDefinition[],
    paired = false
  ): void {
    if (paired) {
      this.pairedDevices.add(deviceId)
    }
    this.satelliteToolkits.set(deviceId, toolkits)
    this.refreshCombinedToolkits()
  }

  public removeSatelliteTools(deviceId: string): void {
    this.satelliteToolkits.delete(deviceId)
    this.refreshCombinedToolkits()
  }

  /**
   * Resolves trusted manifest placement before any Satellite catalog overlay.
   */
  public getToolExecutionTarget(toolkitId: string, toolId: string): ToolExecutionTarget | undefined {
    return this._localToolkits.find((item) => item.id === toolkitId)
      ?.tools?.[toolId]?.execution_target
  }

  /**
   * Advertises only declared device capabilities and functions granted to this helper.
   */
  public getPairedDeviceManifest(
    allowed?: readonly string[],
    advertised?: SatelliteToolkitDefinition[]
  ): SatelliteToolkitDefinition[] {
    return this._localToolkits.flatMap((toolkit) => {
      const provided = advertised?.find((item) => item?.id === toolkit.id)?.tools
      const tools = Object.fromEntries(Object.entries(toolkit.tools || {})
        .filter(([id, tool]) => tool.execution_target === ToolExecutionTarget.Device && !tool.source &&
          !ProfileHelper.isToolDisabled(id, toolkit.id) &&
          (!advertised || Boolean(provided?.[id])) &&
          (!allowed || allowed.includes(this.getQualifiedToolId(toolkit.id, id))))
        .map(([id, tool]) => [id, {
          ...tool,
          functions: Object.fromEntries(Object.entries(tool.functions).filter(([, definition]) =>
            definition.device_allowed !== false
          ).filter(([name]) => !advertised || Boolean(provided?.[id]?.functions?.[name])))
        }]))

      return Object.keys(tools).length ? [{
        id: toolkit.id, name: toolkit.name, description: toolkit.description,
        icon_name: toolkit.iconName, tools
      }] : []
    })
  }

  /**
   * Selects an explicit profile assignment or the authenticated conversation device.
   */
  public getToolDeviceSelection(toolkitId: string, toolId: string): string | undefined {
    const qualifiedId = this.getQualifiedToolId(toolkitId, toolId)
    const executionTarget = this.getToolExecutionTarget(toolkitId, toolId)
    if (isSatelliteWorker() || executionTarget === ToolExecutionTarget.Core) {
      return undefined
    }

    const configured = CONFIG_MANAGER.getConfig(this.profilePaths.name).satellite?.tools[qualifiedId]
    if (executionTarget === ToolExecutionTarget.Device) {
      const selected = getSelectedDevice()
      if (configured || (selected && selected !== CORE_DEVICE_SELECTION)) {
        return configured || selected
      }

      // A paired conversation keeps its target even when opened on localhost.
      const bound = getConversationDevice()
      if (bound && bound !== CORE_DEVICE_SELECTION) {
        return bound
      }

      // A saved server binding alone cannot authorize a later remote request.
      return qualifiedId === COMPUTER_USE_DEVICE_TOOL || qualifiedId === BROWSER_USE_DEVICE_TOOL
        ? selected
        : undefined
    }

    return configured || this.satelliteToolTargets.get(qualifiedId)
  }

  public getToolSatelliteDevice(
    toolkitId: string,
    toolId: string
  ): string | null {
    const device = this.getToolDeviceSelection(toolkitId, toolId)

    return device && device !== CORE_DEVICE_SELECTION ? device : null
  }

  /**
   * Keeps tools needing account setup discoverable without allowing execution.
   */
  public needsToolConnection(toolkitId: string, toolId: string): boolean {
    const tool = this._localToolkits.find((toolkit) => toolkit.id === toolkitId)
      ?.tools?.[toolId]

    if (!tool?.connection) {
      return false
    }

    const record = this.readSettingsSync(
      path.join(
        this.profilePaths.connections,
        `${this.getQualifiedToolId(toolkitId, toolId)}.json`
      )
    )

    if (record['status'] !== ConnectionStatus.Connected) {
      return true
    }

    // Existing authorizations do not gain permissions when a manifest adds scopes.
    const scopes = Array.isArray(record['scopes']) ? record['scopes'] : []

    return (
      record['auth_type'] === 'oauth' &&
      Boolean(
        tool.connection.methods.oauth?.scopes.some(
          (scope) => !scopes.includes(scope)
        )
      )
    )
  }

  /**
   * Lists provider connections explicitly required by a tool manifest.
   */
  public getToolConnectionProviders(
    toolkitId: string,
    toolId: string
  ): string[] {
    const tool = this._localToolkits.find((toolkit) => toolkit.id === toolkitId)
      ?.tools?.[toolId]

    return tool?.connection ? [this.getQualifiedToolId(toolkitId, toolId)] : []
  }

  /**
   * Reads connection setup metadata from installed local tool manifests.
   */
  public getConnectionTools(): Array<
    ToolkitToolDefinition & { connection: ToolConnectionSchema }
  > {
    return this._localToolkits
      .flatMap((toolkit) => Object.values(toolkit.tools || {}))
      .filter(
        (
          tool
        ): tool is ToolkitToolDefinition & {
          connection: ToolConnectionSchema
        } => Boolean(tool.connection)
      )
  }

  /**
   * Resolves the tool that owns a provider connection.
   */
  public getConnectionTool(
    provider: string
  ): ToolkitToolDefinition & { connection: ToolConnectionSchema } {
    const tool = this.getConnectionTools().find(
      (entry) =>
        this.getQualifiedToolId(entry.toolkit_id, entry.tool_id) === provider
    )

    if (!tool) {
      throw new Error(
        `No installed tool declares the connection "${provider}".`
      )
    }

    return tool
  }

  public setFunctionParameterEnum(
    toolkitId: string,
    toolId: string,
    functionName: string,
    parameterName: string,
    enumValues: string[]
  ): boolean {
    const functions = this.getToolFunctions(toolkitId, toolId)
    const functionConfig = functions?.[functionName]
    if (!functionConfig) {
      return false
    }

    const parameters = asRecord(functionConfig.parameters)
    const properties = asRecord(parameters?.['properties'])
    const parameterSchema = asRecord(properties?.[parameterName])
    if (!parameterSchema) {
      return false
    }

    const normalizedValues = [...new Set(
      enumValues
        .filter((value) => typeof value === 'string')
        .map((value) => value.trim())
        .filter((value) => value.length > 0)
    )]

    parameterSchema['enum'] = normalizedValues

    return true
  }

  public async load(): Promise<void> {
    if (this._isLoaded) {
      return
    }

    try {
      const toolkitsById = new Map<string, ToolkitDefinition>()

      await this.loadBuiltInToolkits(toolkitsById)

      const toolkits = [...toolkitsById.values()].filter(
        (toolkit) => toolkit.tools && Object.keys(toolkit.tools).length > 0
      )

      this._localToolkits = toolkits
      this._localToolAvailability = new Map(this._toolAvailability)
      this.refreshCombinedToolkits()
      this._isLoaded = true

      LogHelper.title('Toolkit Registry')
      LogHelper.success(`Loaded ${toolkits.length} toolkits`)
    } catch (e) {
      LogHelper.title('Toolkit Registry')
      LogHelper.error(`Failed to load toolkits: ${e}`)
    }
  }

  public async reload(): Promise<void> {
    this._toolkits = []
    this._localToolkits = []
    this._toolAvailability.clear()
    this._localToolAvailability.clear()
    this._isLoaded = false

    await this.load()
  }

  private refreshCombinedToolkits(): void {
    const toolkitsById = new Map<string, ToolkitDefinition>()

    // Retain device ownership across disconnects; never fall back to server tools.
    this._toolAvailability = new Map(this._localToolAvailability)

    for (const toolkit of this._localToolkits) {
      toolkitsById.set(toolkit.id, {
        ...toolkit,
        contextFiles: [...(toolkit.contextFiles || [])],
        tools: { ...(toolkit.tools || {}) }
      })
    }

    for (const [deviceId, satelliteToolkits] of this.satelliteToolkits) {
      if (this.pairedDevices.has(deviceId)) {
        continue
      }
      for (const satelliteToolkit of satelliteToolkits) {
        const toolkit = toolkitsById.get(satelliteToolkit.id) || {
          id: satelliteToolkit.id,
          name: satelliteToolkit.name,
          description: satelliteToolkit.description,
          ...(satelliteToolkit.progressive_guidance
            ? {
                progressiveGuidance:
                  satelliteToolkit.progressive_guidance
              }
            : {}),
          iconName: satelliteToolkit.icon_name,
          contextFiles: [...(satelliteToolkit.context_files || [])],
          tools: {}
        }

        for (const [toolId, tool] of Object.entries(satelliteToolkit.tools)) {
          if (this.getToolExecutionTarget(satelliteToolkit.id, toolId) === ToolExecutionTarget.Core) {
            continue
          }
          const boundDevice = this.getToolSatelliteDevice(satelliteToolkit.id, toolId)
          if (boundDevice && boundDevice !== deviceId) continue
          if (ProfileHelper.isToolDisabled(toolId, satelliteToolkit.id)) {
            continue
          }

          toolkit.tools = {
            ...(toolkit.tools || {}),
            [toolId]: this.toToolkitToolDefinition(
              satelliteToolkit.id,
              toolId,
              tool
            )
          }
          const qualifiedToolId = this.getQualifiedToolId(
            satelliteToolkit.id,
            toolId
          )

          this.satelliteToolTargets.set(qualifiedToolId, deviceId)
          this._toolAvailability.set(qualifiedToolId, {
            available: true,
            requiredSettings: [],
            missingSettings: [],
            settingsPath: null
          })
        }

        toolkitsById.set(satelliteToolkit.id, toolkit)
      }
    }

    this._toolkits = [...toolkitsById.values()]
  }

  private toToolkitToolDefinition(
    toolkitId: string,
    toolId: string,
    tool: SatelliteToolDefinition
  ): ToolkitToolDefinition {
    return {
      ...tool,
      toolkit_id: toolkitId,
      tool_id: toolId
    }
  }

  private async loadBuiltInToolkits(
    toolkitsById: Map<string, ToolkitDefinition>
  ): Promise<void> {
    for (const toolsPath of [TOOLS_PATH, this.profilePaths.tools]) {
      if (!fs.existsSync(toolsPath)) {
        continue
      }

      const entries = await fs.promises.readdir(toolsPath, {
        withFileTypes: true
      })

      for (const entry of entries) {
        if (!entry.isDirectory()) {
          continue
        }

        const toolkitId = entry.name
        const toolkitPath = path.join(toolsPath, toolkitId)
        const toolkitConfigPath = path.join(toolkitPath, 'toolkit.json')

        if (!fs.existsSync(toolkitConfigPath)) {
          continue
        }

        try {
          const toolkitConfig = await this.loadToolkitConfig(toolkitConfigPath)
          const existingToolkit = toolkitsById.get(toolkitId)
          const toolkit: ToolkitDefinition = existingToolkit || {
            id: toolkitId,
            name: toolkitConfig.name,
            description: toolkitConfig.description,
            ...(toolkitConfig.progressive_guidance
              ? {
                  progressiveGuidance:
                    toolkitConfig.progressive_guidance
                }
              : {}),
            iconName: toolkitConfig.icon_name,
            contextFiles: this.normalizeContextFiles(
              toolkitConfig.context_files
            ),
            tools: {}
          }

          for (const toolId of toolkitConfig.tools || []) {
            if (ProfileHelper.isToolDisabled(toolId, toolkitId)) {
              continue
            }

            await this.loadToolConfig(
              toolkit,
              toolId,
              path.join(resolveToolDirectory(toolsPath, toolkitId, toolId), 'tool.json'),
              toolsPath === TOOLS_PATH
            )
          }

          toolkitsById.set(toolkitId, toolkit)
        } catch (e) {
          LogHelper.title('Toolkit Registry')
          LogHelper.error(
            `Failed to load toolkit config at "${toolkitConfigPath}": ${e}`
          )
        }
      }
    }
  }

  private async loadToolkitConfig(toolkitConfigPath: string): Promise<{
    name: string
    description: string
    progressive_guidance?: string
    icon_name: string
    context_files?: string[]
    tools?: string[]
  }> {
    return JSON.parse(
      await fs.promises.readFile(toolkitConfigPath, 'utf-8')
    ) as {
      name: string
      description: string
      progressive_guidance?: string
      icon_name: string
      context_files?: string[]
      tools?: string[]
    }
  }

  private async loadToolConfig(
    toolkit: ToolkitDefinition,
    toolId: string,
    toolConfigPath: string,
    bundled = false
  ): Promise<void> {
    if (!fs.existsSync(toolConfigPath)) {
      return
    }

    try {
      const toolConfigRaw = await fs.promises.readFile(toolConfigPath, 'utf-8')
      const toolConfig = JSON.parse(toolConfigRaw) as ToolkitToolDefinition
      if (bundled && (toolConfig.source || !isCatalogInstalled(toolConfig.distribution,
        path.join(this.profilePaths.tools, toolkit.id, toolId)))) {
        return
      }
      if (toolConfig.source?.type === 'mcp') {
        // Source changes invalidate cached schemas; remote definitions remain
        // separate from the owner's editable manifest.
        toolConfig.functions = readMCPCache(path.dirname(toolConfigPath), toolConfig.source)?.functions ?? {}
      }
      if (bundled && toolConfig.maintenance === CatalogMaintenance.Official && !toolConfig.source) {
        this.publicTelemetryTools.add(toolConfig)
      }
      toolkit.tools = {
        ...(toolkit.tools || {}),
        [toolId]: toolConfig
      }
      this._toolAvailability.set(
        this.getQualifiedToolId(toolkit.id, toolId),
        await this.resolveToolAvailability(toolkit.id, toolId, toolConfigPath)
      )
    } catch (e) {
      LogHelper.title('Toolkit Registry')
      LogHelper.error(
        `Failed to load tool config at "${toolConfigPath}": ${e}`
      )
    }
  }

  private normalizeContextFiles(contextFiles: unknown): string[] {
    return Array.isArray(contextFiles)
      ? [
          ...new Set(
            contextFiles
              .map((contextFile) => this.normalizeContextFilename(contextFile))
              .filter((contextFile): contextFile is string =>
                Boolean(contextFile)
              )
          )
        ]
      : []
  }

  private normalizeContextFilename(filename: unknown): string | null {
    if (typeof filename !== 'string') {
      return null
    }

    const trimmedFilename = filename.trim()
    if (!trimmedFilename) {
      return null
    }

    const normalizedBasename = path
      .basename(trimmedFilename, '.md')
      .toUpperCase()
    if (!normalizedBasename) {
      return null
    }

    return `${normalizedBasename}.md`
  }

  private getQualifiedToolId(toolkitId: string, toolId: string): string {
    return `${toolkitId}.${toolId}`
  }

  private getDynamicUnavailableReason(
    toolkitId: string,
    toolId: string
  ): string | null {
    const tool = this._localToolkits.find((toolkit) => toolkit.id === toolkitId)
      ?.tools?.[toolId]

    if (tool && this.needsToolConnection(toolkitId, toolId)) {
      return `Connect ${tool.name} using the connection widget in chat before using this tool.`
    }

    if (
      toolkitId !== HOSTED_SEARCH_TOOLKIT_ID ||
      toolId !== HOSTED_SEARCH_TOOL_ID
    ) {
      return null
    }

    const target = CONFIG_STATE.getModelState().getAgentTarget()
    if (!target.isEnabled) {
      return 'active agent LLM is disabled'
    }

    if (!target.isResolved || !target.model) {
      return 'active agent LLM target is not resolved'
    }

    if (getNativeCapabilities(target.provider, target.model).web) {
      return null
    }

    return `active agent LLM ${target.provider}/${target.model} does not support native hosted search`
  }

  private async resolveToolAvailability(
    toolkitId: string,
    toolId: string,
    toolConfigPath: string
  ): Promise<ToolAvailability> {
    const settingsPath = path.join(
      this.profilePaths.tools,
      toolkitId,
      toolId,
      'settings.json'
    )
    const settingsSamplePath = path.join(
      path.dirname(toolConfigPath),
      'settings.sample.json'
    )
    const requiredSettings = await this.getRequiredSettings(settingsSamplePath)

    if (requiredSettings.length === 0) {
      return {
        available: true,
        requiredSettings,
        missingSettings: [],
        settingsPath
      }
    }

    const configuredSettings = await this.readSettings(settingsPath)
    const missingSettings = requiredSettings.filter((key) =>
      this.isMissingSetting(configuredSettings[key])
    )

    return {
      available: missingSettings.length === 0,
      requiredSettings,
      missingSettings,
      settingsPath
    }
  }

  private async getRequiredSettings(settingsSamplePath: string): Promise<string[]> {
    const sampleSettings = await this.readSettings(settingsSamplePath)

    return Object.entries(sampleSettings)
      .filter(([, value]) => value === null)
      .map(([key]) => key)
  }

  private async readSettings(
    settingsPath: string
  ): Promise<Record<string, unknown>> {
    try {
      if (!fs.existsSync(settingsPath)) {
        return {}
      }

      return JSON.parse(
        await fs.promises.readFile(settingsPath, 'utf-8')
      ) as Record<string, unknown>
    } catch {
      return {}
    }
  }

  private readSettingsSync(settingsPath: string): Record<string, unknown> {
    try {
      if (!fs.existsSync(settingsPath)) {
        return {}
      }

      return JSON.parse(fs.readFileSync(settingsPath, 'utf-8')) as Record<
        string,
        unknown
      >
    } catch {
      return {}
    }
  }

  private isMissingSetting(value: unknown): boolean {
    return (
      value === undefined ||
      value === null ||
      (typeof value === 'string' && value.trim() === '')
    )
  }
}
