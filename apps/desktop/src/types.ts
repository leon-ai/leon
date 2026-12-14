import type { IncomingMessage, ServerResponse } from 'node:http'
import type { DesktopAttachmentFile } from '../../../bridges/runtime/contracts/desktop-client'

export type HostError = Error & { code?: string, status?: number }
export type ReadBody = (request: IncomingMessage, maximumBytes?: number) => Promise<Buffer>
export type HostAPI = (request: IncomingMessage, response: ServerResponse, url: URL, readBody: ReadBody) => Promise<void>
export interface DesktopDeviceRuntime {
  node: string
  root: string
  environment: NodeJS.ProcessEnv
}
export interface FileGrants {
  files: DesktopAttachmentFile[]
  issues: string[]
}

/**
 * Persisted control credentials belong to the native host, never the renderer.
 */
export interface ServiceConfiguration {
  node: string
  pnpm?: string | undefined
  runtimeHome?: string | undefined
  codebase: string
  directory: string
  controlPath: string
  controlToken: string
  environment: NodeJS.ProcessEnv
}

/**
 * Diagnostic capabilities exist only in explicitly packaged diagnostic builds.
 */
export interface DiagnosticConfiguration {
  viewport?: { width: number, height: number }
  window_bounds?: import('electron').Rectangle
  paint_when_hidden?: boolean
  clipboard_files?: string[]
  bootstrap?: { initialPort?: number, asset: import('../runtime/bootstrap-runtime.mjs').RuntimeAsset }
  deviceRuntime?: { root: string, node: string, managed: boolean }
}
