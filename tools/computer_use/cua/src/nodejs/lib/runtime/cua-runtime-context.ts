import type { DesktopPointerEvent } from '@@/bridges/runtime/nodejs/desktop-pointer'
import type { ToolRuntimeResult } from '@sdk/tool-runtime-types'

import type { ComputerUseLaunchResolution, ComputerUseApplicationLauncher  } from '../computer-use-application-launcher'
import type {
  CuaToolResult,
  StructuredComputerUseFailure,
  CuaExecutionContext as ToolExecutionContext,
  ComputerUseActivityOverlayResolver,
  ComputerUseSetOfMarkModeResolver
} from '../types'
import type { ComputerUseArtifactStore } from '../computer-use-artifact-store'
import type { GnomeClick } from '../cua/linux/gnome/controls'
import type { ComputerUseResultCompactor } from '../computer-use-result-compactor'
import type { ComputerUseRuntimeManager } from '../computer-use-runtime-manager'
import type { PopoverTokens, ObservationState } from './cua-runtime-observation-state'

export interface ActionObservationOptions {
  gnomeClick?: GnomeClick
  preferAccessibility?: boolean
  followNewWindow?: boolean
  verifyClickInSequence?: boolean
  verifyValue?: boolean
  nextNamedClick?: boolean
  pointerBatch?: DesktopPointerEvent['batch']
  treePreference?: 'window' | 'editor' | 'value'
  returnPanel?: Record<string, unknown>
  closingPanel?: boolean
  closingOpenPanel?: boolean
  requireSheet?: 'observed' | 'new'
  namedTextTarget?: Record<string, unknown>
  popoverSequence?: { edit?: { windowId: number, tokens: PopoverTokens, confirmed: boolean } }
}

/**
 * Dependencies shared by nested actions on one serialized runtime.
 * Nested actions reuse the current turn instead of queuing behind it.
 */
export interface RuntimeContext {
  readonly state: ObservationState
  readonly runtimeManager: ComputerUseRuntimeManager
  readonly artifactStore: ComputerUseArtifactStore
  readonly resultCompactor: ComputerUseResultCompactor
  readonly applicationLauncher: ComputerUseApplicationLauncher
  readonly activityOverlayResolver: ComputerUseActivityOverlayResolver
  readonly setOfMarkModeResolver: ComputerUseSetOfMarkModeResolver
  readonly executeAction: (
    input: ToolExecutionContext,
    action: string,
    parameters: Record<string, unknown>,
    options?: ActionObservationOptions
  ) => Promise<ToolRuntimeResult>
}

/**
 * The driver's receipt before post-action capture or model output formatting.
 */
export interface ActionDelivery {
  result: CuaToolResult
  structuredResult: Record<string, unknown> | null
  structuredFailure: StructuredComputerUseFailure | null
  launchResolution: ComputerUseLaunchResolution | null
  actionFailed: boolean
  treeOnly: boolean
}
