import type {
  CuaDriverLike,
  ToolResult as CuaToolResult
} from '@trycua/cua-driver'

import type {
  ToolExecutionContext,
  ToolModelFile
} from '@sdk/tool-runtime-types'

/**
 * Supplies live owner settings from the tool instance to retained native sessions.
 */
export interface CuaExecutionContext extends ToolExecutionContext {
  getDriverPath?: (purpose: 'live' | 'overlay') => Promise<string>
  getSettings?: () => Record<string, unknown>
  getPointerHost?: () => Promise<string | undefined>
}

export enum NativePointerMode {
  Fallback = 'fallback',
  Exclusive = 'exclusive'
}

export interface ComputerUseDriver extends Pick<
  CuaDriverLike,
  'callTool' | 'isAvailable' | 'listToolsJson' | 'shutdown'
> {
  readonly desktopSetup?: import('./cua/cua-desktop-setup').CuaDesktopSetupState
  nativePointer?: NativePointerMode
  moveAgentPointer?: (session: string, x: number, y: number) => Promise<CuaToolResult>
  supportsPostActionCapture?: boolean
  localizeFolderTitle?(title: string, signal?: AbortSignal): Promise<string | null>
  readNewDocumentButton?(pid: number, signal?: AbortSignal): Promise<string | null>
  readMenuPaths?(pid: number, signal?: AbortSignal, requested?: string[]): Promise<string[][]>
  waitForTableRows?(pid: number, timeoutMs: number, signal?: AbortSignal): Promise<boolean>
  readSavedDocument?(pid: number, title: string, verifyContent: boolean, signal?: AbortSignal): Promise<{
    path: string
    textDigest?: string
    homeRelativePath?: string
  } | null>
  popoverTimes?: typeof import('./cua/macos/automation/popover-time').popoverTimes
  readSheetFocus?(pid: number, signal?: AbortSignal, savePanel?: Record<string, unknown>): Promise<SheetFocus | null>
  replaceSheetValue?(pid: number, focus: SheetFocus, previous: string, value: string, signal?: AbortSignal): Promise<void>
  findApplicationPaths?(name: string, paths: string[], signal?: AbortSignal): Promise<string[]>
  openRegisteredApplication?(bundleId: string, signal?: AbortSignal): Promise<void>
  setAgentCursorEnabled?: CuaDriverLike['setAgentCursorEnabled']
  uniffiDestroy(): void
}

export interface SheetFocus {
  x: number
  y: number
  w: number
  h: number
  start: number
  length: number
}

export type ComputerUseDriverFactory = (
  input: CuaExecutionContext
) => Promise<ComputerUseDriver>

export enum ComputerUseTextInputMode {
  Insert = 'insert',
  Replace = 'replace'
}

export enum ComputerUseTextInputMethod {
  Type = 'type',
  Paste = 'paste'
}

export enum ComputerUseSetOfMarkMode {
  Auto = 'auto',
  Always = 'always',
  Never = 'never'
}

export type ComputerUseActivityOverlayResolver = (
  input: CuaExecutionContext
) => boolean

export type ComputerUseSetOfMarkModeResolver = (
  input: CuaExecutionContext
) => ComputerUseSetOfMarkMode

export type PreferredApplicationsResolver = (
  input: CuaExecutionContext
) => Record<string, string>

export interface ManagedComputerUseRuntime {
  driver: ComputerUseDriver
  sessionAwareActions: Set<string>
  foregroundCapableActions: Set<string>
  zoomCapableActions: Set<string>
  revisionActions: Set<string>
  supportsCaptureId: boolean
  supportsWindowActivation: boolean
  supportsExplicitClickAction: boolean
  actionsWithOptionalWait: Set<string>
  initializedSessions: Set<string>
  activityOverlaySessions: Map<string, boolean>
  overlayVisibleUntil?: number
  /**
   * Only the conversation that started recording receives automatic evidence captures.
   */
  recordingSessionId?: string | null
  releaseRecordingWorker?: () => void
}

export interface ComputerUseImageDimensions {
  width: number
  height: number
}

export interface ComputerUseImageTransform {
  source: ComputerUseImageDimensions
  model: ComputerUseImageDimensions
  windowBounds?: Record<string, unknown>
  desktopScale?: number
  captureId?: string
  artifactPath?: string
  // Local desktop crops map back to the full desktop without native zoom state.
  sourceOffset?: { x: number, y: number }
  /**
   * Cua owns padded crop offsets; supported input must use its zoom mapping.
   */
  fromZoom?: boolean
}

export enum ComputerUseZoomPurpose {
  Act = 'act',
  Read = 'read'
}

export interface PersistedComputerUseImages {
  artifacts: Array<Record<string, unknown>>
  modelFiles: ToolModelFile[]
  transform: ComputerUseImageTransform | null
  setOfMark: ComputerUseSetOfMarkAnnotation[]
  visualStateId: string | null
}

export interface ComputerUseSetOfMarkAnnotation {
  key: string
  mark: number
}

export interface CapturedComputerUseState {
  result: Record<string, unknown>
  artifacts: Array<Record<string, unknown>>
  modelFiles: ToolModelFile[]
  visualStateId: string | null
}

export interface CompactedComputerUseResult {
  result: Record<string, unknown>
  changed: boolean
}

export interface StructuredComputerUseFailure {
  code?: string
  message: string
}

export type { CuaToolResult }
