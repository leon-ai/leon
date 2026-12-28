import { COMPUTER_USE_FOCUSED_SEQUENCE_NAME, COMPUTER_USE_DRAG_ELEMENTS_NAME, COMPUTER_USE_OPEN_APP_NAME, COMPUTER_USE_WINDOW_BATCHES } from './action-contract'

export const COMPUTER_USE_PROVIDER_ID = 'computer_use'
export const COMPUTER_USE_ARTIFACT_DIRECTORY = 'computer-use'
export const COMPUTER_USE_TEXT_PREVIEW_MAX_CHARS = 8_000
// Leave room for the agent's wrapper under its 6k per-tool observation limit.
export const COMPUTER_USE_MODEL_OUTPUT_MAX_CHARS = 5_000
export const COMPUTER_USE_MODEL_IMAGE_LIMIT = 1
export const COMPUTER_USE_MODEL_IMAGE_PIXEL_BUDGET = 800_000
export const COMPUTER_USE_APP_RESULT_LIMIT = 24
export const COMPUTER_USE_APP_WINDOW_LIMIT = 3
export const COMPUTER_USE_APP_QUERY_PARAMETER = 'query'
export const COMPUTER_USE_APP_QUERIES_PARAMETER = 'queries'
export const COMPUTER_USE_WINDOW_RESULT_LIMIT = 24
export const COMPUTER_USE_VISUAL_STATE_LIMIT = 512
// Layout containers can put useful GTK controls dozens of levels deep. Bound
// visited nodes independently so the initial observation still reaches them.
export const COMPUTER_USE_WINDOW_MAX_ELEMENTS = 500
export const COMPUTER_USE_WINDOW_MAX_DEPTH = 32
// Leon captures action results itself; retain a short native window-change watch.
export const COMPUTER_USE_WINDOW_CHANGE_TIMEOUT_MS = 200
export const COMPUTER_USE_SET_OF_MARK_LIMIT = 40
export const COMPUTER_USE_SET_OF_MARK_COLOR = 'yellow'
export const COMPUTER_USE_SET_OF_MARK_FONT_SIZE = 16
export const COMPUTER_USE_SET_OF_MARK_BADGE_HEIGHT = 20
// Each named press rechecks the live control. Mixed steps retain their shorter limit.
export const COMPUTER_USE_BUTTON_SEQUENCE_LIMIT = 16
export const COMPUTER_USE_ACTION_SEQUENCE_LIMIT = 8
export const COMPUTER_USE_FOCUSED_SEQUENCE_LIMIT = 16
export const COMPUTER_USE_ACTION_SEQUENCE_PIXEL_CLICK_LIMIT = 1
export const COMPUTER_USE_OBSERVATION_SETTLE_MAX_MS = 2_000
export const COMPUTER_USE_DIALOG_POLL_INTERVAL_MS = 50
export const COMPUTER_USE_OPEN_APP_WAIT_MS = 8_000
export const COMPUTER_USE_OPEN_APP_POLL_INTERVAL_MS = 100
export const COMPUTER_USE_LAUNCH_WINDOW_RETRY_DELAYS_MS = [
  250,
  500,
  1_000,
  1_750
] as const
export const CUA_TELEMETRY_ENABLED_ENV = 'CUA_TELEMETRY_ENABLED'
export const CUA_TELEMETRY_DEFAULT = 'false'
export const CUA_DISABLE_A11Y_ADVERTISE_ENV = 'CUA_DRIVER_RS_DISABLE_A11Y_ADVERTISE'
export const CUA_X11_UINPUT_SAFETY_ENV = 'KDE_FULL_SESSION'
export const CUA_WINDOW_CHANGE_TIMEOUT_ENV = 'CUA_DRIVER_WINDOW_CHANGE_TIMEOUT_MS'
export const COMPUTER_USE_ACTIVITY_OVERLAY_SETTING = 'activity_overlay'
export const COMPUTER_USE_SET_OF_MARK_SETTING = 'set_of_mark'
export const COMPUTER_USE_PREFERRED_APPS_SETTING = 'preferred_apps'
export const CUA_FOREGROUND_DELIVERY_MODE = 'foreground'
export const CUA_BACKGROUND_DELIVERY_MODE = 'background'
export const CUA_SESSION_ENDED_ERROR_CODE = 'session_ended'
export const CUA_SCREENSHOT_CONTEXT_MISSING_ERROR_CODE = 'screenshot_context_missing'
export const CUA_SURFACE_IDENTITY_UNPROVEN = 'surface_identity_unproven'
export const CUA_GNOME_CAPTURE_UNAVAILABLE = 'gnome_capture_unavailable'
export const CUA_WINDOW_CAPTURE_OCCLUDED_ERROR_CODE = 'window_capture_occluded'
export const COMPUTER_USE_CAPTURE_FAILED_ERROR_CODE = 'capture_failed'
export const COMPUTER_USE_CAPTURE_AFTER_PARAMETER = 'capture_after'
export const COMPUTER_USE_FOLLOW_NEW_WINDOW_PARAMETER = 'follow_new_window'
export const CUA_POST_ACTION_WAIT_PARAMETER = 'post_action_wait'
export const CUA_SKIP_POST_ACTION_WAIT = 'none'
export const COMPUTER_USE_ACTION_SEQUENCE_NAME = 'perform_actions'
export const COMPUTER_USE_COPY_SETTLE_MS = 250
export const COMPUTER_USE_COPY_ACTIONS = new Set(['click', 'hotkey', 'invoke_menu'])
export const COMPUTER_USE_SCREEN_CAPTURE_ACTIONS = new Set([
  'get_window_state', 'get_desktop_state', 'zoom'
])

export const COMPUTER_USE_ACTION_NAMES = [
  'observe',
  COMPUTER_USE_OPEN_APP_NAME,
  'list_apps',
  'list_windows',
  'health_report',
  'get_window_state',
  'zoom',
  'verify_state',
  'get_desktop_state',
  'move_cursor',
  'launch_app',
  'bring_to_front',
  'invoke_menu',
  'click',
  'drag',
  COMPUTER_USE_DRAG_ELEMENTS_NAME,
  'scroll',
  'type_text',
  'press_key',
  'hotkey',
  COMPUTER_USE_ACTION_SEQUENCE_NAME,
  ...COMPUTER_USE_WINDOW_BATCHES,
  COMPUTER_USE_FOCUSED_SEQUENCE_NAME,
  'set_value',
  'copy_text',
  'clipboard_read',
  'clipboard_write',
  'start_recording',
  'stop_recording'
] as const

export const COMPUTER_USE_ACTIONS = new Set<string>(
  COMPUTER_USE_ACTION_NAMES
)

export { COMPUTER_USE_CAPTURE_ACTIONS } from './action-contract'

// Sequences remain mechanical and bounded. Exact named targets can be resolved
// from fresh native state; ambiguity returns control to the agent.
export const COMPUTER_USE_SEQUENCE_ACTIONS = new Set([
  'click',
  'scroll',
  'type_text',
  'set_value',
  'press_key',
  'hotkey'
])

export const COMPUTER_USE_COORDINATE_FIELDS: Record<
  string,
  readonly string[]
> = {
  zoom: ['x1', 'y1', 'x2', 'y2'],
  move_cursor: ['x', 'y'],
  click: ['x', 'y'],
  drag: ['from_x', 'from_y', 'to_x', 'to_y'],
  scroll: ['x', 'y'],
  type_text: ['x', 'y'],
  press_key: ['x', 'y'],
  hotkey: ['x', 'y']
}

export const IMAGE_EXTENSION_BY_MIME_TYPE: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp'
}

// The tool executes on the controlling device, including through Satellite.
export const COMPUTER_USE_SELECT_ALL_KEYS = [process.platform === 'darwin' ? 'cmd' : 'ctrl', 'a']
