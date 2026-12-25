/**
 * File references granted by an explicit native Paste action. The host keeps
 * filesystem paths private and serves each reference only to its own client.
 */
export interface DesktopAttachmentFile {
  kind: 'desktop-file'
  id: string
  name: string
  size: number
  url: string
}

export const DESKTOP_FILES_EVENT = 'leon:desktop-files'
export const CONFIGURATION_WINDOW = { width: 800, height: 600 } as const
export const DESKTOP_SIGN_IN_RETURN_PATH = '/__desktop/sign-in-return'
export const DESKTOP_PERSONALIZATION_PATH = '/__desktop/personalization'
export const DESKTOP_FILES_PATH = '/__desktop/files/'
export const DESKTOP_UPLOAD_EVENT_MAX_CHARACTERS = 65_536

export enum WebPreferenceKey {
  Theme = 'leon.web-app.theme',
  Accent = 'leon.web-app.accent',
  SidebarExpanded = 'leon.web-app.sidebar-expanded',
  SessionSuggestionsEnabled = 'leon.web-app.session-suggestions-enabled',
  SoundsEnabled = 'leon.web-app.sounds-enabled',
  InstalledRelease = 'leon.web-app.installed-release',
  RecentModels = 'leon.web-app.recent-models'
}

export const WEB_THEMES = ['dark', 'light'] as const
export const DEFAULT_WEB_THEME = 'dark'
export type WebTheme = (typeof WEB_THEMES)[number]
export type WebColorScheme = WebTheme | 'system'

export interface DesktopFilesEvent {
  files: DesktopAttachmentFile[]
  issues?: string[]
}

export const DESKTOP_UPDATES_PATH = '/__desktop/updates/'

export const DESKTOP_META_NAME = 'leon-desktop'
export const DESKTOP_UPDATES_META_NAME = 'leon-desktop-updates'

export { DESKTOP_CORE_PROTOCOL_VERSION } from './distribution.js'
export const DESKTOP_BOOTSTRAP_META_NAME = 'leon-desktop-bootstrap'
export const DESKTOP_BOOTSTRAP_PATH = '/__desktop/bootstrap/'
export const DESKTOP_COMPUTER_USE_PATH = '/__desktop/computer-use'
export const DESKTOP_PRIVACY_SETTINGS_PATH = '/__desktop/privacy-settings'
export const COMPUTER_USE_PERMISSION_WIDGET = 'ComputerUsePermission'
export const DESKTOP_BROWSER_USE_PATH = '/__desktop/browser-use'
export const BROWSER_USE_PERMISSION_WIDGET = 'BrowserUsePermission'

export interface BrowserUsePermissionRequest {
  deviceId: string
  deviceName: string
}

export interface DesktopComputerUseSetup {
  server: string
}

export enum DesktopComputerUseApproval {
  Setup = 'setup',
  Confirm = 'confirm'
}

export const DESKTOP_NOTIFICATION_PATH = '/__desktop/notifications'
export const DESKTOP_NOTIFICATION_EVENT = 'leon:desktop-notification'

/**
 * Native notifications identify a completed turn without exposing its content.
 */
export interface DesktopTurnNotification {
  profile: string
  sessionId: string
  sequence: number
}
